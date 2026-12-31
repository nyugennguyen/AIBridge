/**
 * Runtime-independent job runner (ADR 0020).
 *
 * Owns workspace isolation (git worktrees at `repo@sha`), `pre` / deterministic
 * `script` / `post` pipeline steps, concurrency slots
 * (`limits.max_concurrent_jobs`), timeouts, cancel, kill switch (`stopAll`),
 * process tracking for script steps, secret redaction, `JobEventLog` emission,
 * task-graph sync, and terminal report delivery.
 *
 * Concrete runtimes plug in behind `RuntimeDriver` (`src/runtime/driver.ts`).
 */
import { createHash } from "node:crypto"
import { resolve } from "node:path"
import type {
  BridgeConfig,
  CapabilityProfile,
  ProjectConfig,
  ReportFinding,
  ScriptResult,
  TriggerRequest,
} from "../config/types.js"
import { authorizeCapabilityForRuntime, type EffectiveRuntimeKind } from "../config/schemas.js"
import { approvalRequired } from "../planning/approval.js"
import { LaunchRefusedError, type JobManager } from "../jobs/manager.js"
import type { JobRecord, RuntimeJobResult } from "../jobs/types.js"
import { appendJobEvent, type JobEventLog } from "../jobs/events.js"
import type { TaskGraphSyncer } from "../tasks/types.js"
import type {
  DriverRunHandle,
  DriverStepOutcome,
  RuntimeDriver,
  WorkerRuntimeKind,
} from "./driver.js"
import type { RuntimeProcessTracker } from "./process-registry.js"
import type { RepoWorkspaceManager } from "./repo-workspace.js"
import { ScriptRunner, type RunningScript } from "./script-runner.js"

const OPAQUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
export const MAX_DISPATCH_TIMEOUT_SECONDS = 86_400
export const MAX_ERROR_LENGTH = 2_000
export const DEFAULT_MAX_CONCURRENT_JOBS = 2

/** The reason `stopAll` records on every job it stops. */
export const STOPPED_BY_OPERATOR = "stopped by operator"

/**
 * The reason recorded on every job still running when the bridge stops
 * (SIGTERM, SIGINT, Ctrl-C in `aibr start --foreground`). Its processes lead
 * their own process groups, so they no longer get the terminal's or the
 * service manager's signal: the bridge stops them itself.
 */
export const STOPPED_BY_BRIDGE_SHUTDOWN = "interrupted: bridge stopped"

/**
 * An id the kernel schemas accept. A value that already is one is kept, so ids
 * stay readable; anything else (a caller-chosen `job_id` with a slash, an
 * over-long project id) becomes a stable digest-derived id instead.
 */
export function toOpaqueId(raw: string, prefix: string): string {
  if (OPAQUE_ID_PATTERN.test(raw)) return raw
  return `${prefix}-${createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 40)}`
}

/** Concurrent jobs this node runs: `limits.max_concurrent_jobs`, default 2. */
export function maxConcurrentJobs(config: BridgeConfig): number {
  return config.limits?.max_concurrent_jobs ?? DEFAULT_MAX_CONCURRENT_JOBS
}

/** A configured profile by name: own properties only, so `toString` is not a profile. */
export function capabilityProfile(config: BridgeConfig, name: string): CapabilityProfile | undefined {
  const profiles = config.capability_profiles ?? {}
  return Object.hasOwn(profiles, name) ? profiles[name] : undefined
}

export function findAllowlistedProject(
  projects: readonly ProjectConfig[],
  projectDir: string,
): ProjectConfig | undefined {
  const requested = resolve(projectDir)
  return projects.find((candidate) => resolve(candidate.path) === requested)
}

/** The envelope `projectPathId` of a job that runs in its own worktree. */
export function worktreePathId(jobId: string): string {
  return toOpaqueId(`worktree-${jobId}`, "worktree")
}

/** Seconds a job may take: the profile's `timeout_s`, else the trigger's. */
export function jobTimeoutSeconds(config: BridgeConfig, trigger: TriggerRequest): number {
  const profile = capabilityProfile(config, trigger.capability)
  return Math.min(profile?.timeout_s ?? trigger.timeout_seconds, MAX_DISPATCH_TIMEOUT_SECONDS)
}

