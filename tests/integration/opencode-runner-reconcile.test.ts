import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { BridgeConfig, ReportCallback } from "../../src/config/types.js"
import { CANCELLED_BY_REQUESTER, cancelJob } from "../../src/jobs/cancel.js"
import { InMemoryJobEventLog } from "../../src/jobs/events.js"
import { JobManager } from "../../src/jobs/manager.js"
import {
  INTERRUPTED_BY_RESTART,
  NOT_RELAUNCHED_AFTER_RESTART,
  reconcileJobsAfterRestart,
  relaunchRefusal,
} from "../../src/jobs/reconcile.js"
import type { JobRecord } from "../../src/jobs/types.js"
import { AsyncEventQueue, type DriverRunHandle, type RuntimeDriver } from "../../src/runtime/driver.js"
import { JobRunner } from "../../src/runtime/job-runner.js"
import { terminateOrphanedRuntimeProcesses } from "../../src/runtime/orphan-processes.js"
import { FileRuntimeProcessRegistry } from "../../src/runtime/process-registry.js"
import { relaunchRunnerJobs } from "../../src/server/routes/claude-dispatch.js"
import { buildTestApp, FakeOpencodeClient, FakeTaskGraphSyncer, InMemoryJobStore, testConfig } from "./fixtures.js"

