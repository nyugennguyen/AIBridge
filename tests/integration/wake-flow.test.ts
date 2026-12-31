import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { CallbackReporter } from "../../src/callback/reporter.js"
import type { BridgeConfig, JobStatusEvent, ReportCallback } from "../../src/config/types.js"
import { FileDispatchLedger } from "../../src/jobs/dispatch-ledger.js"
import { JobManager } from "../../src/jobs/manager.js"
import { JsonFileJobStore } from "../../src/jobs/store.js"
import { sweepWorkerLost } from "../../src/jobs/worker-lost-watchdog.js"
import { publicNodeKeyOf } from "../../src/mesh/identity/node-key.js"
import { loadOrCreateNodeKey } from "../../src/pairing/files.js"
import { FilePeerStore } from "../../src/pairing/peer-store.js"
import { signedRequestHeaders } from "../../src/pairing/signer.js"
import { createRequestIdentityGuard } from "../../src/pairing/verifier.js"
import { createApp } from "../../src/server/app.js"
import { createWakeDispatcher, resolveHarnessForProject } from "../../src/wake/dispatcher.js"
import { startWakeIpcServer, type WakeIpcEnvelope } from "../../src/wake/ipc.js"
import { WakeOutboxStore } from "../../src/wake/outbox.js"
import { buildWakePayload, WAKE_PAYLOAD_MAX_BYTES, wakeDedupeKey } from "../../src/wake/payload.js"
import { FakeOpencodeClient, FakeTaskGraphSyncer, testConfig } from "./fixtures.js"

