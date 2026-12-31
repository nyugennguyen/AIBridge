import { describe, expect, it } from "vitest"
import type { BridgeConfig } from "../../src/config/types.js"
import { finishEndedJob } from "../../src/jobs/dependents.js"
import { InMemoryJobEventLog } from "../../src/jobs/events.js"
import { JobManager } from "../../src/jobs/manager.js"
import type { JobRecord } from "../../src/jobs/types.js"
import {
  AsyncEventQueue,
  type DriverRunHandle,
  type DriverStepOutcome,
  type RuntimeDriver,
  type WorkerRuntimeKind,
} from "../../src/runtime/driver.js"
import { JobRunner } from "../../src/runtime/job-runner.js"
import { launchUnblockedJob, type RunnerDispatchDependencies } from "../../src/server/routes/claude-dispatch.js"
import { buildTestApp, FakeOpencodeClient, FakeTaskGraphSyncer, InMemoryJobStore, testConfig, validTrigger } from "./fixtures.js"

function multiRuntimeConfig(): BridgeConfig {
  return {
    ...testConfig(),
    runtime: { kind: "claude" },
    limits: { max_concurrent_jobs: 8 },
    projects: [
      { id: "proj-claude", path: "/srv/apps/claude", capabilities: ["shared", "gated"], runtime: { kind: "claude" } },
      { id: "proj-codex", path: "/srv/apps/codex", capabilities: ["shared", "gated"], runtime: { kind: "codex" } },
      { id: "proj-opencode", path: "/srv/apps/opencode", capabilities: ["shared", "gated"], runtime: { kind: "opencode" } },
    ],
    capability_profiles: {
      shared: {
        requires_approval: false,
        claude: { allow: ["Read"] },
        codex: { sandbox: "read-only" },
        opencode: { allow_tools: ["read"] },
      },
      gated: {
        requires_approval: true,
        claude: { allow: ["Read"] },
        codex: { sandbox: "workspace-write" },
        opencode: { allow_tools: ["read"] },
      },
    },
    security: {
      auth_mode: "bearer-token",
      allowed_sources: [
        { source_agent_id: "dev-main", capabilities: ["shared", "gated"], requires_plan_approval: [] },
      ],
    },
    planning: { plan_annotator_enabled: false, require_approval_for: [] },
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve: (value: T) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function makeDriver(
  kind: WorkerRuntimeKind,
  launched: string[],
  controlled: Map<string, Deferred<DriverStepOutcome>> = new Map(),
  onLaunch?: (jobId: string) => void,
): RuntimeDriver {
  return {
    kind,
    async launch(input): Promise<DriverRunHandle> {
      launched.push(`${kind}:${input.job.id}`)
      onLaunch?.(input.job.id)
      const deferred = controlled.get(input.job.id)
      const q = new AsyncEventQueue<{ type: "result"; data: { summary: string } }>()
      if (deferred === undefined) {
        q.push({ type: "result", data: { summary: `${kind} ok` } })
        q.close()
        return {
          runtimeSessionId: `${kind}-sess-${input.job.id}`,
          events: () => q,
          interrupt: async () => undefined,
          terminate: async () => undefined,
          result: async () => ({ state: "completed", summary: `${kind} ok`, findings: [] }),
        }
      }
      return {
        runtimeSessionId: `${kind}-sess-${input.job.id}`,
        events: () => q,
        interrupt: async () => undefined,
        terminate: async () => undefined,
        result: async () => {
          const outcome = await deferred.promise
          q.push({ type: "result", data: { summary: outcome.summary } })
          q.close()
          return outcome
        },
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

async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms))),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function remoteReport(jobId: string, status: "completed" | "failed" = "completed") {
  return {
    job_id: jobId,
    source_agent_id: "dev-main",
    target_agent_id: "test-vps",
    status,
    summary: `remote ${jobId} ${status}`,
    findings: [],
    artifacts: [],
    started_at: "2026-12-27T11:00:00.000Z",
    completed_at: "2026-12-27T11:01:00.000Z",
  }
}

function createHarness() {
  const config = multiRuntimeConfig()
  const events = new InMemoryJobEventLog()
  const jobManager = new JobManager(new InMemoryJobStore(), { events })
  const taskGraphSyncer = new FakeTaskGraphSyncer()
  const opencodeClient = new FakeOpencodeClient()
  const launched: string[] = []
  const controlled = new Map<string, Deferred<DriverStepOutcome>>()
  const reported: JobRecord[] = []
  let reportTerminalJob = async (job: JobRecord): Promise<void> => {
    reported.push(job)
  }

  let dispatchDeps!: RunnerDispatchDependencies
  const jobRunner = new JobRunner({
    config,
    jobManager,
    reportTerminalJob: (job) => reportTerminalJob(job),
    onJobEnded: async (terminal) => {
      await finishEndedJob(terminal, {
        jobManager,
        reportTerminalJob: (job) => reportTerminalJob(job),
        syncFailedTask: async (job) => {
          await taskGraphSyncer.syncJobToTask(job.trigger.task_id ?? `#${job.id}`, "failed")
        },
        launch: async (unblocked) => {
          await launchUnblockedJob(unblocked, dispatchDeps)
        },
      })
    },
    taskGraphSyncer: taskGraphSyncer as never,
    events,
    drivers: {
      claude: makeDriver("claude", launched, controlled),
      codex: makeDriver("codex", launched, controlled),
      opencode: makeDriver("opencode", launched, controlled),
    },
    resolveRuntime: (job) => config.projects.find((p) => p.path === job.trigger.project_dir)?.runtime?.kind ?? "claude",
  })

  dispatchDeps = {
    config,
    bearerToken: "secret",
    jobManager,
    opencodeClient,
    taskGraphSyncer,
    callbackReporter: { report: async () => undefined } as never,
    reportTerminalJob: (job) => reportTerminalJob(job),
    jobRunner,
  }

  return {
    config,
    jobManager,
    taskGraphSyncer,
    opencodeClient,
    jobRunner,
    launched,
    controlled,
    reported,
  }
}

describe("multi-runtime dependents", () => {
  it("POST /report unblocks remote-dependent jobs for claude, codex, and opencode without blocking the report response", async () => {
    const h = createHarness()
    const slowClaude = createDeferred<DriverStepOutcome>()
    h.controlled.set("rem-claude", slowClaude)

    const built = await buildTestApp({
      config: h.config,
      jobManager: h.jobManager,
      jobRunner: h.jobRunner,
      taskGraphSyncer: h.taskGraphSyncer,
      opencodeClient: h.opencodeClient,
      reportTerminalJob: (job) => {
        h.reported.push(job)
        return Promise.resolve()
      },
    })

    const remoteDep = [{ agent_id: "dev-main", job_id: "remote_up" }]
    for (const [jobId, projectDir] of [
      ["rem-claude", "/srv/apps/claude"],
      ["rem-codex", "/srv/apps/codex"],
      ["rem-opencode", "/srv/apps/opencode"],
    ] as const) {
      const res = await built.app.inject({
        method: "POST",
        url: "/trigger",
        headers: { authorization: "Bearer secret" },
        payload: validTrigger({ job_id: jobId, capability: "shared", project_dir: projectDir, depends_on: remoteDep }),
      })
      expect(res.statusCode).toBe(202)
      expect(res.json().status).toBe("blocked")
    }

    // POST /report returns 202 immediately without waiting on slowClaude's run.
    const res = await within(
      built.app.inject({
        method: "POST",
        url: "/report",
        headers: { authorization: "Bearer secret" },
        payload: remoteReport("remote_up", "completed"),
      }),
      1_000,
    )
    expect(res.statusCode).toBe(202)
    expect(res.json()).toEqual({ accepted: true })

    await eventually(() => h.launched.length === 3)
    expect(h.launched.sort()).toEqual(["claude:rem-claude", "codex:rem-codex", "opencode:rem-opencode"])

    slowClaude.resolve({ state: "completed", summary: "claude finished", findings: [] })
    await eventually(async () => {
      const statuses = await Promise.all(["rem-claude", "rem-codex", "rem-opencode"].map((id) => h.jobManager.getJob(id)))
      return statuses.every((j) => j.status === "completed")
    })
    expect((await h.jobManager.getJob("rem-claude")).runtime).toBe("claude")
    expect((await h.jobManager.getJob("rem-codex")).runtime).toBe("codex")
    expect((await h.jobManager.getJob("rem-opencode")).runtime).toBe("opencode")
    await built.app.close()
  })

  it("unblocks local depends_on across claude, codex, and opencode via onJobEnded -> finishEndedJob", async () => {
    const h = createHarness()
    const pairs = [
      { up: "up-claude", upDir: "/srv/apps/claude", down: "down-codex", downDir: "/srv/apps/codex", downRuntime: "codex" },
      { up: "up-codex", upDir: "/srv/apps/codex", down: "down-opencode", downDir: "/srv/apps/opencode", downRuntime: "opencode" },
      { up: "up-opencode", upDir: "/srv/apps/opencode", down: "down-claude", downDir: "/srv/apps/claude", downRuntime: "claude" },
    ] as const

    const gates = new Map<string, Deferred<DriverStepOutcome>>()
    for (const pair of pairs) {
      const d = createDeferred<DriverStepOutcome>()
      gates.set(pair.up, d)
      h.controlled.set(pair.up, d)
    }

    const built = await buildTestApp({
      config: h.config,
      jobManager: h.jobManager,
      jobRunner: h.jobRunner,
      taskGraphSyncer: h.taskGraphSyncer,
      opencodeClient: h.opencodeClient,
    })

    for (const pair of pairs) {
      const upRes = await built.app.inject({
        method: "POST",
        url: "/trigger",
        headers: { authorization: "Bearer secret" },
        payload: validTrigger({ job_id: pair.up, capability: "shared", project_dir: pair.upDir }),
      })
      expect(upRes.statusCode).toBe(202)

      const downRes = await built.app.inject({
        method: "POST",
        url: "/trigger",
        headers: { authorization: "Bearer secret" },
        payload: validTrigger({
          job_id: pair.down,
          capability: "shared",
          project_dir: pair.downDir,
          depends_on: [pair.up],
        }),
      })
      expect(downRes.statusCode).toBe(202)
      expect(downRes.json().status).toBe("blocked")
    }

    expect(h.launched.filter((entry) => entry.includes(":down-"))).toEqual([])

    for (const pair of pairs) {
      gates.get(pair.up)!.resolve({ state: "completed", summary: `${pair.up} ok`, findings: [] })
    }

    await eventually(async () => {
      const downs = await Promise.all(pairs.map((p) => h.jobManager.getJob(p.down)))
      return downs.every((j) => j.status === "completed")
    })

    for (const pair of pairs) {
      expect(h.launched).toContain(`${pair.downRuntime}:${pair.down}`)
      expect((await h.jobManager.getJob(pair.down)).runtime).toBe(pair.downRuntime)
    }
    await built.app.close()
  })

  it("fails a blocked local dependent when its upstream job fails without launching its driver", async () => {
    const h = createHarness()
    const upGate = createDeferred<DriverStepOutcome>()
    h.controlled.set("up-fail", upGate)

    const built = await buildTestApp({
      config: h.config,
      jobManager: h.jobManager,
      jobRunner: h.jobRunner,
      taskGraphSyncer: h.taskGraphSyncer,
      opencodeClient: h.opencodeClient,
    })

    const upRes = await built.app.inject({
      method: "POST",
      url: "/trigger",
      headers: { authorization: "Bearer secret" },
      payload: validTrigger({ job_id: "up-fail", capability: "shared", project_dir: "/srv/apps/claude" }),
    })
    expect(upRes.statusCode).toBe(202)

    const downRes = await built.app.inject({
      method: "POST",
      url: "/trigger",
      headers: { authorization: "Bearer secret" },
      payload: validTrigger({
        job_id: "down-after-fail",
        capability: "shared",
        project_dir: "/srv/apps/opencode",
        depends_on: ["up-fail"],
      }),
    })
    expect(downRes.statusCode).toBe(202)
    expect(downRes.json().status).toBe("blocked")

    upGate.resolve({ state: "failed", summary: "upstream boom", findings: [], error: "upstream boom" })

    await eventually(() => h.reported.some((job) => job.id === "down-after-fail"))
    const failedDown = await h.jobManager.getJob("down-after-fail")
    expect(failedDown.status).toBe("failed")
    expect(failedDown.error).toContain("up-fail")
    expect(h.launched).toEqual(["claude:up-fail"])
    await built.app.close()
  })

  it("rejects missing local dependency with 400 and depends_on + requires_approval with 501 before creating a job", async () => {
    const h = createHarness()
    const built = await buildTestApp({
      config: h.config,
      jobManager: h.jobManager,
      jobRunner: h.jobRunner,
      taskGraphSyncer: h.taskGraphSyncer,
      opencodeClient: h.opencodeClient,
    })

    const missingRes = await built.app.inject({
      method: "POST",
      url: "/trigger",
      headers: { authorization: "Bearer secret" },
      payload: validTrigger({
        job_id: "missing-dep-job",
        capability: "shared",
        project_dir: "/srv/apps/codex",
        depends_on: ["does-not-exist"],
      }),
    })
    expect(missingRes.statusCode).toBe(400)
    expect(missingRes.json().error).toContain("does-not-exist")
    await expect(h.jobManager.getJob("missing-dep-job")).rejects.toThrow()

    const gatedRes = await built.app.inject({
      method: "POST",
      url: "/trigger",
      headers: { authorization: "Bearer secret" },
      payload: validTrigger({
        job_id: "gated-dep-job",
        capability: "gated",
        project_dir: "/srv/apps/opencode",
        depends_on: [{ agent_id: "dev-main", job_id: "remote_x" }],
      }),
    })
    expect(gatedRes.statusCode).toBe(501)
    expect(gatedRes.json().code).toBe("not_implemented")
    await expect(h.jobManager.getJob("gated-dep-job")).rejects.toThrow()
    await built.app.close()
  })
})