const T0 = new Date(Date.now() - 5_000).toISOString()

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function eventually(condition: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

class ControlledOpencodeClient extends FakeOpencodeClient {
  readonly aborted: string[] = []
  healthCalls = 0
  healthy: boolean | (() => boolean | Promise<boolean>)

  constructor(healthy: boolean | (() => boolean | Promise<boolean>) = true) {
    super()
    this.healthy = healthy
  }

  override async health(): Promise<boolean> {
    this.healthCalls += 1
    return typeof this.healthy === "function" ? this.healthy() : this.healthy
  }

  override async abortSession(sessionId?: string): Promise<void> {
    this.aborted.push(String(sessionId))
  }
}

function fakeDriver(kind: "claude" | "opencode", launched: string[]): RuntimeDriver {
  return {
    kind,
    async launch(input): Promise<DriverRunHandle> {
      launched.push(`${kind}:${input.job.id}`)
      const q = new AsyncEventQueue<{ type: "result"; data: { summary: string } }>()
      q.push({ type: "result", data: { summary: `${kind} completed` } })
      q.close()
      return {
        runtimeSessionId: `${kind}-sess-${input.job.id}`,
        events: () => q,
        interrupt: async () => undefined,
        terminate: async () => undefined,
        result: async () => ({ state: "completed", summary: `${kind} completed`, findings: [] }),
      }
    },
  }
}

function runnerConfig(): BridgeConfig {
  const base = testConfig()
  return {
    ...base,
    runtime: { kind: "opencode" },
    projects: [
      { id: "proj-opencode", path: "/srv/apps/opencode", capabilities: ["shared", "claude-only"], runtime: { kind: "opencode" } },
      { id: "proj-claude", path: "/srv/apps/claude", capabilities: ["shared", "claude-only"], runtime: { kind: "claude" } },
    ],
    capability_profiles: {
      shared: {
        requires_approval: false,
        claude: { allow: ["Read"] },
        opencode: { allow_tools: ["read"] },
      },
      "claude-only": {
        requires_approval: false,
        allow: ["Read"],
      },
    },
    security: {
      auth_mode: "bearer-token",
      allowed_sources: [
        { source_agent_id: "dev-main", capabilities: ["shared", "claude-only"], requires_plan_approval: [] },
      ],
    },
    planning: { plan_annotator_enabled: false, require_approval_for: [] },
  }
}

function storedJob(
  id: string,
  status: JobRecord["status"],
  overrides: Partial<JobRecord> = {},
  options: { capability?: string; projectDir?: string } = {},
): JobRecord {
  const capability = options.capability ?? "shared"
  const projectDir = options.projectDir ?? "/srv/apps/opencode"
  return {
    id,
    trigger: {
      job_id: id,
      source_agent_id: "dev-main",
      target_agent_id: "test-vps",
      capability,
      project_dir: projectDir,
      prompt: `Run ${id}.`,
      callback_url: "http://dev-main.tailnet:8787/report",
      timeout_seconds: 600,
    },
    status,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  }
}

describe("OpenCode runner restart reconciliation", () => {
  it("aborts old OpenCode sessions using runtimeSessionId when opencodeSessionId is unset", async () => {
    const config = runnerConfig()
    const store = new InMemoryJobStore()
    await store.save(
      storedJob("oc-rt-only", "running", {
        runtime: "opencode",
        runtimeSessionId: "ses_from_runtime_only",
        launchStartedAt: T0,
      }),
    )
    await store.save(
      storedJob("oc-legacy", "running", {
        runtime: "opencode",
        opencodeSessionId: "ses_legacy_field",
        runtimeSessionId: "ses_should_not_win",
        launchStartedAt: T0,
      }),
    )
    await store.save(
      storedJob(
        "claude-running",
        "running",
        {
          runtime: "claude",
          runtimeSessionId: "claude_sess_ignored",
          launchStartedAt: T0,
        },
        { projectDir: "/srv/apps/claude" },
      ),
    )

    const jobManager = new JobManager(store)
    const opencode = new ControlledOpencodeClient(true)

    const result = await reconcileJobsAfterRestart({
      jobManager,
      config,
      abortOpencodeSession: (sessionId) => opencode.abortSession(sessionId),
      now: new Date().toISOString(),
    })

    expect(result.interrupted.map((job) => job.id).sort()).toEqual(["claude-running", "oc-legacy", "oc-rt-only"])
    for (const job of result.interrupted) {
      expect(job.error).toBe(INTERRUPTED_BY_RESTART)
    }

    await eventually(() => opencode.aborted.length === 2)
    expect(opencode.aborted.sort()).toEqual(["ses_from_runtime_only", "ses_legacy_field"])
  })

  it("fails closed in relaunchRefusal and reconcileJobsAfterRestart when a profile lacks .opencode", async () => {
    const config = runnerConfig()
    const job = storedJob("oc-missing-section", "accepted", {}, { capability: "claude-only", projectDir: "/srv/apps/opencode" })

    const refusal = relaunchRefusal(job, config)
    expect(refusal).toBeDefined()
    expect(refusal?.toLowerCase()).toContain("opencode")

    const store = new InMemoryJobStore()
    await store.save(job)
    const jobManager = new JobManager(store)

    const result = await reconcileJobsAfterRestart({
      jobManager,
      config,
      now: new Date().toISOString(),
    })

    expect(result.relaunch).toEqual([])
    expect(result.declined).toHaveLength(1)
    expect(result.declined[0]?.id).toBe("oc-missing-section")
    expect(result.declined[0]?.status).toBe("failed")
    expect(result.declined[0]?.error).toContain(NOT_RELAUNCHED_AFTER_RESTART)
    expect(result.declined[0]?.launchStartedAt).toBeUndefined()
  })

  it("relaunches eligible OpenCode jobs via relaunchRunnerJobs and JobRunner", async () => {
    const config = runnerConfig()
    const store = new InMemoryJobStore()
    await store.save(storedJob("oc-relaunch-1", "accepted"))
    const jobManager = new JobManager(store, { events: new InMemoryJobEventLog() })
    const launched: string[] = []
    const reported: ReportCallback[] = []
    const reportTerminalJob = async (job: JobRecord): Promise<void> => {
      reported.push({
        job_id: job.id,
        source_agent_id: config.agent_id,
        target_agent_id: job.trigger.source_agent_id,
        status: job.status === "completed" ? "completed" : "failed",
        summary: job.runtimeResult?.summary ?? job.error ?? "",
        findings: [],
        artifacts: [],
        started_at: job.createdAt,
        completed_at: job.updatedAt,
      })
    }

    const jobRunner = new JobRunner({
      config,
      jobManager,
      reportTerminalJob,
      drivers: { opencode: fakeDriver("opencode", launched) },
      resolveRuntime: () => "opencode",
    })
    const opencode = new ControlledOpencodeClient(true)

    const reconciled = await reconcileJobsAfterRestart({
      jobManager,
      config,
      now: new Date().toISOString(),
    })
    expect(reconciled.relaunch.map((job) => job.id)).toEqual(["oc-relaunch-1"])

    await relaunchRunnerJobs(
      reconciled.relaunch,
      {
        config,
        bearerToken: "secret",
        jobManager,
        opencodeClient: opencode,
        taskGraphSyncer: new FakeTaskGraphSyncer(),
        callbackReporter: { report: async () => undefined } as never,
        reportTerminalJob,
        jobRunner,
      },
      { opencodeReadyTimeoutMs: 200, healthPollMs: 10 },
    )

    await eventually(() => reported.length === 1)
    expect(opencode.healthCalls).toBe(1)
    expect(launched).toEqual(["opencode:oc-relaunch-1"])
    const completed = await jobManager.getJob("oc-relaunch-1")
    expect(completed.status).toBe("completed")
    expect(completed.runtime).toBe("opencode")
    expect(completed.runtimeSessionId).toBe("opencode-sess-oc-relaunch-1")
    expect(completed.opencodeSessionId).toBe("opencode-sess-oc-relaunch-1")
    expect(reported[0]?.status).toBe("completed")
  })

  it("batch-checks OpenCode health and marks pending OpenCode jobs not relaunched without launchStartedAt when unhealthy", async () => {
    const config = runnerConfig()
    const store = new InMemoryJobStore()
    const t1 = new Date(Date.now() - 3_000).toISOString()
    const t2 = new Date(Date.now() - 2_000).toISOString()
    const t3 = new Date(Date.now() - 1_000).toISOString()
    await store.save(storedJob("oc-down-1", "accepted", { createdAt: t1, updatedAt: t1 }))
    await store.save(storedJob("oc-down-2", "accepted", { createdAt: t2, updatedAt: t2 }))
    await store.save(
      storedJob(
        "claude-ok",
        "accepted",
        { createdAt: t3, updatedAt: t3 },
        { projectDir: "/srv/apps/claude" },
      ),
    )

    const jobManager = new JobManager(store, { events: new InMemoryJobEventLog() })
    const launched: string[] = []
    const reportedIds: string[] = []
    const reportTerminalJob = async (job: JobRecord): Promise<void> => {
      reportedIds.push(job.id)
    }

    const jobRunner = new JobRunner({
      config,
      jobManager,
      reportTerminalJob,
      drivers: {
        claude: fakeDriver("claude", launched),
        opencode: fakeDriver("opencode", launched),
      },
      resolveRuntime: (job) => (job.trigger.project_dir === "/srv/apps/claude" ? "claude" : "opencode"),
    })
    const opencode = new ControlledOpencodeClient(false)

    const reconciled = await reconcileJobsAfterRestart({
      jobManager,
      config,
      now: new Date().toISOString(),
    })
    expect(reconciled.relaunch.map((job) => job.id)).toEqual(["oc-down-1", "oc-down-2", "claude-ok"])

    await relaunchRunnerJobs(
      reconciled.relaunch,
      {
        config,
        bearerToken: "secret",
        jobManager,
        opencodeClient: opencode,
        taskGraphSyncer: new FakeTaskGraphSyncer(),
        callbackReporter: { report: async () => undefined } as never,
        reportTerminalJob,
        jobRunner,
      },
      { opencodeReadyTimeoutMs: 60, healthPollMs: 15 },
    )

    await eventually(() => reportedIds.length === 3)
    expect(opencode.healthCalls).toBeGreaterThanOrEqual(2)
    expect(launched).toEqual(["claude:claude-ok"])

    for (const id of ["oc-down-1", "oc-down-2"]) {
      const failed = await jobManager.getJob(id)
      expect(failed.status).toBe("failed")
      expect(failed.error).toContain(NOT_RELAUNCHED_AFTER_RESTART)
      expect(failed.error).toContain("OpenCode unavailable")
      expect(failed.launchStartedAt).toBeUndefined()
    }
    expect(reportedIds.filter((id) => id === "oc-down-1")).toHaveLength(1)
    expect(reportedIds.filter((id) => id === "oc-down-2")).toHaveLength(1)
    expect(reportedIds.filter((id) => id === "claude-ok")).toHaveLength(1)
    expect((await jobManager.getJob("claude-ok")).status).toBe("completed")
  })

  it("cancels runner-backed OpenCode jobs falling back to runtimeSessionId and terminates orphaned script processes", async () => {
    const config = runnerConfig()
    const store = new InMemoryJobStore()
    await store.save(
      storedJob("oc-cancel-rt", "running", {
        runtime: "opencode",
        runtimeSessionId: "ses_cancel_fallback",
        launchStartedAt: T0,
      }),
    )
    const jobManager = new JobManager(store)
    const opencode = new ControlledOpencodeClient(true)
    const reported: string[] = []

    const directOutcome = await cancelJob("oc-cancel-rt", {
      jobManager,
      abortOpencodeSession: (sessionId) => opencode.abortSession(sessionId),
      reportTerminalJob: async (job) => {
        reported.push(job.id)
      },
    })
    expect(directOutcome.kind).toBe("cancelled")
    if (directOutcome.kind === "cancelled") {
      expect(directOutcome.job.error).toBe(CANCELLED_BY_REQUESTER)
    }
    expect(opencode.aborted).toEqual(["ses_cancel_fallback"])
    expect(reported).toEqual(["oc-cancel-rt"])

    // Same fallback through the HTTP cancel route.
    await store.save(
      storedJob("oc-cancel-http", "running", {
        runtime: "opencode",
        runtimeSessionId: "ses_http_fallback",
        launchStartedAt: T0,
      }),
    )
    const operatorToken = "operator-cancel-secret"
    const built = await buildTestApp({ config, jobManager, opencodeClient: opencode, operatorToken })
    const res = await built.app.inject({
      method: "POST",
      url: "/jobs/oc-cancel-http/cancel",
      headers: { authorization: `Bearer ${operatorToken}` },
    })
    expect(res.statusCode).toBe(200)
    expect(opencode.aborted).toContain("ses_http_fallback")
    await built.app.close()

    // Orphan script process cleanup for a runner-backed OpenCode job.
    const stateDir = await makeTempDir("aibridge-oc-orphan-")
    const registry = new FileRuntimeProcessRegistry(join(stateDir, "runtime-processes"), {
      startTimeOf: () => "linux:boot-test:12345",
      ownerPid: 111,
    })
    const clear = registry.track({
      jobId: "oc-orphan-script",
      role: "script",
      pid: 42_420,
      processGroup: true,
    })
    expect(registry.list()).toHaveLength(1)

    let alive = true
    const signals: Array<{ target: number; signal: NodeJS.Signals | 0 }> = []
    const outcomes = await terminateOrphanedRuntimeProcesses({
      registry,
      platform: "linux",
      selfPid: 99_999,
      selfPgid: 99_999,
      isAlive: () => alive,
      startTimeOf: async () => "linux:boot-test:12345",
      processGroupOf: async () => 42_420,
      kill: (target, signal) => {
        signals.push({ target, signal })
        if (signal === 0 && !alive) {
          const err = new Error("ESRCH") as NodeJS.ErrnoException
          err.code = "ESRCH"
          throw err
        }
        if (signal === "SIGTERM") alive = false
      },
      graceMs: 20,
      killWaitMs: 20,
      pollMs: 5,
      sleep: async () => undefined,
      log: () => undefined,
    })

    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]?.action).toBe("terminated")
    expect(signals).toContainEqual({ target: -42_420, signal: "SIGTERM" })
    expect(registry.list()).toEqual([])
    clear()
  })
})