export type RuntimeCapabilityDecision =
  | {
      readonly ok: true
      readonly name: string
      readonly profile: CapabilityProfile
      /** The job must be held as `awaiting_approval` until an operator approves it on this node. */
      readonly approvalRequired: boolean
    }
  | { readonly ok: false; readonly statusCode: 403; readonly body: { readonly error: string; readonly code: string } }

/**
 * Authorizes a capability for an effective worker runtime (`claude`, `codex`,
 * `opencode`) — ADR 0020 fail-closed check.
 */
export function authorizeRuntimeCapability(
  config: BridgeConfig,
  trigger: TriggerRequest,
  runtimeKind: EffectiveRuntimeKind,
): RuntimeCapabilityDecision {
  const profile = capabilityProfile(config, trigger.capability)
  if (profile === undefined) {
    return { ok: false, statusCode: 403, body: { error: "Unknown capability profile", code: "unknown_capability_profile" } }
  }
  const auth = authorizeCapabilityForRuntime(config.capability_profiles, trigger.capability, runtimeKind)
  if (!auth.ok) {
    return { ok: false, statusCode: 403, body: { error: auth.error, code: auth.code } }
  }
  return {
    ok: true,
    name: trigger.capability,
    profile,
    approvalRequired: approvalRequired(config, trigger, { profileRequiresApproval: profile.requires_approval }),
  }
}

/** The slice of `RepoWorkspaceManager` the runner drives. */
export type RepoWorkspacePort = Pick<RepoWorkspaceManager, "createWorktree" | "removeWorktree">

/** The slice of `ScriptRunner` the runner drives. */
export type ScriptRunnerPort = Pick<ScriptRunner, "start">

/** A started job, returned by `start` and handed to `monitor`. */
export interface JobLaunch {
  readonly job: JobRecord
  /** Working directory of every step: the job's worktree, or the allowlisted project directory. */
  readonly cwd: string
  /** Whole-job budget in seconds (profile `timeout_s`, else the trigger's). */
  readonly timeoutSeconds: number
  /** Present when `start` launched the runtime driver as the job's first step (no `pre`, no `script`). */
  readonly driverRun?: DriverRunHandle
  /** Runtime session id, when `start` launched the driver. */
  readonly runtimeSessionId?: string
  /** Clock reading when `start` began; the job's deadline is measured from it. */
  readonly startedAtMs?: number
}

/**
 * Thrown by `start` when the launch failed after `launchStartedAt` was
 * written. The job is already `failed` (its stored error is this message) and
 * reported: callers must not fail or report it again.
 */
export class JobLaunchError extends Error {
  readonly code: string
  constructor(
    message: string,
    readonly job: JobRecord | undefined,
    code = "job_launch_failed",
  ) {
    super(message)
    this.code = code
  }
}

/** Thrown by `start` when `limits.max_concurrent_jobs` jobs are already running. */
export class RunnerAtCapacityError extends Error {
  readonly code = "node_at_capacity"
}

export interface JobRunnerOptions {
  readonly config: BridgeConfig
  readonly jobManager: JobManager
  /** Delivers the report of a terminal job (`createTerminalJobReporter`). */
  readonly reportTerminalJob: (job: JobRecord) => Promise<void>
  /**
   * Optional hook invoked after a job reaches a terminal state and task-graph
   * sync completes. When provided, it replaces the default `reportTerminalJob`
   * call so callers can settle/unblock local dependents before reporting.
   */
  readonly onJobEnded?: (terminal: JobRecord) => Promise<void>
  readonly taskGraphSyncer?: TaskGraphSyncer
  /** Single driver used for every job when `drivers` is not provided. */
  readonly driver?: RuntimeDriver
  /** Map of runtime drivers keyed by runtime kind. */
  readonly drivers?: Partial<Record<WorkerRuntimeKind, RuntimeDriver>>
  /** Selects the effective runtime kind for a job when using `drivers`. */
  readonly resolveRuntime?: (job: JobRecord) => WorkerRuntimeKind
  /** Per-job worktrees for triggers that name a `repo`. Absent: such jobs fail at start. */
  readonly workspaces?: RepoWorkspacePort
  /** Runs profile `script` / `pre` / `post` steps. Defaults to a `ScriptRunner` over `scriptEnv`. */
  readonly scripts?: ScriptRunnerPort
  /** Base environment passed to the default `ScriptRunner`. */
  readonly scriptEnv?: NodeJS.ProcessEnv
  /** Values redacted from script output tails (bearer/operator tokens). */
  readonly knownSecrets?: readonly string[]
  /** Milliseconds clock, for timeouts. */
  readonly clock?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  /**
   * Where the runner records what a job does while it runs (`message`,
   * `tool`, `result` events). Status events come from the `JobManager`.
   */
  readonly events?: JobEventLog
  /**
   * Where every spawned runtime process (`pre` / `script` / `post` and driver
   * processes) is recorded until it exits, so the next bridge can stop orphans.
   */
  readonly processTracker?: RuntimeProcessTracker
  /** Allows runtime-specific wrappers (e.g. `ClaudeJobRunner`) to throw a typed subclass. */
  readonly createLaunchError?: (message: string, job: JobRecord | undefined) => JobLaunchError
}

