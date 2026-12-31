import { describe, expect, it } from "vitest"
import type { BridgeConfig, CapabilityProfile, ScriptResult } from "../../../src/config/types.js"
import { InMemoryJobEventLog, type JobEventInput } from "../../../src/jobs/events.js"
import { JobManager } from "../../../src/jobs/manager.js"
import type { JobRecord } from "../../../src/jobs/types.js"
import {
  AsyncEventQueue,
  type DriverLaunchInput,
  type DriverRunHandle,
  type DriverStepOutcome,
  type RuntimeDriver,
} from "../../../src/runtime/driver.js"
import {
  JobLaunchError,
  JobRunner,
  RunnerAtCapacityError,
  STOPPED_BY_OPERATOR,
  worktreePathId,
} from "../../../src/runtime/job-runner.js"
import type { RunningScript } from "../../../src/runtime/script-runner.js"
import { InMemoryJobStore, testConfig, validTrigger } from "../../integration/fixtures.js"

function baseConfig(
  profiles: Record<string, Partial<CapabilityProfile>>,
  overrides: Partial<BridgeConfig> = {},
): BridgeConfig {
  const { opencode: _opencode, ...rest } = testConfig()
  return {
    ...rest,
    runtime: { kind: "claude" },
    capability_profiles: Object.fromEntries(
      Object.entries(profiles).map(([name, profile]) => [name, { requires_approval: false, ...profile }]),
    ),
    planning: { plan_annotator_enabled: false, require_approval_for: [] },
    ...overrides,
  }
}

function makeScriptRunner(calls: string[]) {
  return {
    start(input: { phase: ScriptResult["phase"]; script: string }): RunningScript {
      calls.push(`${input.phase}:${input.script}`)
      return {
        kill: () => undefined,
        result: Promise.resolve({
          phase: input.phase,
          script: input.script,
          exit_code: 0,
          timed_out: false,
          duration_ms: 5,
          stdout_tail: `ok:${input.script}`,
          stderr_tail: "",
        }),
      }
    },
  }
}

describe("AsyncEventQueue", () => {
  it("drains buffered items in FIFO order even after close() and ignores pushes after close()", async () => {
    const queue = new AsyncEventQueue<number>()
    queue.push(1)
    queue.push(2)
    queue.close()
    queue.push(3)

    const out: number[] = []
    for await (const item of queue) out.push(item)
    expect(out).toEqual([1, 2])
  })

  it("delivers items pushed asynchronously to awaiting consumers", async () => {
    const queue = new AsyncEventQueue<string>()
    const consumer = (async () => {
      const out: string[] = []
      for await (const item of queue) out.push(item)
      return out
    })()

    queue.push("a")
    await Promise.resolve()
    queue.push("b")
    queue.close()
    expect(await consumer).toEqual(["a", "b"])
  })
})

