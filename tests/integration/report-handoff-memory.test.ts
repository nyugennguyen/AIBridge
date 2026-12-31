import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { CallbackReporter } from "../../src/callback/reporter.js"
import type { BridgeConfig } from "../../src/config/types.js"
import { FileDispatchLedger, type DispatchLedger } from "../../src/jobs/dispatch-ledger.js"
import { InMemoryJobEventLog } from "../../src/jobs/events.js"
import { JobManager } from "../../src/jobs/manager.js"
import { createProjectMemoryRepository } from "../../src/memory/handoff-writer.js"
import type { MemoryRepository } from "../../src/memory/ports.js"
import { AsyncEventQueue, type DriverRunHandle, type RuntimeDriver } from "../../src/runtime/driver.js"
import { JobRunner } from "../../src/runtime/job-runner.js"
import { createApp } from "../../src/server/app.js"
import { FakeOpencodeClient, FakeTaskGraphSyncer, InMemoryJobStore, testConfig, validTrigger } from "./fixtures.js"

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeStateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "aibridge-report-memory-"))
  tempDirs.push(dir)
  return dir
}

function makeConfig(): BridgeConfig {
  return {
    ...testConfig(),
    runtime: { kind: "claude" },
    projects: [{ id: "app-main", path: "/srv/apps/app", capabilities: ["testing"] }],
    capability_profiles: {
      testing: {
        requires_approval: false,
        claude: { allow: ["Read"] },
      },
    },
    security: {
      auth_mode: "bearer-token",
      allowed_sources: [{ source_agent_id: "dev-main", capabilities: ["testing"], requires_plan_approval: [] }],
    },
    planning: { plan_annotator_enabled: false, require_approval_for: [] },
  }
}

function makeReportPayload(overrides: Record<string, unknown> = {}) {
  return {
    job_id: "remote-job-1",
    source_agent_id: "dev-main",
    target_agent_id: "test-vps",
    status: "completed",
    summary: "Ran integration checks cleanly.",
    findings: [],
    artifacts: [{ type: "log", path: "/var/log/aibridge/remote-job-1.log" }],
    started_at: "2026-12-27T11:20:00.000Z",
    completed_at: "2026-12-27T11:25:00.000Z",
    ...overrides,
  }
}

async function readAllFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = []
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await readAllFilesRecursive(full)))
    } else {
      out.push(await readFile(full, "utf8"))
    }
  }
  return out
}

function fakeDriver(launched: string[]): RuntimeDriver {
  return {
    kind: "claude",
    async launch(input): Promise<DriverRunHandle> {
      launched.push(input.job.id)
      const q = new AsyncEventQueue<{ type: "result"; data: { summary: string } }>()
      q.push({ type: "result", data: { summary: "ok" } })
      q.close()
      return {
        runtimeSessionId: `claude-sess-${input.job.id}`,
        events: () => q,
        interrupt: async () => undefined,
        terminate: async () => undefined,
        result: async () => ({ state: "completed", summary: "ok", findings: [] }),
      }
    },
  }
}