/** One job between `start` and the end of `monitor`. */
interface ActiveJob {
  readonly jobId: string
  stopReason?: string
  driverRun?: DriverRunHandle
  script?: RunningScript
  /** Settles when `monitor` has recorded and reported the job. */
  done?: Promise<unknown>
  /** Resolved when the job leaves `#active` (its terminal write is done, or `start` gave up). */
  readonly released: Promise<void>
  release: () => void
  /** Set by `start` when it created a worktree, so cleanup knows what to remove. */
  worktreeRepo?: string
}

function newActiveJob(jobId: string): ActiveJob {
  let release: () => void = () => undefined
  const released = new Promise<void>((resolve) => (release = resolve))
  return { jobId, released, release }
}

export class JobRunner {
  readonly #config: BridgeConfig
  readonly #jobManager: JobManager
  readonly #reportTerminalJob: (job: JobRecord) => Promise<void>
  readonly #onJobEnded?: (terminal: JobRecord) => Promise<void>
  readonly #taskGraphSyncer?: TaskGraphSyncer
  readonly #driver?: RuntimeDriver
  readonly #drivers: Partial<Record<WorkerRuntimeKind, RuntimeDriver>>
  readonly #resolveRuntime?: (job: JobRecord) => WorkerRuntimeKind
  readonly #workspaces?: RepoWorkspacePort
  readonly #scripts: ScriptRunnerPort
  readonly #knownSecrets?: readonly string[]
  readonly #clock: () => number
  readonly #sleep: (ms: number) => Promise<void>
  readonly #active = new Map<string, ActiveJob>()
  readonly #events?: JobEventLog
  readonly #processTracker?: RuntimeProcessTracker
  readonly #createLaunchError: (message: string, job: JobRecord | undefined) => JobLaunchError