describe("JobRunner", () => {
  it("runs pre -> driver -> post in a worktree, streams driver events before terminal status, and cleans up", async () => {
    const scriptCalls: string[] = []
    const worktreeEvents: string[] = []
    const registered = new Map<string, string>()
    const reports: JobRecord[] = []
    const events = new InMemoryJobEventLog()
    const store = new InMemoryJobStore()
    const jobs = new JobManager(store, { events })
    const sha = "a".repeat(40)

    const fakeDriver: RuntimeDriver = {
      kind: "codex",
      registerWorktree(pathId, worktreePath) {
        registered.set(pathId, worktreePath)
        worktreeEvents.push(`reg:${pathId}:${worktreePath}`)
      },
      unregisterWorktree(pathId) {
        registered.delete(pathId)
        worktreeEvents.push(`unreg:${pathId}`)
      },
      async launch(input: DriverLaunchInput): Promise<DriverRunHandle> {
        expect(input.inWorktree).toBe(true)
        expect(input.cwd).toBe(`/wt/${input.job.id}`)
        const q = new AsyncEventQueue<JobEventInput>()
        let resolveResult!: (outcome: DriverStepOutcome) => void
        const resultPromise = new Promise<DriverStepOutcome>((r) => (resolveResult = r))
        setTimeout(() => {
          q.push({ type: "tool", data: { detail: "Tool call: shell" } })
          q.push({ type: "result", data: { summary: "codex ok" } })
          q.close()
          resolveResult({
            state: "completed",
            summary: "codex ok",
            findings: [{ severity: "low", title: "info", details: "all good" }],
            usage: { providerSessionId: "thread-1", numTurns: 2, permissionDenials: 0 },
          })
        }, 5)
        return {
          runtimeSessionId: "thread-1",
          events: () => q,
          interrupt: async () => undefined,
          terminate: async () => undefined,
          result: () => resultPromise,
        }
      },
    }

    const runner = new JobRunner({
      config: baseConfig({ full: { pre: ["pre.sh"], post: ["post.sh"] } }),
      jobManager: jobs,
      reportTerminalJob: async (job) => void reports.push(job),
      driver: fakeDriver,
      events,
      scripts: makeScriptRunner(scriptCalls),
      workspaces: {
        createWorktree: async (repo, jobId, refSha) => {
          worktreeEvents.push(`create:${repo}:${jobId}:${refSha}`)
          return `/wt/${jobId}`
        },
        removeWorktree: async (repo, jobId) => {
          worktreeEvents.push(`remove:${repo}:${jobId}`)
        },
      },
    })

    const created = await jobs.createJob(validTrigger({ job_id: "job_full", capability: "full" }) as JobRecord["trigger"])
    const withCheckout = { ...created, checkout: { repo: "app", ref: "main", sha } }
    await store.save(withCheckout)
    const launch = await runner.start(withCheckout)
    const terminal = await runner.monitor(launch)

    expect(terminal?.status).toBe("completed")
    expect(terminal?.runtime).toBe("codex")
    expect(terminal?.runtimeSessionId).toBe("thread-1")
    expect(terminal?.runtimeResult?.summary).toBe("codex ok")
    expect(terminal?.runtimeResult?.usage?.providerSessionId).toBe("thread-1")
    expect(terminal?.runtimeResult?.scriptResults?.map((s) => s.phase)).toEqual(["pre", "post"])
    expect(scriptCalls).toEqual(["pre:pre.sh", "post:post.sh"])
    expect(reports.map((r) => r.id)).toEqual(["job_full"])
    expect(registered.size).toBe(0)
    expect(worktreeEvents).toEqual([
      `create:app:job_full:${sha}`,
      `reg:${worktreePathId("job_full")}:/wt/job_full`,
      `unreg:${worktreePathId("job_full")}`,
      "remove:app:job_full",
    ])

    const log = (await events.read("job_full", 0, 100)).events
    const idxTool = log.findIndex((e) => e.type === "tool" && e.data.detail === "Tool call: shell")
    const idxCompleted = log.findIndex((e) => e.type === "status" && e.data.status === "completed")
    expect(idxTool).toBeGreaterThanOrEqual(0)
    expect(idxCompleted).toBeGreaterThan(idxTool)
  })

  it("enforces limits.max_concurrent_jobs and stops active runs via stop() / stopAll()", async () => {
    const terminated: string[] = []
    const reports: JobRecord[] = []
    const jobs = new JobManager(new InMemoryJobStore())

    const fakeDriver: RuntimeDriver = {
      kind: "codex",
      async launch(input): Promise<DriverRunHandle> {
        const q = new AsyncEventQueue<JobEventInput>()
        let resolveResult!: (outcome: DriverStepOutcome) => void
        const resultPromise = new Promise<DriverStepOutcome>((r) => (resolveResult = r))
        const stop = async () => {
          terminated.push(input.job.id)
          q.close()
          resolveResult({ state: "failed", summary: "terminated by driver", findings: [] })
        }
        return {
          runtimeSessionId: `sess-${input.job.id}`,
          events: () => q,
          interrupt: stop,
          terminate: stop,
          result: () => resultPromise,
        }
      },
    }

    const runner = new JobRunner({
      config: baseConfig({ work: {} }, { limits: { max_concurrent_jobs: 1 } }),
      jobManager: jobs,
      reportTerminalJob: async (job) => void reports.push(job),
      driver: fakeDriver,
    })

    const j1 = await jobs.createJob(validTrigger({ job_id: "j1", capability: "work" }) as JobRecord["trigger"])
    const j2 = await jobs.createJob(validTrigger({ job_id: "j2", capability: "work" }) as JobRecord["trigger"])
    const l1 = await runner.start(j1)
    const m1 = runner.monitor(l1)

    await expect(runner.start(j2)).rejects.toBeInstanceOf(RunnerAtCapacityError)

    expect(await runner.stop("j1", "cancelled by requester")).toBe("stopping")
    const t1 = await m1
    expect(t1?.status).toBe("failed")
    expect(t1?.error).toBe("cancelled by requester")
    expect(t1?.runtimeResult?.summary).toMatch(/^Cancelled by requester\./)
    expect(terminated).toEqual(["j1"])

    const l2 = await runner.start(j2)
    const m2 = runner.monitor(l2)
    expect(await runner.stopAll(STOPPED_BY_OPERATOR)).toEqual(["j2"])
    const t2 = await m2
    expect(t2?.error).toBe(STOPPED_BY_OPERATOR)
    expect(reports.map((r) => r.id)).toEqual(["j1", "j2"])
  })

  it("cleans up worktree, frees slot, reports once, and throws JobLaunchError when driver.launch() fails", async () => {
    const removed: string[] = []
    const reports: JobRecord[] = []
    const jobs = new JobManager(new InMemoryJobStore())

    const failingDriver: RuntimeDriver = {
      kind: "codex",
      launchFailureFallbackMessage: "Codex launch failed",
      async launch(): Promise<DriverRunHandle> {
        throw new Error("boom on spawn")
      },
    }

    const runner = new JobRunner({
      config: baseConfig({ work: {} }),
      jobManager: jobs,
      reportTerminalJob: async (job) => void reports.push(job),
      driver: failingDriver,
      workspaces: {
        createWorktree: async (_repo, jobId) => `/wt/${jobId}`,
        removeWorktree: async (_repo, jobId) => void removed.push(jobId),
      },
    })

    const created = await jobs.createJob(validTrigger({ job_id: "fail_1", capability: "work" }) as JobRecord["trigger"])
    const withCheckout = { ...created, checkout: { repo: "app", ref: "main", sha: "b".repeat(40) } }

    let caught: unknown
    try {
      await runner.start(withCheckout)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(JobLaunchError)
    expect((caught as JobLaunchError).message).toBe("boom on spawn")
    expect(removed).toEqual(["fail_1"])
    expect(runner.activeJobIds()).toEqual([])
    expect(reports.map((r) => [r.id, r.status, r.error])).toEqual([["fail_1", "failed", "boom on spawn"]])
  })

  it("runs deterministic script-only capabilities without calling driver.launch()", async () => {
    let launchCalls = 0
    const scriptCalls: string[] = []
    const jobs = new JobManager(new InMemoryJobStore())

    const driver: RuntimeDriver = {
      kind: "codex",
      async launch(): Promise<DriverRunHandle> {
        launchCalls += 1
        throw new Error("should not launch")
      },
    }

    const runner = new JobRunner({
      config: baseConfig({ check: { script: "scripts/check.sh" } }),
      jobManager: jobs,
      reportTerminalJob: async () => undefined,
      driver,
      scripts: makeScriptRunner(scriptCalls),
    })

    const created = await jobs.createJob(validTrigger({ job_id: "script_1", capability: "check" }) as JobRecord["trigger"])
    const launch = await runner.start(created)
    const terminal = await runner.monitor(launch)

    expect(launchCalls).toBe(0)
    expect(scriptCalls).toEqual(["main:scripts/check.sh"])
    expect(terminal?.status).toBe("completed")
    expect(terminal?.runtimeResult?.summary).toContain("scripts/check.sh exited 0")
  })

  it("terminates launched driver before releasing worktree when attachRuntimeSession or markRunning throws", async () => {
    const order: string[] = []
    const store = new InMemoryJobStore()
    const jobs = new JobManager(store)
    const originalAttach = jobs.attachRuntimeSession.bind(jobs)
    jobs.attachRuntimeSession = async () => {
      order.push("attach_throw")
      throw new Error("store write failed")
    }

    const driver: RuntimeDriver = {
      kind: "codex",
      async launch(): Promise<DriverRunHandle> {
        order.push("launch")
        const q = new AsyncEventQueue<JobEventInput>()
        return {
          runtimeSessionId: "sess-fail-attach",
          events: () => q,
          interrupt: async () => undefined,
          terminate: async () => {
            order.push("terminate")
          },
          result: () => Promise.resolve({ state: "completed", summary: "ok", findings: [] }),
        }
      },
    }

    const runner = new JobRunner({
      config: baseConfig({ work: {} }),
      jobManager: jobs,
      reportTerminalJob: async () => undefined,
      driver,
      workspaces: {
        createWorktree: async (_repo, jobId) => `/wt/${jobId}`,
        removeWorktree: async () => {
          order.push("remove_worktree")
        },
      },
    })

    const created = await jobs.createJob(validTrigger({ job_id: "attach_fail", capability: "work" }) as JobRecord["trigger"])
    const withCheckout = { ...created, checkout: { repo: "app", ref: "main", sha: "c".repeat(40) } }
    await store.save(withCheckout)

    await expect(runner.start(withCheckout)).rejects.toBeInstanceOf(JobLaunchError)
    expect(order).toEqual(["launch", "attach_throw", "terminate", "remove_worktree"])
    expect(runner.activeJobIds()).toEqual([])

    // Also verify markRunning throw after successful attach terminates driver before worktree removal.
    order.length = 0
    jobs.attachRuntimeSession = originalAttach
    jobs.markRunning = async () => {
      order.push("mark_running_throw")
      throw new Error("mark running failed")
    }
    const created2 = await jobs.createJob(validTrigger({ job_id: "run_fail", capability: "work" }) as JobRecord["trigger"])
    const withCheckout2 = { ...created2, checkout: { repo: "app", ref: "main", sha: "d".repeat(40) } }
    await store.save(withCheckout2)

    await expect(runner.start(withCheckout2)).rejects.toBeInstanceOf(JobLaunchError)
    expect(order).toEqual(["launch", "mark_running_throw", "terminate", "remove_worktree"])
    expect(runner.activeJobIds()).toEqual([])
  })

  it("returns timed_out without launching driver when pre script exhausts the deadline", async () => {
    let now = 1_000
    let launchCalls = 0
    const jobs = new JobManager(new InMemoryJobStore())

    const driver: RuntimeDriver = {
      kind: "codex",
      async launch(): Promise<DriverRunHandle> {
        launchCalls += 1
        throw new Error("should not launch")
      },
    }

    const runner = new JobRunner({
      config: baseConfig({ withPre: { pre: ["slow.sh"], timeout_s: 5 } }),
      jobManager: jobs,
      reportTerminalJob: async () => undefined,
      driver,
      clock: () => now,
      scripts: {
        start(input: { phase: ScriptResult["phase"]; script: string }): RunningScript {
          now += 6_000
          return {
            kill: () => undefined,
            result: Promise.resolve({
              phase: input.phase,
              script: input.script,
              exit_code: 0,
              timed_out: false,
              duration_ms: 6_000,
              stdout_tail: "done late",
              stderr_tail: "",
            }),
          }
        },
      },
    })

    const job = await jobs.createJob(validTrigger({ job_id: "pre_timeout", capability: "withPre" }) as JobRecord["trigger"])
    const launch = await runner.start(job)
    const terminal = await runner.monitor(launch)

    expect(launchCalls).toBe(0)
    expect(terminal?.status).toBe("timed_out")
    expect(terminal?.runtimeResult?.summary).toBe("Job timed out before runtime launch")
  })
})