const TOKEN = "tok-wake-flow-0123456789abcdef"
const SECRET_VALUE = "ghp_1234567890abcdefghijklmnopqrstuvwxyz"

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeOrchConfig(overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  return {
    ...testConfig(),
    agent_id: "orch-node",
    accept_jobs: false,
    bridge: { host: "127.0.0.1", port: 8787, public_url: "http://127.0.0.1:8787", ingress_mode: "engine" },
    security: {
      auth_mode: "bearer-token",
      request_signing: "off",
      allowed_sources: [{ source_agent_id: "worker-node", capabilities: [], requires_plan_approval: [] }],
    },
    agents: [],
    projects: [],
    ...overrides,
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

function makeReport(overrides: Partial<ReportCallback> = {}): ReportCallback {
  return {
    job_id: "job_wake_1",
    source_agent_id: "worker-node",
    target_agent_id: "orch-node",
    status: "completed",
    summary: "Finished cleanly",
    findings: [],
    artifacts: [],
    started_at: "2026-12-31T00:00:00.000Z",
    completed_at: "2026-12-31T00:01:00.000Z",
    ...overrides,
  }
}

describe("Wake dispatcher & end-to-end wake flow (3.3-E4-T8)", () => {
  it("pushes redacted ≤1KB wake via Claude MCP IPC and collapses result + handoff + report into exactly ONE wake", async () => {
    const root = await makeTempDir("aibr-wake-claude-")
    const workerState = join(root, "worker")
    const orchState = join(root, "orch")
    const projectDir = join(root, "proj-claude")

    const workerKey = await loadOrCreateNodeKey(workerState)
    const orchPeers = new FilePeerStore(orchState)
    await orchPeers.pairPeer({
      agentId: "worker-node",
      key: publicNodeKeyOf(workerKey),
      enrollmentId: "enr-worker",
      displayName: "worker-node",
      now: Date.now(),
    })

    const ledger = new FileDispatchLedger(orchState)
    await ledger.recordDispatch({
      job_id: "job_claude_1",
      peer: "worker-node",
      project: "proj-claude",
      status: "running",
      at: "2026-12-31T00:00:00.000Z",
    })
    expect(await ledger.bindSessionId("job_claude_1", "claude-sess-1")).toBe(true)
    // Second bind must not overwrite an existing session id.
    expect(await ledger.bindSessionId("job_claude_1", "claude-sess-other")).toBe(false)
    expect((await ledger.get("job_claude_1"))?.orchestrator_session_id).toBe("claude-sess-1")

    const config = makeOrchConfig({
      projects: [
        {
          id: "proj-claude",
          path: projectDir,
          capabilities: ["review"],
          orchestrator: { kind: "claude" },
        },
      ],
    })
    expect(resolveHarnessForProject(config, projectDir)).toBe("claude")
    expect(resolveHarnessForProject(config, join(root, "unknown-proj"))).toBe("unknown")

    const received: WakeIpcEnvelope[] = []
    const ipc = await startWakeIpcServer({
      stateDir: orchState,
      sessionId: "claude-sess-1",
      cwd: projectDir,
      onWake: (envelope) => {
        received.push(envelope)
      },
    })

    const outbox = new WakeOutboxStore(join(orchState, "wake_outbox.db"))
    const dispatcher = createWakeDispatcher({ stateDir: orchState, config, outbox })
    const app = createApp({
      config,
      bearerToken: TOKEN,
      jobManager: new JobManager(new JsonFileJobStore(join(orchState, "jobs"))),
      opencodeClient: new FakeOpencodeClient(),
      callbackReporter: new CallbackReporter({ attempts: 1, baseDelayMs: 1 }),
      monitorSession: async () => undefined,
      taskGraphSyncer: new FakeTaskGraphSyncer(),
      requestIdentity: createRequestIdentityGuard({ mode: "off", peers: orchPeers }),
      dispatchLedger: ledger,
      onDispatchEventApplied: (entry, event) => dispatcher.enqueueFromEvent(entry, event),
      onReportApplied: (entry, report) => dispatcher.enqueueFromReport(entry, report),
    })

    try {
      const longSecretSummary = `done with token ${SECRET_VALUE} ${"x".repeat(2000)}`
      const resultEvent: JobStatusEvent = {
        job_id: "job_claude_1",
        seq: 1,
        kind: "result",
        source_agent_id: "worker-node",
        target_agent_id: "orch-node",
        status: "completed",
        occurred_at: "2026-12-31T00:01:00.000Z",
        summary: longSecretSummary,
      }

      const postEvent = (body: JobStatusEvent) =>
        app.inject({
          method: "POST",
          url: "/jobs/events",
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "content-type": "application/json",
            ...signedRequestHeaders({
              key: workerKey,
              agentId: "worker-node",
              method: "POST",
              url: "http://127.0.0.1:8787/jobs/events",
              body,
              now: Date.now(),
            }),
          },
          payload: body,
        })

      expect((await postEvent(resultEvent)).statusCode).toBe(202)
      await waitFor(() => received.length === 1)

      // Post-terminal handoff event + duplicate result + /report must NOT emit a second wake.
      const handoffEvent: JobStatusEvent = {
        job_id: "job_claude_1",
        seq: 2,
        kind: "handoff",
        source_agent_id: "worker-node",
        target_agent_id: "orch-node",
        status: "completed",
        occurred_at: "2026-12-31T00:01:05.000Z",
        handoff: {
          summary: "handoff summary",
          outcome: "completed",
        },
      }
      expect((await postEvent(handoffEvent)).statusCode).toBe(202)

      const reportBody = makeReport({
        job_id: "job_claude_1",
        summary: `report summary ${SECRET_VALUE}`,
      })
      const reportRes = await app.inject({
        method: "POST",
        url: "/report",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
        },
        payload: reportBody,
      })
      expect(reportRes.statusCode).toBe(202)

      await dispatcher.flushDue()
      expect(received).toHaveLength(1)

      const envelope = received[0]!
      expect(envelope.wake_id).toBe(wakeDedupeKey("job_claude_1", "terminal"))
      expect(envelope.payload.display_state).toBe("done")
      expect(envelope.payload.untrusted_worker_output).toBe(true)
      expect(envelope.payload.summary).not.toContain(SECRET_VALUE)
      expect(envelope.payload.summary).toContain("[REDACTED]")
      expect(Buffer.byteLength(JSON.stringify(envelope.payload), "utf8")).toBeLessThanOrEqual(WAKE_PAYLOAD_MAX_BYTES)

      const row = outbox.get(envelope.wake_id)
      expect(row?.status).toBe("delivered")
      const receipt = JSON.parse(row!.receipt_json!) as Record<string, unknown>
      expect(receipt.transport).toBe("claude_mcp_channel")
      expect(receipt.mcp_instance_id).toBe(ipc.registration.mcp_instance_id)
    } finally {
      await app.close()
      outbox.close()
      await ipc.close()
    }
  })

  it("enqueues and delivers awaiting_approval and worker_lost wakes once each", async () => {
    const root = await makeTempDir("aibr-wake-events-")
    const stateDir = join(root, "orch")
    const projectDir = join(root, "proj")
    const config = makeOrchConfig({
      projects: [{ id: "proj", path: projectDir, capabilities: ["review"], orchestrator: { kind: "claude" } }],
    })

    const received: WakeIpcEnvelope[] = []
    const ipc = await startWakeIpcServer({
      stateDir,
      cwd: projectDir,
      onWake: (envelope) => {
        received.push(envelope)
      },
    })

    const ledger = new FileDispatchLedger(stateDir)
    const outbox = new WakeOutboxStore(join(stateDir, "wake_outbox.db"))
    const dispatcher = createWakeDispatcher({ stateDir, config, outbox })

    try {
      await ledger.recordDispatch({
        job_id: "job_approval",
        peer: "worker-node",
        project: "proj",
        status: "running",
        at: "2026-12-31T00:00:00.000Z",
      })
      const approvalApply = await ledger.applyEvent({
        job_id: "job_approval",
        seq: 1,
        status: "awaiting_approval",
        kind: "status_changed",
        approve_hint: "aibr approve job_approval",
      })
      const approvalEvent: JobStatusEvent = {
        job_id: "job_approval",
        seq: 1,
        kind: "status_changed",
        source_agent_id: "worker-node",
        target_agent_id: "orch-node",
        status: "awaiting_approval",
        occurred_at: "2026-12-31T00:00:10.000Z",
        approve_hint: "aibr approve job_approval",
      }
      await dispatcher.enqueueFromEvent(approvalApply.entry!, approvalEvent)
      // Re-enqueue same awaiting_approval event -> idempotent no-op.
      await dispatcher.enqueueFromEvent(approvalApply.entry!, approvalEvent)
      await waitFor(() => received.length === 1)
      await dispatcher.flushDue()

      expect(received[0]!.wake_id).toBe(wakeDedupeKey("job_approval", "awaiting_approval", 1))
      expect(received[0]!.payload.display_state).toBe("needs_input")
      expect(received[0]!.payload.summary).toContain("aibr approve job_approval")

      // worker_lost transition via watchdog.
      await ledger.recordDispatch({
        job_id: "job_lost",
        peer: "worker-node",
        project: "proj",
        status: "running",
        at: "2026-12-31T00:00:00.000Z",
      })
      const marked = await sweepWorkerLost({
        ledger,
        thresholdMs: 60_000,
        nowMs: () => Date.parse("2026-12-31T00:05:00.000Z"),
        onWorkerLost: (entry) => dispatcher.enqueueFromWorkerLost(entry),
      })
      expect(marked).toHaveLength(1)
      await waitFor(() => received.length === 2)
      // A subsequent /report for a worker_lost job must not enqueue a terminal wake.
      await dispatcher.enqueueFromReport(marked[0]!, makeReport({ job_id: "job_lost" }))
      await dispatcher.flushDue()

      expect(received).toHaveLength(2)
      expect(received[1]!.wake_id).toBe(wakeDedupeKey("job_lost", "worker_lost"))
      expect(received[1]!.payload.display_state).toBe("failed")
    } finally {
      outbox.close()
      await ipc.close()
    }
  })

  it("delivers OpenCode wakes via sendOpencodePrompt and records opencode_prompt_async receipt", async () => {
    const root = await makeTempDir("aibr-wake-opencode-")
    const stateDir = join(root, "orch")
    const projectDir = join(root, "proj-oc")
    const config = makeOrchConfig({
      projects: [{ id: "proj-oc", path: projectDir, capabilities: ["review"], orchestrator: { kind: "opencode" } }],
      wake: { opencode_base_url: "http://127.0.0.1:4096" },
    })

    const calls: Array<{ sessionId: string; text: string; cwd: string }> = []
    const ledger = new FileDispatchLedger(stateDir)
    const entry = await ledger.recordDispatch({
      job_id: "job_oc_1",
      peer: "worker-node",
      project: "proj-oc",
      orchestrator_session_id: "oc-sess-42",
      status: "completed",
    })

    const outbox = new WakeOutboxStore(join(stateDir, "wake_outbox.db"))
    const dispatcher = createWakeDispatcher({
      stateDir,
      config,
      outbox,
      sendOpencodePrompt: async (sessionId, text, cwd) => {
        calls.push({ sessionId, text, cwd })
      },
    })

    try {
      await dispatcher.enqueueFromReport(entry, makeReport({ job_id: "job_oc_1", summary: "OpenCode done" }))
      await waitFor(() => calls.length === 1)
      await dispatcher.flushDue()

      expect(calls[0]!.sessionId).toBe("oc-sess-42")
      expect(calls[0]!.cwd).toBe(projectDir)
      expect(calls[0]!.text).toContain("[untrusted worker output]")
      expect(calls[0]!.text).toContain("OpenCode done")

      const row = outbox.get(wakeDedupeKey("job_oc_1", "terminal"))
      expect(row?.status).toBe("delivered")
      const receipt = JSON.parse(row!.receipt_json!) as Record<string, unknown>
      expect(receipt.transport).toBe("opencode_prompt_async")
      expect(receipt.session_id).toBe("oc-sess-42")
    } finally {
      outbox.close()
    }
  })

  it("keeps Codex wake OFF by default (ledger_only) and calls runCodexResume only when enabled", async () => {
    const root = await makeTempDir("aibr-wake-codex-")
    const projectDir = join(root, "proj-codex")

    // Case 1: default (disabled)
    const stateDisabled = join(root, "orch-disabled")
    const configDisabled = makeOrchConfig({
      projects: [{ id: "proj-codex", path: projectDir, capabilities: ["review"], orchestrator: { kind: "codex" } }],
    })
    const callsDisabled: string[] = []
    const ledgerDisabled = new FileDispatchLedger(stateDisabled)
    const entryDisabled = await ledgerDisabled.recordDispatch({
      job_id: "job_codex_off",
      peer: "worker-node",
      project: "proj-codex",
      orchestrator_session_id: "codex-sess-1",
      status: "completed",
    })
    const outboxDisabled = new WakeOutboxStore(join(stateDisabled, "wake_outbox.db"))
    const dispatcherDisabled = createWakeDispatcher({
      stateDir: stateDisabled,
      config: configDisabled,
      outbox: outboxDisabled,
      runCodexResume: async (sessionId) => {
        callsDisabled.push(sessionId)
      },
    })

    try {
      await dispatcherDisabled.enqueueFromReport(entryDisabled, makeReport({ job_id: "job_codex_off" }))
      await waitFor(() => outboxDisabled.get(wakeDedupeKey("job_codex_off", "terminal"))?.status === "delivered")
      expect(callsDisabled).toHaveLength(0)
      const receipt = JSON.parse(outboxDisabled.get(wakeDedupeKey("job_codex_off", "terminal"))!.receipt_json!) as Record<
        string,
        unknown
      >
      expect(receipt.transport).toBe("ledger_only")
      expect(receipt.reason).toBe("codex_resume_disabled")
    } finally {
      outboxDisabled.close()
    }

    // Case 2: explicitly enabled
    const stateEnabled = join(root, "orch-enabled")
    const configEnabled = makeOrchConfig({
      projects: [{ id: "proj-codex", path: projectDir, capabilities: ["review"], orchestrator: { kind: "codex" } }],
      wake: { codex_resume_enabled: true },
    })
    const callsEnabled: Array<{ sessionId: string; text: string; cwd: string }> = []
    const ledgerEnabled = new FileDispatchLedger(stateEnabled)
    const entryEnabled = await ledgerEnabled.recordDispatch({
      job_id: "job_codex_on",
      peer: "worker-node",
      project: "proj-codex",
      orchestrator_session_id: "codex-sess-2",
      status: "completed",
    })
    const outboxEnabled = new WakeOutboxStore(join(stateEnabled, "wake_outbox.db"))
    const dispatcherEnabled = createWakeDispatcher({
      stateDir: stateEnabled,
      config: configEnabled,
      outbox: outboxEnabled,
      runCodexResume: async (sessionId, text, cwd) => {
        callsEnabled.push({ sessionId, text, cwd })
      },
    })

    try {
      await dispatcherEnabled.enqueueFromReport(entryEnabled, makeReport({ job_id: "job_codex_on", summary: "Codex done" }))
      await waitFor(() => callsEnabled.length === 1)
      await dispatcherEnabled.flushDue()

      expect(callsEnabled[0]!.sessionId).toBe("codex-sess-2")
      expect(callsEnabled[0]!.cwd).toBe(projectDir)
      expect(callsEnabled[0]!.text).toContain("Codex done")

      const receipt = JSON.parse(outboxEnabled.get(wakeDedupeKey("job_codex_on", "terminal"))!.receipt_json!) as Record<
        string,
        unknown
      >
      expect(receipt.transport).toBe("codex_exec_resume")
      expect(receipt.session_id).toBe("codex-sess-2")
    } finally {
      outboxEnabled.close()
    }
  })

  it("recovers stale sending wakes across restart without re-delivering already acknowledged wakes", async () => {
    const root = await makeTempDir("aibr-wake-restart-")
    const stateDir = join(root, "orch")
    const projectDir = join(root, "proj")
    const dbPath = join(stateDir, "wake_outbox.db")
    const config = makeOrchConfig({
      projects: [{ id: "proj", path: projectDir, capabilities: ["review"], orchestrator: { kind: "claude" } }],
    })

    let now = 1_000_000
    const received: WakeIpcEnvelope[] = []
    const ipc = await startWakeIpcServer({
      stateDir,
      cwd: projectDir,
      onWake: (envelope) => {
        received.push(envelope)
      },
    })

    // Phase 1: enqueue two wakes; deliver one, leave the second stuck in `sending` (simulated crash).
    const outbox1 = new WakeOutboxStore(dbPath)
    const deliveredWakeId = wakeDedupeKey("job_done", "terminal")
    const crashedWakeId = wakeDedupeKey("job_crashed", "terminal")

    outbox1.enqueue({
      wakeId: deliveredWakeId,
      jobId: "job_done",
      peer: "worker-node",
      trigger: "terminal",
      harness: "claude",
      payload: buildWakePayload({ jobId: "job_done", peer: "worker-node", status: "completed", summary: "already sent" }),
      nowMs: now,
    })
    outbox1.enqueue({
      wakeId: crashedWakeId,
      jobId: "job_crashed",
      peer: "worker-node",
      trigger: "terminal",
      harness: "claude",
      payload: buildWakePayload({ jobId: "job_crashed", peer: "worker-node", status: "failed", error: "boom" }),
      nowMs: now,
    })

    const claimed = outbox1.claimDue(now, 10)
    expect(claimed).toHaveLength(2)
    const deliveredRow = claimed.find((row) => row.wake_id === deliveredWakeId)!
    expect(outbox1.acknowledge(deliveredWakeId, deliveredRow.claim_token!, { transport: "claude_mcp_channel" }, now)).toBe(
      true,
    )
    // Simulate process crash while `job_crashed` is still `sending`.
    outbox1.close()

    // Phase 2: restart after claim lease expires.
    now += 120_000
    const outbox2 = new WakeOutboxStore(dbPath)
    const dispatcher2 = createWakeDispatcher({
      stateDir,
      config,
      outbox: outbox2,
      nowMs: () => now,
      pollIntervalMs: 60_000,
    })
    const stop = dispatcher2.start()

    try {
      await waitFor(() => received.length === 1)
      await dispatcher2.flushDue()

      expect(received).toHaveLength(1)
      expect(received[0]!.wake_id).toBe(crashedWakeId)
      expect(outbox2.get(crashedWakeId)?.status).toBe("delivered")
      expect(outbox2.get(deliveredWakeId)?.status).toBe("delivered")

      // Attempting to re-enqueue an already-delivered wake must be a no-op and never re-deliver.
      const reEnq = outbox2.enqueue({
        wakeId: deliveredWakeId,
        jobId: "job_done",
        peer: "worker-node",
        trigger: "terminal",
        harness: "claude",
        payload: buildWakePayload({ jobId: "job_done", peer: "worker-node", status: "completed", summary: "duplicate" }),
        nowMs: now + 1000,
      })
      expect(reEnq.enqueued).toBe(false)
      await dispatcher2.flushDue()
      expect(received).toHaveLength(1)
    } finally {
      stop()
      outbox2.close()
      await ipc.close()
    }
  })

  it("rejects cross-peer spoof on POST /report with 403 peer_mismatch and suppresses wake for unsolicited jobs", async () => {
    const root = await makeTempDir("aibr-wake-report-guard-")
    const orchState = join(root, "orch")
    const ledger = new FileDispatchLedger(orchState)
    await ledger.recordDispatch({
      job_id: "job_legit",
      peer: "worker-node",
      status: "running",
      at: "2026-12-31T00:00:00.000Z",
    })
    const config = makeOrchConfig({
      security: {
        auth_mode: "bearer-token",
        request_signing: "off",
        allowed_sources: [
          { source_agent_id: "worker-node", capabilities: [], requires_plan_approval: [] },
          { source_agent_id: "other-worker", capabilities: [], requires_plan_approval: [] },
        ],
      },
    })
    const wokenJobs: string[] = []
    const app = createApp({
      config,
      bearerToken: TOKEN,
      jobManager: new JobManager(new JsonFileJobStore(join(orchState, "jobs"))),
      opencodeClient: new FakeOpencodeClient(),
      callbackReporter: new CallbackReporter({ attempts: 1, baseDelayMs: 1 }),
      monitorSession: async () => undefined,
      taskGraphSyncer: new FakeTaskGraphSyncer(),
      dispatchLedger: ledger,
      onReportApplied: (entry) => {
        wokenJobs.push(entry.job_id)
      },
    })

    try {
      const spoofRes = await app.inject({
        method: "POST",
        url: "/report",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        payload: makeReport({ job_id: "job_legit", source_agent_id: "other-worker", status: "failed" }),
      })
      expect(spoofRes.statusCode).toBe(403)
      expect(spoofRes.json()).toEqual({
        code: "peer_mismatch",
        error: "Report source does not match dispatched peer",
      })
      expect((await ledger.get("job_legit"))?.last_status).toBe("running")
      expect(wokenJobs).toEqual([])

      // Unsolicited never-dispatched job is accepted for audit without waking orchestrator.
      const unsolicitedRes = await app.inject({
        method: "POST",
        url: "/report",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        payload: makeReport({ job_id: "job_never_dispatched", source_agent_id: "worker-node" }),
      })
      expect(unsolicitedRes.statusCode).toBe(202)
      expect(wokenJobs).toEqual([])
      expect((await ledger.get("job_never_dispatched"))?.last_status).toBe("completed")
    } finally {
      await app.close()
    }
  })

  it("flushDue recovers stale sending rows, handles out-of-order terminal handoff, preserves project_dir, and rejects invalid codex sessionId", async () => {
    const root = await makeTempDir("aibr-wake-regressions-")
    const stateDir = join(root, "orch")
    const projA = join(root, "proj-a")
    const projB = join(root, "proj-b")
    const dbPath = join(stateDir, "wake_outbox.db")
    const config = makeOrchConfig({
      projects: [
        { id: "proj-a", path: projA, capabilities: ["review"], orchestrator: { kind: "claude" } },
        { id: "proj-b", path: projB, capabilities: ["review"], orchestrator: { kind: "codex" } },
      ],
      wake: { codex_resume_enabled: true },
    })

    const receivedA: WakeIpcEnvelope[] = []
    const receivedB: WakeIpcEnvelope[] = []
    const ipcA = await startWakeIpcServer({ stateDir, cwd: projA, onWake: (e) => { receivedA.push(e) } })
    const ipcB = await startWakeIpcServer({ stateDir, cwd: projB, onWake: (e) => { receivedB.push(e) } })

    let now = 2_000_000
    const outbox1 = new WakeOutboxStore(dbPath)
    const codexCalls: string[] = []
    const dispatcher1 = createWakeDispatcher({
      stateDir,
      config,
      outbox: outbox1,
      nowMs: () => now,
      runCodexResume: async (sessionId) => {
        codexCalls.push(sessionId)
      },
    })

    try {
      // 1. Out-of-order handoff event transitioning non-terminal job to terminal still enqueues wake.
      const ledger = new FileDispatchLedger(stateDir)
      const dispatched = await ledger.recordDispatch({
        job_id: "job_ooo",
        peer: "worker-node",
        project: "proj-a",
        status: "running",
      })
      const handoffEvent: JobStatusEvent = {
        job_id: "job_ooo",
        seq: 3,
        kind: "handoff",
        source_agent_id: "worker-node",
        target_agent_id: "orch-node",
        status: "completed",
        occurred_at: "2026-12-31T00:00:10.000Z",
        handoff: { summary: "ooo handoff", outcome: "completed" },
      }
      await dispatcher1.enqueueFromEvent({ ...dispatched, last_status: "completed" }, handoffEvent)
      await waitFor(() => receivedA.length === 1)
      expect(receivedA[0]!.wake_id).toBe(wakeDedupeKey("job_ooo", "terminal"))
      expect(receivedB).toHaveLength(0)

      // 2. Codex session_id starting with '-' is rejected terminally without spawning codex.
      outbox1.enqueue({
        wakeId: wakeDedupeKey("job_bad_codex", "terminal"),
        jobId: "job_bad_codex",
        peer: "worker-node",
        trigger: "terminal",
        harness: "codex",
        targetSessionId: "--malicious",
        projectDir: projB,
        payload: buildWakePayload({ jobId: "job_bad_codex", peer: "worker-node", status: "completed" }),
        nowMs: now,
      })
      await dispatcher1.flushDue()
      expect(codexCalls).toEqual([])
      const badRow = outbox1.get(wakeDedupeKey("job_bad_codex", "terminal"))
      expect(badRow?.status).toBe("failed")
      expect(badRow?.last_error).toContain("invalid codex session_id")

      // 3. Stale sending row with persisted project_dir survives restart and flushDue() recovers & matches cwd.
      const staleId = wakeDedupeKey("job_stale_pd", "terminal")
      outbox1.enqueue({
        wakeId: staleId,
        jobId: "job_stale_pd",
        peer: "worker-node",
        trigger: "terminal",
        harness: "claude",
        projectDir: projA,
        payload: buildWakePayload({ jobId: "job_stale_pd", peer: "worker-node", status: "completed", summary: "recovered" }),
        nowMs: now,
      })
      const [stuck] = outbox1.claimDue(now, 1)
      expect(stuck?.status).toBe("sending")
      outbox1.close()

      now += 120_000
      const outbox2 = new WakeOutboxStore(dbPath)
      const dispatcher2 = createWakeDispatcher({
        stateDir,
        config,
        outbox: outbox2,
        nowMs: () => now,
      })
      try {
        await dispatcher2.flushDue()
        expect(receivedA.map((e) => e.wake_id)).toContain(staleId)
        expect(receivedB).toHaveLength(0)
        expect(outbox2.get(staleId)?.status).toBe("delivered")
      } finally {
        outbox2.close()
      }
    } finally {
      await ipcA.close()
      await ipcB.close()
    }
  })
})