  constructor(options: JobRunnerOptions) {
    this.#config = options.config
    this.#jobManager = options.jobManager
    this.#reportTerminalJob = options.reportTerminalJob
    this.#onJobEnded = options.onJobEnded
    this.#taskGraphSyncer = options.taskGraphSyncer
    this.#driver = options.driver
    this.#drivers = options.drivers ?? {}
    this.#resolveRuntime = options.resolveRuntime
    this.#workspaces = options.workspaces
    this.#knownSecrets = options.knownSecrets
    this.#clock = options.clock ?? Date.now
    this.#sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)))
    this.#events = options.events
    this.#processTracker = options.processTracker
    this.#createLaunchError = options.createLaunchError ?? ((message, job) => new JobLaunchError(message, job))

    const sourceEnv = options.scriptEnv ?? process.env
    const providerSecrets = [
      ...(options.driver?.providerSecrets ?? []),
      ...Object.values(this.#drivers).flatMap((driver) => driver?.providerSecrets ?? []),
    ]
    this.#scripts =
      options.scripts ??
      new ScriptRunner({
        env: sourceEnv,
        knownSecrets: [...(options.knownSecrets ?? []), ...providerSecrets],
      })
  }

  /** Whether this runner has a driver registered for `kind`. */
  supportsRuntime(kind: WorkerRuntimeKind): boolean {
    return this.#driver?.kind === kind || this.#drivers[kind] !== undefined
  }

  /** Whether another job may start now (`limits.max_concurrent_jobs`). */
  hasCapacity(): boolean {
    return this.#active.size < maxConcurrentJobs(this.#config)
  }

  /** Ids of the jobs currently between `start` and the end of `monitor`. */
  activeJobIds(): string[] {
    return [...this.#active.keys()]
  }

  /** Whether the job is between `start` and the end of `monitor` in this runner. */
  isActive(jobId: string): boolean {
    return this.#active.has(jobId)
  }

  /**
   * Claims a concurrency slot, records `launchStartedAt`, prepares the job's
   * working directory (its own worktree at the pinned sha when the job has a
   * `checkout`) and, when the profile's first step is the runtime driver,
   * launches it. Moves the job to `running`.
   */
  async start(job: JobRecord): Promise<JobLaunch> {
    if (this.#active.has(job.id)) throw new LaunchRefusedError(`Job ${job.id} is already running`)
    if (!this.hasCapacity()) {
      throw new RunnerAtCapacityError(
        `This node is already running ${this.#active.size} job(s), its limit (limits.max_concurrent_jobs = ${maxConcurrentJobs(this.#config)}). Retry later.`,
      )
    }
    const active = newActiveJob(job.id)
    this.#active.set(job.id, active)
    const startedAt = this.#clock()
    const timeoutSeconds = jobTimeoutSeconds(this.#config, job.trigger)
    const deadlineMs = startedAt + timeoutSeconds * 1000
    // Before any side effect (worktree, spawn, script): after a restart, a
    // job without this marker provably never ran and may be launched again.
    try {
      await this.#jobManager.markLaunchStarted(job.id)
    } catch (error) {
      await this.#releaseJob(job, active)
      throw error
    }
    try {
      const cwd = await this.#prepareWorkingDirectory(job, active)
      const profile = capabilityProfile(this.#config, job.trigger.capability)
      if (profile === undefined) throw new Error(`Unknown capability profile: ${job.trigger.capability}`)

      let driverRun: DriverRunHandle | undefined
      // A job stopped while launching (cancel, kill switch) spawns nothing:
      // its monitor sees the stop before the main step and fails it.
      if (profile.script === undefined && (profile.pre ?? []).length === 0 && active.stopReason === undefined) {
        driverRun = await this.#launchDriver(job, profile, cwd, active, timeoutSeconds, deadlineMs, false)
      }
      const running = await this.#jobManager.markRunning(job.id)
      return {
        job: running,
        cwd,
        timeoutSeconds,
        ...(driverRun !== undefined ? { driverRun } : {}),
        ...(driverRun?.runtimeSessionId !== undefined ? { runtimeSessionId: driverRun.runtimeSessionId } : {}),
        startedAtMs: startedAt,
      }
    } catch (error) {
      // Past the marker the job may have done something: terminate any launched
      // driver before releasing the worktree, then fail and report the job.
      if (active.driverRun !== undefined) {
        await active.driverRun.terminate().catch(() => undefined)
        active.driverRun = undefined
      }
      const fallback = this.#findDriver(job)?.launchFailureFallbackMessage ?? "Job launch failed"
      const message = error instanceof Error ? error.message : fallback
      const failed = await this.#jobManager.markFailed(job.id, message, undefined, { maxLength: MAX_ERROR_LENGTH }).catch(() => undefined)
      await this.#releaseJob(job, active)
      if (failed !== undefined) {
        await this.#taskGraphSyncer?.syncJobToTask(job.trigger.task_id ?? `#${job.id}`, "failed").catch(() => undefined)
        await this.#reportTerminalJob(failed).catch(() => undefined)
      }
      throw this.#createLaunchError(failed?.error ?? fallback, failed)
    }
  }

  /**
   * Runs the job's remaining steps (`pre` scripts, runtime driver or profile
   * `script`, `post` scripts) to a terminal state within the job's timeout,
   * records the result, marks the job terminal, removes its worktree, frees
   * its slot, syncs the task graph and delivers the report. Never rejects.
   */
  monitor(launch: JobLaunch): Promise<JobRecord | undefined> {
    const active = this.#active.get(launch.job.id) ?? newActiveJob(launch.job.id)
    this.#active.set(launch.job.id, active)
    const done = this.#monitor(launch, active)
    active.done = done
    return done
  }

  /**
   * The kill switch: asks every running job to stop (terminating its driver
   * run or killing its script's process group). Each job is then failed with
   * `reason` and reported by its own monitor.
   */
  async stopAll(reason: string = STOPPED_BY_OPERATOR, waitMs = 15_000): Promise<string[]> {
    const allActive = [...this.#active.values()]
    const stopped = allActive.filter((active) => active.stopReason === undefined)
    await Promise.allSettled(stopped.map((active) => this.#requestStop(active, reason)))
    const settled = Promise.allSettled(
      allActive.map(async (active) => {
        await (active.done ?? active.released)
        await active.done
      }),
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([settled, new Promise((done) => (timer = setTimeout(done, waitMs)))])
    if (timer !== undefined) clearTimeout(timer)
    return stopped.map((active) => active.jobId)
  }

  /**
   * Stops one job the way `stopAll` stops every job: records `reason`,
   * terminates its driver run or kills its script, and leaves the ending to
   * the job's own monitor (or to `start`, when the job is still launching).
   */
  async stop(jobId: string, reason: string, waitMs = 15_000): Promise<"stopping" | "already_stopping" | "not_active"> {
    const active = this.#active.get(jobId)
    if (active === undefined) return "not_active"
    const first = active.stopReason === undefined
    if (first) await this.#requestStop(active, reason)
    const settled = (async () => {
      await (active.done ?? active.released)
      await active.done
    })()
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([settled, new Promise((done) => (timer = setTimeout(done, waitMs)))])
    if (timer !== undefined) clearTimeout(timer)
    return first ? "stopping" : "already_stopping"
  }

  #findDriver(job: JobRecord): RuntimeDriver | undefined {
    if (this.#driver !== undefined) return this.#driver
    const kind = this.#resolveRuntime?.(job) ?? (this.#config.runtime.kind as WorkerRuntimeKind)
    return this.#drivers[kind]
  }

  async #requestStop(active: ActiveJob, reason: string): Promise<void> {
    active.stopReason = reason
    if (active.driverRun !== undefined) {
      await active.driverRun.terminate().catch(() => undefined)
    }
    active.script?.kill()
  }

  async #monitor(launch: JobLaunch, active: ActiveJob): Promise<JobRecord | undefined> {
    const jobId = launch.job.id
    const scriptResults: ScriptResult[] = []
    let outcome: DriverStepOutcome
    try {
      outcome = await this.#runPipeline(launch, active, scriptResults)
    } catch (error) {
      outcome = { state: "failed", summary: error instanceof Error ? error.message : "Job failed", findings: [] }
    }
    const stopReason = active.stopReason
    if (stopReason !== undefined && outcome.state !== "completed") {
      const prefix = capitalize(stopReason)
      outcome = {
        ...outcome,
        state: "failed",
        summary: outcome.summary.startsWith(prefix) ? outcome.summary : `${prefix}.\n\n${outcome.summary}`,
        error: stopReason,
      }
    }
    const result: RuntimeJobResult = {
      summary: outcome.summary,
      findings: outcome.findings,
      ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
      ...(scriptResults.length > 0 ? { scriptResults } : {}),
    }

    // The job stays in `#active` until its terminal write, so the periodic
    // sweep (which skips active jobs) cannot end it in between and report it
    // a second time. Redaction happens before truncation (`maxLength`).
    let terminal: JobRecord
    try {
      await this.#jobManager.recordRuntimeResult(jobId, result)
      terminal =
        outcome.state === "completed"
          ? await this.#jobManager.markCompleted(jobId)
          : outcome.state === "timed_out"
            ? await this.#jobManager.markTimedOut(jobId)
            : await this.#jobManager.markFailed(jobId, outcome.error ?? outcome.summary, undefined, { maxLength: MAX_ERROR_LENGTH })
    } catch {
      // Already terminal (e.g. swept at startup): its report is owned elsewhere.
      await this.#releaseJob(launch.job, active)
      return undefined
    }
    await this.#releaseJob(launch.job, active)

    try {
      await this.#taskGraphSyncer?.syncJobToTask(
        launch.job.trigger.task_id ?? `#${jobId}`,
        outcome.state === "completed" ? "done" : "failed",
      )
    } catch {
      /* the task graph is advisory; never block the report on it */
    }
    if (this.#onJobEnded !== undefined) {
      await this.#onJobEnded(terminal)
    } else {
      await this.#reportTerminalJob(terminal)
    }
    return terminal
  }

  async #runPipeline(launch: JobLaunch, active: ActiveJob, scriptResults: ScriptResult[]): Promise<DriverStepOutcome> {
    const job = launch.job
    const profile = capabilityProfile(this.#config, job.trigger.capability)
    if (profile === undefined) throw new Error(`Unknown capability profile: ${job.trigger.capability}`)
    const deadline = (launch.startedAtMs ?? this.#clock()) + launch.timeoutSeconds * 1000
    const stopped = (): DriverStepOutcome | undefined =>
      active.stopReason !== undefined ? { state: "failed", summary: capitalize(active.stopReason), findings: [], error: active.stopReason } : undefined

    if (launch.driverRun === undefined) {
      for (const script of profile.pre ?? []) {
        const failure = await this.#runScriptStep("pre", script, launch, active, deadline, scriptResults)
        if (failure !== undefined) return failure
      }
    }
    const beforeMain = stopped()
    if (beforeMain !== undefined) return beforeMain

    let main: DriverStepOutcome
    if (profile.script !== undefined) {
      const failure = await this.#runScriptStep("main", profile.script, launch, active, deadline, scriptResults)
      if (failure !== undefined) return failure
      const last = scriptResults.at(-1)
      main = {
        state: "completed",
        summary: `Script ${profile.script} exited 0 in ${last?.duration_ms ?? 0} ms.${last?.stdout_tail ? `\n\n${last.stdout_tail}` : ""}`,
        findings: [],
      }
    } else if (launch.driverRun !== undefined) {
      main = await this.#awaitDriver(launch.driverRun, active)
    } else {
      const remainingMs = deadline - this.#clock()
      if (remainingMs <= 0) {
        return { state: "timed_out", summary: "Job timed out before runtime launch", findings: [] }
      }
      const remainingSeconds = Math.max(1, Math.ceil(remainingMs / 1000))
      const handle = await this.#launchDriver(job, profile, launch.cwd, active, remainingSeconds, deadline, true)
      main = await this.#awaitDriver(handle, active)
    }
    if (main.state !== "completed") return main

    for (const script of profile.post ?? []) {
      const failure = await this.#runScriptStep("post", script, launch, active, deadline, scriptResults)
      if (failure !== undefined) return { ...failure, summary: `${main.summary}\n\n${failure.summary}`, findings: [...main.findings, ...failure.findings] }
    }
    return main
  }

  /** Runs one script step; `undefined` when it exited 0, else the outcome that ends the job. */
  async #runScriptStep(
    phase: ScriptResult["phase"],
    script: string,
    launch: JobLaunch,
    active: ActiveJob,
    deadline: number,
    scriptResults: ScriptResult[],
  ): Promise<DriverStepOutcome | undefined> {
    if (active.stopReason !== undefined) {
      return { state: "failed", summary: capitalize(active.stopReason), findings: [], error: active.stopReason }
    }
    const remaining = deadline - this.#clock()
    if (remaining <= 0) {
      return { state: "timed_out", summary: `Job exceeded its ${launch.timeoutSeconds}s timeout before ${phase} script ${script}.`, findings: [] }
    }
    const running = this.#scripts.start({
      phase,
      script,
      cwd: launch.cwd,
      timeoutMs: remaining,
      extraEnv: {
        AIBR_JOB_ID: launch.job.id,
        AIBR_CAPABILITY: launch.job.trigger.capability,
        AIBR_SCRIPT_PHASE: phase,
        ...(launch.job.checkout !== undefined ? { AIBR_SHA: launch.job.checkout.sha } : {}),
      },
      ...(this.#processTracker !== undefined
        ? {
            trackProcess: (pid: number, processGroup: boolean) =>
              this.#processTracker?.track({ jobId: launch.job.id, role: "script", pid, processGroup }),
          }
        : {}),
    })
    active.script = running
    let result: ScriptResult
    try {
      result = await running.result
    } finally {
      active.script = undefined
    }
    scriptResults.push(result)
    await appendJobEvent(this.#events, launch.job.id, {
      type: "tool",
      data: {
        tool: "script",
        phase,
        script,
        exit_code: result.exit_code,
        timed_out: result.timed_out,
        duration_ms: result.duration_ms,
        ...(result.signal !== undefined ? { signal: result.signal } : {}),
      },
    })
    if (active.stopReason !== undefined) {
      return { state: "failed", summary: capitalize(active.stopReason), findings: [], error: active.stopReason }
    }
    if (result.timed_out) {
      return {
        state: "timed_out",
        summary: `${capitalize(phase)} script ${script} exceeded the job's ${launch.timeoutSeconds}s timeout and was killed.`,
        findings: [scriptFinding(result)],
      }
    }
    if (result.exit_code === 0) return undefined
    return {
      state: "failed",
      summary: `${capitalize(phase)} script ${script} failed (${describeScriptExit(result)}).`,
      findings: [scriptFinding(result)],
    }
  }

  async #prepareWorkingDirectory(job: JobRecord, active: ActiveJob): Promise<string> {
    if (job.checkout === undefined) {
      const project = findAllowlistedProject(this.#config.projects, job.trigger.project_dir)
      if (project === undefined) throw new Error(`Project directory is not allowlisted: ${job.trigger.project_dir}`)
      return resolve(project.path)
    }
    if (this.#workspaces === undefined) throw new Error("Repository checkouts are not available on this node.")
    const path = await this.#workspaces.createWorktree(job.checkout.repo, job.id, job.checkout.sha)
    active.worktreeRepo = job.checkout.repo
    this.#findDriver(job)?.registerWorktree?.(worktreePathId(job.id), path)
    return path
  }

  async #releaseJob(job: JobRecord, active: ActiveJob): Promise<void> {
    if (active.worktreeRepo !== undefined) {
      this.#findDriver(job)?.unregisterWorktree?.(worktreePathId(job.id))
      await this.#workspaces?.removeWorktree(active.worktreeRepo, job.id)
      active.worktreeRepo = undefined
    }
    if (this.#active.get(job.id) === active) this.#active.delete(job.id)
    active.release()
  }

  async #launchDriver(
    job: JobRecord,
    profile: CapabilityProfile,
    cwd: string,
    active: ActiveJob,
    timeoutSeconds: number,
    deadlineMs: number,
    markRunning: boolean,
  ): Promise<DriverRunHandle> {
    const driver = this.#findDriver(job)
    if (driver === undefined) {
      const kind = this.#resolveRuntime?.(job) ?? this.#config.runtime.kind
      throw new Error(`No runtime driver configured for "${kind}"`)
    }
    const handle = await driver.launch({
      config: this.#config,
      job,
      profile,
      cwd,
      inWorktree: job.checkout !== undefined,
      timeoutSeconds,
      deadlineMs,
      ...(this.#processTracker !== undefined ? { processTracker: this.#processTracker } : {}),
      ...(this.#knownSecrets !== undefined ? { knownSecrets: this.#knownSecrets } : {}),
      clock: this.#clock,
      sleep: this.#sleep,
      getStopReason: () => active.stopReason,
    })
    active.driverRun = handle
    try {
      if (handle.runtimeSessionId !== undefined) {
        await this.#jobManager.attachRuntimeSession(job.id, driver.kind, handle.runtimeSessionId)
      }
      if (markRunning) await this.#jobManager.markRunning(job.id)
    } catch (error) {
      await handle.terminate().catch(() => undefined)
      active.driverRun = undefined
      throw error
    }
    if (active.stopReason !== undefined) {
      await handle.terminate().catch(() => undefined)
    }
    return handle
  }

  async #awaitDriver(handle: DriverRunHandle, active: ActiveJob): Promise<DriverStepOutcome> {
    let outcome: DriverStepOutcome | undefined
    let resultError: unknown
    const resultPromise = handle.result().then(
      (res) => {
        outcome = res
      },
      (err: unknown) => {
        resultError = err
      },
    )
    const pumpEvents = (async () => {
      try {
        for await (const event of handle.events()) {
          await appendJobEvent(this.#events, active.jobId, event)
        }
      } catch {
        // Advisory event stream must not mask the run outcome.
      }
    })()
    try {
      await Promise.all([resultPromise, pumpEvents])
      if (outcome !== undefined) return outcome
      return {
        state: "failed",
        summary: resultError instanceof Error ? resultError.message : "Job result could not be collected",
        findings: [],
      }
    } finally {
      active.driverRun = undefined
    }
  }
}

function describeScriptExit(result: ScriptResult): string {
  if (result.exit_code !== null) return `exit ${result.exit_code}`
  if (result.signal !== undefined) return `signal ${result.signal}`
  return result.stderr_tail.length > 0 ? truncate(result.stderr_tail, 300) : "did not run"
}

function scriptFinding(result: ScriptResult): ReportFinding {
  const stderr = result.stderr_tail.trim()
  return {
    severity: "high",
    title: `Script ${result.timed_out ? "timed out" : "failed"}: ${result.script}`,
    details: [`Phase ${result.phase}, ${result.timed_out ? "timed out" : describeScriptExit(result)}.`, stderr ? `stderr: ${truncate(stderr, 1_000)}` : undefined]
      .filter((part): part is string => part !== undefined)
      .join(" "),
  }
}

function capitalize(text: string): string {
  return text.length === 0 ? text : `${text[0]!.toUpperCase()}${text.slice(1)}`
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}
