import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { EgressOutboxStore } from "../../src/callback/egress-outbox.js"
import { CallbackReporter, startEgressOutboxDrain } from "../../src/callback/reporter.js"
import { StatusEventPusher, statusEventOutboxId } from "../../src/callback/status-event-pusher.js"
import { FileDispatchLedger } from "../../src/jobs/dispatch-ledger.js"
import { JobManager } from "../../src/jobs/manager.js"
import { SqliteJobEventLog } from "../../src/jobs/sqlite-event-log.js"
import { JsonFileJobStore } from "../../src/jobs/store.js"
import { SqliteEventStore } from "../../src/orchestration/event-store/index.js"
import { loadOrCreateNodeKey } from "../../src/pairing/files.js"
import { FilePeerStore } from "../../src/pairing/peer-store.js"
import { publicNodeKeyOf } from "../../src/mesh/identity/node-key.js"
import { createProfileRequestSigner, signedRequestHeaders } from "../../src/pairing/signer.js"
import { createRequestIdentityGuard } from "../../src/pairing/verifier.js"
import { createApp } from "../../src/server/app.js"
import { FakeOpencodeClient, FakeTaskGraphSyncer, testConfig } from "./fixtures.js"

const TOKEN = "tok-status-push-0123456789abcdef"

async function makeSignedHarness() {
  const root = await mkdtemp(join(tmpdir(), "aibr-status-push-"))
  const workerState = join(root, "worker")
  const orchState = join(root, "orch")
  const workerKey = await loadOrCreateNodeKey(workerState)
  const orchPeers = new FilePeerStore(orchState)
  await orchPeers.pairPeer({
    agentId: "worker-node",
    key: publicNodeKeyOf(workerKey),
    enrollmentId: "enr-worker",
    displayName: "worker-node",
    now: Date.now(),
  })
  const orchLedger = new FileDispatchLedger(orchState)
  const orchConfig = {
    ...testConfig(),
    agent_id: "orch-node",
    accept_jobs: false,
    bridge: { host: "127.0.0.1", port: 8787, public_url: "http://127.0.0.1:8787", ingress_mode: "engine" as const },
    // Intentionally "off" to prove /jobs/events STILL requires valid signatures.
    security: {
      auth_mode: "bearer-token" as const,
      request_signing: "off" as const,
      allowed_sources: [{ source_agent_id: "worker-node", capabilities: [], requires_plan_approval: [] }],
    },
    agents: [],
    projects: [],
  }
  const app = createApp({
    config: orchConfig,
    bearerToken: TOKEN,
    jobManager: new JobManager(new JsonFileJobStore(join(orchState, "jobs"))),
    opencodeClient: new FakeOpencodeClient(),
    callbackReporter: new CallbackReporter({ attempts: 1, baseDelayMs: 1 }),
    monitorSession: async () => undefined,
    taskGraphSyncer: new FakeTaskGraphSyncer(),
    requestIdentity: createRequestIdentityGuard({ mode: "off", peers: orchPeers }),
    dispatchLedger: orchLedger,
  })
  return { root, workerState, orchState, workerKey, orchPeers, orchLedger, orchConfig, app }
}