async function eventually(condition: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe("POST /report project memory handoff integration", () => {
  it("persists a fixed-shape handoff record to <stateDir>/memory via FileMemoryRepository", async () => {
    const stateDir = await makeStateDir()
    const config = makeConfig()
    const dispatchLedger = new FileDispatchLedger(stateDir)
    await dispatchLedger.recordDispatch({
      job_id: "remote-job-1",
      peer: "dev-main",
      project: "/srv/apps/app",
      orchestrator_session_id: "orch-sess-42",
      status: "running",
    })
    const memoryRepository = createProjectMemoryRepository(stateDir)
    const app = createApp({
      config,
      bearerToken: "secret",
      jobManager: new JobManager(new InMemoryJobStore()),
      opencodeClient: new FakeOpencodeClient(),
      callbackReporter: new CallbackReporter({ attempts: 1, baseDelayMs: 1, fetcher: async () => new Response(null, { status: 200 }) }),
      monitorSession: async () => undefined,
      taskGraphSyncer: new FakeTaskGraphSyncer(),
      dispatchLedger,
      memoryRepository,
    })

    const res = await app.inject({
      method: "POST",
      url: "/report",
      headers: { authorization: "Bearer secret" },
      payload: makeReportPayload(),
    })
    expect(res.statusCode).toBe(202)
    expect(res.json()).toEqual({ accepted: true })

    const raw = await readFile(join(stateDir, "memory", "records.jsonl"), "utf8")
    const lines = raw.split("\n").filter((line) => line.trim().length > 0)
    expect(lines).toHaveLength(1)

    const stored = JSON.parse(lines[0]!) as {
      memoryId: string
      projectId: string
      kind: string
      scope: { kind: string; runId: string; taskId: string }
      author: { kind: string; nodeId: string }
      createdAt: string
      payload: { content: string; detail: Record<string, unknown> }
      sourceReferences: Array<{ namespace: string; id: string }>
    }

    expect(stored.memoryId).toMatch(/^memory\.[0-9a-f]{40}$/)
    expect(stored.projectId).toBe("app-main")
    expect(stored.kind).toBe("handoff")
    expect(stored.scope).toEqual({ kind: "task", runId: "orch-sess-42", taskId: "remote-job-1" })
    expect(stored.author).toEqual({ kind: "node", nodeId: "dev-main" })
    expect(stored.createdAt).toBe("2026-12-27T11:25:00.000Z")
    expect(stored.payload.content).toBe("Ran integration checks cleanly.")
    expect(stored.payload.detail).toMatchObject({
      toRoleId: "test-vps",
      fromActorLabel: "node:dev-main",
    })
    expect(stored.sourceReferences).toContainEqual({
      namespace: "handoff.reference",
      id: "log:/var/log/aibridge/remote-job-1.log",
    })
    await app.close()
  })

  it("strips canary secrets from summary, error, and artifacts so none remain on disk under <stateDir>/memory", async () => {
    const stateDir = await makeStateDir()
    const config = makeConfig()
    const canaryOpenAi = "sk-proj-AbCdEf1234567890GhIjKlMnOpQrStUvWxYz1234567890"
    const canaryGithub = "ghp_1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    const canaryTailscale = "tskey-auth-kAbCdEf12345-0123456789ABCDEFGHIJKLMNOP"

    // Supply a raw canary in ledgerEntry.error as well, so we verify handoff-writer
    // itself strips error secrets even if an upstream ledger entry carried one.
    const dispatchLedger: DispatchLedger = {
      recordDispatch: async () => {
        throw new Error("unused")
      },
      get: async () => undefined,
      list: async () => [],
      applyEvent: async () => ({ applied: false }),
      markRead: async () => false,
      markWorkerLost: async () => undefined,
      markWorkerLostTransition: async () => ({ transitioned: false }),
      applyReport: async (input) => ({
        job_id: input.job_id,
        peer: input.peer,
        project: "/srv/apps/app",
        last_status: input.status,
        last_event_seq: 1,
        error: `Worker auth failed with ${canaryTailscale}`,
        read: false,
        dispatched_at: input.started_at,
        updated_at: input.completed_at,
      }),
    }

    const memoryRepository = createProjectMemoryRepository(stateDir)
    const app = createApp({
      config,
      bearerToken: "secret",
      jobManager: new JobManager(new InMemoryJobStore()),
      opencodeClient: new FakeOpencodeClient(),
      callbackReporter: new CallbackReporter({ attempts: 1, baseDelayMs: 1, fetcher: async () => new Response(null, { status: 200 }) }),
      monitorSession: async () => undefined,
      taskGraphSyncer: new FakeTaskGraphSyncer(),
      dispatchLedger,
      memoryRepository,
    })

    const res = await app.inject({
      method: "POST",
      url: "/report",
      headers: { authorization: "Bearer secret" },
      payload: makeReportPayload({
        job_id: "remote-canary-job",
        status: "failed",
        summary: `Crash using ${canaryOpenAi} and ${canaryGithub}`,
        artifacts: [{ type: "log", path: `/tmp/${canaryTailscale}/trace.log` }],
      }),
    })
    expect(res.statusCode).toBe(202)

    const diskContents = await readAllFilesRecursive(join(stateDir, "memory"))
    expect(diskContents.length).toBeGreaterThan(0)
    const combined = diskContents.join("\n")
    expect(combined).not.toContain(canaryOpenAi)
    expect(combined).not.toContain(canaryGithub)
    expect(combined).not.toContain(canaryTailscale)
    expect(combined).toContain("[REDACTED]")

    const stored = JSON.parse((await readFile(join(stateDir, "memory", "records.jsonl"), "utf8")).trim()) as {
      redaction: { status: string }
    }
    expect(stored.redaction.status).toBe("redacted")
    await app.close()
  })

  it("is idempotent on duplicate POST /report deliveries", async () => {
    const stateDir = await makeStateDir()
    const config = makeConfig()
    const memoryRepository = createProjectMemoryRepository(stateDir)
    const app = createApp({
      config,
      bearerToken: "secret",
      jobManager: new JobManager(new InMemoryJobStore()),
      opencodeClient: new FakeOpencodeClient(),
      callbackReporter: new CallbackReporter({ attempts: 1, baseDelayMs: 1, fetcher: async () => new Response(null, { status: 200 }) }),
      monitorSession: async () => undefined,
      taskGraphSyncer: new FakeTaskGraphSyncer(),
      memoryRepository,
    })

    const payload = makeReportPayload({ job_id: "remote-dup-1" })
    const first = await app.inject({
      method: "POST",
      url: "/report",
      headers: { authorization: "Bearer secret" },
      payload,
    })
    const second = await app.inject({
      method: "POST",
      url: "/report",
      headers: { authorization: "Bearer secret" },
      payload,
    })

    expect(first.statusCode).toBe(202)
    expect(second.statusCode).toBe(202)

    const lines = (await readFile(join(stateDir, "memory", "records.jsonl"), "utf8"))
      .split("\n")
      .filter((line) => line.trim().length > 0)
    expect(lines).toHaveLength(1)
    await app.close()
  })

  it("still returns 202 and unblocks dependents when memoryRepository.append throws or rejects", async () => {
    const config = makeConfig()
    const launched: string[] = []
    const warnings: string[] = []
    const jobManager = new JobManager(new InMemoryJobStore(), { events: new InMemoryJobEventLog() })
    const jobRunner = new JobRunner({
      config,
      jobManager,
      reportTerminalJob: async () => undefined,
      drivers: { claude: fakeDriver(launched) },
      resolveRuntime: () => "claude",
    })

    const throwingRepo = {
      append: async () => {
        throw new Error("simulated memory write crash")
      },
    } as unknown as MemoryRepository

    const app = createApp({
      config,
      bearerToken: "secret",
      jobManager,
      jobRunner,
      opencodeClient: new FakeOpencodeClient(),
      callbackReporter: new CallbackReporter({ attempts: 1, baseDelayMs: 1, fetcher: async () => new Response(null, { status: 200 }) }),
      monitorSession: async () => undefined,
      taskGraphSyncer: new FakeTaskGraphSyncer(),
      memoryRepository: throwingRepo,
      log: (level, message) => {
        if (level === "warn") warnings.push(message)
      },
    })

    const blockedRes = await app.inject({
      method: "POST",
      url: "/trigger",
      headers: { authorization: "Bearer secret" },
      payload: validTrigger({
        job_id: "dep-after-memory-throw",
        depends_on: [{ agent_id: "dev-main", job_id: "remote-mem-err" }],
      }),
    })
    expect(blockedRes.statusCode).toBe(202)
    expect(blockedRes.json().status).toBe("blocked")

    const reportRes = await app.inject({
      method: "POST",
      url: "/report",
      headers: { authorization: "Bearer secret" },
      payload: makeReportPayload({ job_id: "remote-mem-err" }),
    })
    expect(reportRes.statusCode).toBe(202)
    expect(reportRes.json()).toEqual({ accepted: true })

    await eventually(() => launched.includes("dep-after-memory-throw"))
    expect(warnings.some((msg) => msg.includes("simulated memory write crash"))).toBe(true)
    await app.close()
  })
})