describe("POST /jobs/events & StatusEventPusher (3.3-E4-T3, ADR 0018)", () => {
  it("refuses unsigned, forged-source, unlisted-source, and unknown-job requests", async () => {
    const h = await makeSignedHarness()
    const payload = {
      job_id: "job_1",
      seq: 1,
      kind: "status_changed",
      source_agent_id: "worker-node",
      target_agent_id: "orch-node",
      status: "running",
      occurred_at: "2026-12-26T00:00:00.000Z",
    }

    // 1. Unsigned refused even when request_signing is "off".
    const unsigned = await h.app.inject({
      method: "POST",
      url: "/jobs/events",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      payload,
    })
    expect(unsigned.statusCode).toBe(401)
    expect(unsigned.json().code).toBe("signature_required")

    // 2. Signed with mismatched source_agent_id refused with 403.
    const forgedBody = { ...payload, source_agent_id: "evil-node" }
    const forged = await h.app.inject({
      method: "POST",
      url: "/jobs/events",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        ...signedRequestHeaders({
          key: h.workerKey,
          agentId: "worker-node",
          method: "POST",
          url: "http://127.0.0.1:8787/jobs/events",
          body: forgedBody,
          now: Date.now(),
        }),
      },
      payload: forgedBody,
    })
    expect(forged.statusCode).toBe(403)

    // 3. Valid signature for unknown job_id returns 404.
    const unknownJob = await h.app.inject({
      method: "POST",
      url: "/jobs/events",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        ...signedRequestHeaders({
          key: h.workerKey,
          agentId: "worker-node",
          method: "POST",
          url: "http://127.0.0.1:8787/jobs/events",
          body: payload,
          now: Date.now(),
        }),
      },
      payload,
    })
    expect(unknownJob.statusCode).toBe(404)
    expect(unknownJob.json().code).toBe("unknown_job")

    // 4. Valid signature from non-allowlisted source returns 403.
    h.orchConfig.security.allowed_sources.length = 0
    const unlisted = await h.app.inject({
      method: "POST",
      url: "/jobs/events",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        ...signedRequestHeaders({
          key: h.workerKey,
          agentId: "worker-node",
          method: "POST",
          url: "http://127.0.0.1:8787/jobs/events",
          body: payload,
          now: Date.now(),
        }),
      },
      payload,
    })
    expect(unlisted.statusCode).toBe(403)
  })

  it("retries transiently failed pushes via EgressOutboxStore, deduplicates (job_id, seq), and prevents terminal regression", async () => {
    const h = await makeSignedHarness()
    await h.orchLedger.recordDispatch({ job_id: "job_push", peer: "worker-node", status: "accepted" })

    const outbox = new EgressOutboxStore(join(h.workerState, "egress.db"))
    const signer = createProfileRequestSigner({ stateDir: h.workerState, agentId: "worker-node" })
    let attempt = 0
    const deliveredResponses: Array<{ status: number; body: unknown }> = []

    const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      attempt += 1
      if (attempt === 1) return new Response("busy", { status: 503 })
      const injected = await h.app.inject({
        method: "POST",
        url: new URL(url).pathname,
        headers: {
          ...(init?.headers as Record<string, string>),
          host: new URL(url).host,
        },
        payload: String(init?.body ?? ""),
      })
      const parsed = injected.json()
      deliveredResponses.push({ status: injected.statusCode, body: parsed })
      return new Response(JSON.stringify(parsed), { status: injected.statusCode, headers: { "content-type": "application/json" } })
    }

    const pusher = new StatusEventPusher({
      agentId: "worker-node",
      agents: [{ id: "orch-node", url: "http://127.0.0.1:8787" }],
      outboxStore: outbox,
      bearerToken: TOKEN,
      signer,
      fetcher,
      nowMs: () => 1_000_000,
    })

    const job = {
      id: "job_push",
      trigger: {
        job_id: "job_push",
        source_agent_id: "orch-node",
        target_agent_id: "worker-node",
        capability: "testing",
        project_dir: "/srv/app",
        prompt: "hi",
        callback_url: "http://127.0.0.1:8787/report",
        timeout_seconds: 60,
      },
      status: "running" as const,
      createdAt: "2026-12-26T00:00:00.000Z",
      updatedAt: "2026-12-26T00:00:01.000Z",
    }
    const ev = { job_id: "job_push", seq: 2, at: "2026-12-26T00:00:01.000Z", type: "status" as const, data: { status: "running" } }

    // First push hits 503 -> stays pending in outbox.
    const row1 = await pusher.push(job, ev)
    expect(row1?.outbox_id).toBe(statusEventOutboxId("job_push", 2))
    expect(row1?.status).toBe("pending")

    // Re-pushing same (job_id, seq) deduplicates to a single outbox row.
    await pusher.push(job, ev)
    expect(outbox.getByJobId("job_push")).toHaveLength(1)

    // Drain retries past backoff -> succeeds with fresh signature and updates ledger.
    const reporter = new CallbackReporter({ attempts: 1, baseDelayMs: 1, outboxStore: outbox, signer, fetcher })
    const drained = await reporter.drainPending(TOKEN, { nowMs: 1_000_000 + 60_000 })
    expect(drained.delivered).toBe(1)
    expect(deliveredResponses[0]).toEqual({ status: 202, body: { accepted: true, duplicate: false } })
    expect(await h.orchLedger.get("job_push")).toMatchObject({ last_status: "running", last_event_seq: 2 })

    // Duplicate seq sent directly returns duplicate: true.
    const dupBody = {
      job_id: "job_push",
      seq: 2,
      kind: "status_changed",
      source_agent_id: "worker-node",
      target_agent_id: "orch-node",
      status: "failed",
      occurred_at: "2026-12-26T00:00:02.000Z",
    }
    const dupRes = await h.app.inject({
      method: "POST",
      url: "/jobs/events",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        ...signedRequestHeaders({ key: h.workerKey, agentId: "worker-node", method: "POST", url: "http://127.0.0.1:8787/jobs/events", body: dupBody, now: Date.now() }),
      },
      payload: dupBody,
    })
    expect(dupRes.statusCode).toBe(202)
    expect(dupRes.json()).toEqual({ accepted: true, duplicate: true })

    // Completed status cannot be regressed by a later non-terminal event.
    const doneBody = { ...dupBody, seq: 3, kind: "result", status: "completed" }
    await h.app.inject({
      method: "POST",
      url: "/jobs/events",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        ...signedRequestHeaders({ key: h.workerKey, agentId: "worker-node", method: "POST", url: "http://127.0.0.1:8787/jobs/events", body: doneBody, now: Date.now() }),
      },
      payload: doneBody,
    })
    const regressBody = { ...dupBody, seq: 4, kind: "status_changed", status: "running" }
    const regressRes = await h.app.inject({
      method: "POST",
      url: "/jobs/events",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        ...signedRequestHeaders({ key: h.workerKey, agentId: "worker-node", method: "POST", url: "http://127.0.0.1:8787/jobs/events", body: regressBody, now: Date.now() }),
      },
      payload: regressBody,
    })
    expect(regressRes.statusCode).toBe(202)
    expect(regressRes.json()).toEqual({ accepted: true, duplicate: true })
    expect((await h.orchLedger.get("job_push"))?.last_status).toBe("completed")

    outbox.close()
  })

  it("marks HTTP 404 from a 3.2.x peer terminal as peer_unsupported without retrying", async () => {
    const root = await mkdtemp(join(tmpdir(), "aibr-status-404-"))
    const outbox = new EgressOutboxStore(join(root, "egress.db"))
    const pusher = new StatusEventPusher({
      agentId: "worker-node",
      agents: [{ id: "old-orch", url: "http://127.0.0.1:8787" }],
      outboxStore: outbox,
      bearerToken: TOKEN,
      fetcher: async () => new Response("Not Found", { status: 404 }),
    })

    const row = await pusher.push(
      {
        id: "j_old",
        trigger: {
          job_id: "j_old",
          source_agent_id: "old-orch",
          target_agent_id: "worker-node",
          capability: "testing",
          project_dir: "/srv/app",
          prompt: "hi",
          callback_url: "http://127.0.0.1:8787/report",
          timeout_seconds: 60,
        },
        status: "running",
        createdAt: "2026-12-26T00:00:00.000Z",
        updatedAt: "2026-12-26T00:00:01.000Z",
      },
      { job_id: "j_old", seq: 1, at: "2026-12-26T00:00:01.000Z", type: "status", data: { status: "running" } },
    )
    expect(row?.status).toBe("failed")
    expect(row?.terminal_error).toBe("peer_unsupported")
    outbox.close()
  })

  it("persists approve_hint, summary, and handoff and rejects concurrent/terminal-to-different-terminal races atomically", async () => {
    const h = await makeSignedHarness()
    await h.orchLedger.recordDispatch({ job_id: "job_race", peer: "worker-node", status: "accepted" })
    const appliedEvents: Array<{ job_id: string; seq: number; status: string }> = []
    const appWithHook = createApp({
      config: h.orchConfig,
      bearerToken: TOKEN,
      jobManager: new JobManager(new JsonFileJobStore(join(h.orchState, "jobs"))),
      opencodeClient: new FakeOpencodeClient(),
      callbackReporter: new CallbackReporter({ attempts: 1, baseDelayMs: 1 }),
      monitorSession: async () => undefined,
      taskGraphSyncer: new FakeTaskGraphSyncer(),
      requestIdentity: createRequestIdentityGuard({ mode: "off", peers: h.orchPeers }),
      dispatchLedger: h.orchLedger,
      onDispatchEventApplied: (entry, ev) => {
        appliedEvents.push({ job_id: entry.job_id, seq: ev.seq, status: entry.last_status })
      },
    } as Parameters<typeof createApp>[0])

    const sendSigned = async (body: Record<string, unknown>) =>
      appWithHook.inject({
        method: "POST",
        url: "/jobs/events",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          ...signedRequestHeaders({
            key: h.workerKey,
            agentId: "worker-node",
            method: "POST",
            url: "http://127.0.0.1:8787/jobs/events",
            body,
            now: Date.now(),
          }),
        },
        payload: body,
      })

    const approvalBody = {
      job_id: "job_race",
      seq: 1,
      kind: "approval_requested",
      source_agent_id: "worker-node",
      target_agent_id: "orch-node",
      status: "awaiting_approval",
      occurred_at: "2026-12-26T00:00:01.000Z",
      approve_hint: "aibr approve job_race",
    }
    const approvalRes = await sendSigned(approvalBody)
    expect(approvalRes.statusCode).toBe(202)
    expect(approvalRes.json()).toEqual({ accepted: true, duplicate: false })
    expect((await h.orchLedger.get("job_race"))?.approve_hint).toBe("aibr approve job_race")

    // Fire concurrent duplicate seq=2 events: exactly one must win duplicate: false.
    const dupA = {
      ...approvalBody,
      seq: 2,
      kind: "result",
      status: "completed",
      summary: "finished ok",
      occurred_at: "2026-12-26T00:00:02.000Z",
    }
    const dupB = {
      ...approvalBody,
      seq: 2,
      kind: "result",
      status: "failed",
      error: "should lose",
      occurred_at: "2026-12-26T00:00:02.000Z",
    }
    const [resA, resB] = await Promise.all([sendSigned(dupA), sendSigned(dupB)])
    expect(resA.statusCode).toBe(202)
    expect(resB.statusCode).toBe(202)
    const dupFlags = [resA.json().duplicate, resB.json().duplicate].sort()
    expect(dupFlags).toEqual([false, true])

    const winner = (await h.orchLedger.get("job_race"))!
    const oppositeStatus = winner.last_status === "completed" ? "failed" : "completed"

    // Terminal -> different terminal rejected.
    const diffTermRes = await sendSigned({
      ...approvalBody,
      seq: 3,
      kind: "result",
      status: oppositeStatus,
      occurred_at: "2026-12-26T00:00:03.000Z",
    })
    expect(diffTermRes.statusCode).toBe(202)
    expect(diffTermRes.json()).toEqual({ accepted: true, duplicate: true })
    expect((await h.orchLedger.get("job_race"))?.last_status).toBe(winner.last_status)

    // Same-terminal handoff attaches last_handoff and triggers hook once.
    const handoffRes = await sendSigned({
      ...approvalBody,
      seq: 4,
      kind: "handoff",
      status: winner.last_status,
      occurred_at: "2026-12-26T00:00:04.000Z",
      handoff: {
        summary: "handoff summary",
        outcome: winner.last_status,
        findings_count: 1,
      },
    })
    expect(handoffRes.statusCode).toBe(202)
    expect(handoffRes.json()).toEqual({ accepted: true, duplicate: false })
    expect((await h.orchLedger.get("job_race"))?.last_handoff?.summary).toBe("handoff summary")
    expect(appliedEvents.filter((e) => e.seq === 2)).toHaveLength(1)
    expect(appliedEvents.some((e) => e.seq === 4)).toBe(true)
    if (winner.last_status === "completed") {
      expect(winner.last_event_summary).toBe("finished ok")
    }
  })

  it("rejects cross-peer spoof on POST /jobs/events with 403 peer_mismatch without mutating ledger", async () => {
    const h = await makeSignedHarness()
    const otherKey = await loadOrCreateNodeKey(join(h.root, "other-worker"))
    await h.orchPeers.pairPeer({
      agentId: "other-worker",
      key: publicNodeKeyOf(otherKey),
      enrollmentId: "enr-other",
      displayName: "other-worker",
      now: Date.now(),
    })
    h.orchConfig.security.allowed_sources.push({
      source_agent_id: "other-worker",
      capabilities: [],
      requires_plan_approval: [],
    })
    await h.orchLedger.recordDispatch({ job_id: "job_owned", peer: "worker-node", status: "running" })

    const spoofBody = {
      job_id: "job_owned",
      seq: 1,
      kind: "result",
      source_agent_id: "other-worker",
      target_agent_id: "orch-node",
      status: "failed",
      error: "spoofed",
      occurred_at: "2026-12-26T00:00:05.000Z",
    }
    const res = await h.app.inject({
      method: "POST",
      url: "/jobs/events",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        ...signedRequestHeaders({
          key: otherKey,
          agentId: "other-worker",
          method: "POST",
          url: "http://127.0.0.1:8787/jobs/events",
          body: spoofBody,
          now: Date.now(),
        }),
      },
      payload: spoofBody,
    })
    expect(res.statusCode).toBe(403)
    expect(res.json()).toEqual({
      code: "peer_mismatch",
      error: "Event source does not match dispatched peer",
    })
    const entry = await h.orchLedger.get("job_owned")
    expect(entry?.last_status).toBe("running")
    expect(entry?.last_event_seq).toBe(0)
    expect(entry?.error).toBeUndefined()
  })

  it("persists status events synchronously on transition and drains pending + stale rows in seq order via startEgressOutboxDrain", async () => {
    const h = await makeSignedHarness()
    await h.orchLedger.recordDispatch({ job_id: "job_drain", peer: "worker-node", status: "accepted" })
    const appliedEvents: Array<{ job_id: string; seq: number; status: string }> = []
    const orchApp = createApp({
      config: h.orchConfig,
      bearerToken: TOKEN,
      jobManager: new JobManager(new JsonFileJobStore(join(h.orchState, "jobs"))),
      opencodeClient: new FakeOpencodeClient(),
      callbackReporter: new CallbackReporter({ attempts: 1, baseDelayMs: 1 }),
      monitorSession: async () => undefined,
      taskGraphSyncer: new FakeTaskGraphSyncer(),
      requestIdentity: createRequestIdentityGuard({ mode: "off", peers: h.orchPeers }),
      dispatchLedger: h.orchLedger,
      onDispatchEventApplied: (entry, ev) => {
        appliedEvents.push({ job_id: entry.job_id, seq: ev.seq, status: entry.last_status })
      },
    } as Parameters<typeof createApp>[0])

    const eventStore = SqliteEventStore.open({ path: join(h.workerState, "events.sqlite") })
    const outbox = new EgressOutboxStore(join(h.workerState, "egress_outbox.db"))
    const signer = createProfileRequestSigner({ stateDir: h.workerState, agentId: "worker-node" })
    const jobEvents = new SqliteJobEventLog(eventStore, { legacyJobsDir: join(h.workerState, "jobs") })

    // Fixed timestamp in the past so same-ms rowid ordering AND immediate drain retry after 503 are exercised deterministically.
    const fixedPastMs = Date.now() - 60_000
    let requesterHealthy = false
    const deliveredSeqs: number[] = []
    const inflightDeliveries: Array<Promise<unknown>> = []

    const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      if (!requesterHealthy) {
        return new Response("unavailable", { status: 503 })
      }
      const parsedPayload = JSON.parse(String(init?.body ?? "{}")) as { seq?: number }
      if (typeof parsedPayload.seq === "number") {
        deliveredSeqs.push(parsedPayload.seq)
      }
      const injected = await orchApp.inject({
        method: "POST",
        url: new URL(url).pathname,
        headers: {
          ...(init?.headers as Record<string, string>),
          host: new URL(url).host,
        },
        payload: String(init?.body ?? ""),
      })
      return new Response(injected.body, {
        status: injected.statusCode,
        headers: { "content-type": "application/json" },
      })
    }

    const pusher = new StatusEventPusher({
      agentId: "worker-node",
      agents: [{ id: "orch-node", url: "http://127.0.0.1:8787" }],
      outboxStore: outbox,
      bearerToken: TOKEN,
      signer,
      fetcher,
      nowMs: () => fixedPastMs,
    })

    const manager = new JobManager(new JsonFileJobStore(join(h.workerState, "jobs")), {
      events: jobEvents,
      onStatusEvent: (job, event) => {
        const { delivered } = pusher.enqueueAndDeliver(job, event)
        inflightDeliveries.push(delivered)
      },
    })

    const trigger = {
      job_id: "job_drain",
      source_agent_id: "orch-node",
      target_agent_id: "worker-node",
      capability: "testing",
      project_dir: "/srv/app",
      prompt: "run",
      callback_url: "http://127.0.0.1:8787/report",
      timeout_seconds: 60,
    }

    await manager.createJob(trigger)
    expect(outbox.get(statusEventOutboxId("job_drain", 1))).not.toBeNull()
    await manager.markRunning("job_drain")
    expect(outbox.get(statusEventOutboxId("job_drain", 2))).not.toBeNull()
    await manager.markCompleted("job_drain")
    expect(outbox.get(statusEventOutboxId("job_drain", 3))).not.toBeNull()

    await Promise.all(inflightDeliveries)
    expect(outbox.getByJobId("job_drain").map((row) => row.status)).toEqual(["pending", "pending", "pending"])
    expect(outbox.getByJobId("job_drain").map((row) => row.outbox_id)).toEqual([
      statusEventOutboxId("job_drain", 1),
      statusEventOutboxId("job_drain", 2),
      statusEventOutboxId("job_drain", 3),
    ])

    // Simulate a stale 'sending' row left behind by a crashed worker on seq=2.
    const staleClaim = outbox.claimById(statusEventOutboxId("job_drain", 2), fixedPastMs + 1_000)
    expect(staleClaim.row?.status).toBe("sending")

    // Requester recovers; background drain should reclaim stale seq=2 and deliver [1, 2, 3] in order.
    requesterHealthy = true
    const reporter = new CallbackReporter({
      attempts: 1,
      baseDelayMs: 1,
      outboxStore: outbox,
      signer,
      fetcher,
    })
    const stopDrain = startEgressOutboxDrain({
      callbackReporter: reporter,
      bearerToken: TOKEN,
      intervalMs: 20,
    })

    try {
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline) {
        if (outbox.getByJobId("job_drain").every((row) => row.status === "delivered")) break
        await new Promise((resolve) => setTimeout(resolve, 15))
      }
      expect(outbox.getByJobId("job_drain").map((row) => row.status)).toEqual(["delivered", "delivered", "delivered"])
      expect(deliveredSeqs).toEqual([1, 2, 3])
      expect(appliedEvents.map((ev) => ev.seq)).toEqual([1, 2, 3])
      expect(appliedEvents.filter((ev) => ev.status === "completed")).toHaveLength(1)
      expect(await h.orchLedger.get("job_drain")).toMatchObject({ last_status: "completed", last_event_seq: 3 })
    } finally {
      stopDrain()
      outbox.close()
      eventStore.close()
    }
  })

  it("serializes per-job HTTP delivery in StatusEventPusher.enqueueAndDeliver", async () => {
    const root = await mkdtemp(join(tmpdir(), "aibr-status-order-"))
    const outbox = new EgressOutboxStore(join(root, "egress.db"))
    const events: string[] = []
    let releaseFirst: (() => void) | undefined
    let markFirstStarted: (() => void) | undefined
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve
    })
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const fetcher = async (_url: string, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { seq: number }
      events.push(`start:${body.seq}`)
      if (body.seq === 1) {
        markFirstStarted?.()
        await firstGate
      }
      events.push(`end:${body.seq}`)
      return new Response(JSON.stringify({ accepted: true, duplicate: false }), {
        status: 202,
        headers: { "content-type": "application/json" },
      })
    }

    const pusher = new StatusEventPusher({
      agentId: "worker-node",
      agents: [{ id: "orch-node", url: "http://127.0.0.1:8787" }],
      outboxStore: outbox,
      bearerToken: TOKEN,
      fetcher,
    })

    const baseJob = {
      id: "job_serial",
      trigger: {
        job_id: "job_serial",
        source_agent_id: "orch-node",
        target_agent_id: "worker-node",
        capability: "testing",
        project_dir: "/srv/app",
        prompt: "hi",
        callback_url: "http://127.0.0.1:8787/report",
        timeout_seconds: 60,
      },
      createdAt: "2026-12-26T00:00:00.000Z",
      updatedAt: "2026-12-26T00:00:01.000Z",
    }

    const r1 = pusher.enqueueAndDeliver(
      { ...baseJob, status: "running" },
      { job_id: "job_serial", seq: 1, at: "2026-12-26T00:00:01.000Z", type: "status", data: { status: "running" } },
    )
    const r2 = pusher.enqueueAndDeliver(
      { ...baseJob, status: "completed" },
      { job_id: "job_serial", seq: 2, at: "2026-12-26T00:00:02.000Z", type: "status", data: { status: "completed" } },
    )

    // Both rows persisted synchronously before either HTTP response returns.
    expect(r1.row?.outbox_id).toBe(statusEventOutboxId("job_serial", 1))
    expect(r2.row?.outbox_id).toBe(statusEventOutboxId("job_serial", 2))

    await firstStarted
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(events).toEqual(["start:1"])

    releaseFirst?.()
    await Promise.all([r1.delivered, r2.delivered])
    expect(events).toEqual(["start:1", "end:1", "start:2", "end:2"])

    outbox.close()
  })
})
