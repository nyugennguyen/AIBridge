/**
 * Thin backwards-compatible facade over `JobRunner` (`src/runtime/job-runner.ts`)
 * and `createClaudeDriver` (`src/runtime/claude-driver.ts`) — ADR 0020.
 *
 * All existing imports from `src/runtime/claude-job-runner.ts` continue to work
 * unchanged.
 */
import type { BridgeConfig, CapabilityProfile, TriggerRequest } from "../config/types.js"
import { approvalRequired } from "../planning/approval.js"
import type { JobManager } from "../jobs/manager.js"
import type { JobRecord } from "../jobs/types.js"
import type { JobEventLog } from "../jobs/events.js"
import type { TaskGraphSyncer } from "../tasks/types.js"
import type { ClaudeCodeRuntimeAdapterOptions, ClaudeLaunchProfile } from "./claude-adapter.js"
import {
  buildClaudeLaunchProfile,
  buildClaudeLaunchRequest,
  CLAUDE_INSTALLATION_ID,
  CLAUDE_SAFETY_FLOOR_DENY,
  createClaudeDriver,
  createConfigProjectResolver,
  formatClaudeUsageLine,
  jobEventFromRuntime,
  permissionDenialFindings,
  resolveClaudeConfig,
  type ClaudeLaunchRequestInput,
  type ClaudeRuntimeAdapterPort,
  type ClaudeStepLaunch,
} from "./claude-driver.js"
import type { WorkerRuntimeKind } from "./driver.js"
import {
  capabilityProfile,
  JobLaunchError,
  JobRunner,
  jobTimeoutSeconds,
  maxConcurrentJobs,
  RunnerAtCapacityError,
  STOPPED_BY_BRIDGE_SHUTDOWN,
  STOPPED_BY_OPERATOR,
  toOpaqueId,
  worktreePathId,
  type JobLaunch,
  type RepoWorkspacePort,
  type ScriptRunnerPort,
} from "./job-runner.js"
import type { RuntimeProcessTracker } from "./process-registry.js"
import type { LaunchAgentRequest } from "./schemas.js"

export {
  buildClaudeLaunchProfile,
  buildClaudeLaunchRequest,
  CLAUDE_INSTALLATION_ID,
  CLAUDE_SAFETY_FLOOR_DENY,
  createConfigProjectResolver,
  formatClaudeUsageLine,
  jobEventFromRuntime,
  jobTimeoutSeconds as claudeTimeoutSeconds,
  maxConcurrentJobs,
  permissionDenialFindings,
  resolveClaudeConfig,
  RunnerAtCapacityError,
  STOPPED_BY_BRIDGE_SHUTDOWN,
  STOPPED_BY_OPERATOR,
  toOpaqueId,
  worktreePathId,
  type ClaudeLaunchRequestInput,
  type ClaudeRuntimeAdapterPort,
  type ClaudeStepLaunch,
  type RepoWorkspacePort,
  type ScriptRunnerPort,
}

const DEFAULT_POLL_INTERVAL_MS = 1_000

export type ClaudeCapabilityDecision =
  | {
      readonly ok: true
      readonly name: string
      readonly profile: CapabilityProfile
      /** The job must be held as `awaiting_approval` until an operator approves it on this node. */
      readonly approvalRequired: boolean
    }
  | { readonly ok: false; readonly statusCode: 403; readonly body: { readonly error: string; readonly code: string } }

/**
 * Whether a capability may run on Claude Code here, and whether it needs an
 * operator's approval first. Runs AFTER the route's source and project
 * allowlist checks.
 */
export function authorizeClaudeCapability(config: BridgeConfig, trigger: TriggerRequest): ClaudeCapabilityDecision {
  const profile = capabilityProfile(config, trigger.capability)
  if (profile === undefined) {
    return { ok: false, statusCode: 403, body: { error: "Unknown capability profile", code: "unknown_capability_profile" } }
  }
  return {
    ok: true,
    name: trigger.capability,
    profile,
    approvalRequired: approvalRequired(config, trigger, { profileRequiresApproval: profile.requires_approval }),
  }
}

export interface ClaudeJobRunnerOptions {
  readonly config: BridgeConfig
  readonly jobManager: JobManager
  /** Delivers the report of a terminal job (`createTerminalJobReporter`). */
  readonly reportTerminalJob: (job: JobRecord) => Promise<void>
  readonly taskGraphSyncer?: TaskGraphSyncer
  /** A prebuilt adapter. Must use `runner.nodeId`, `CLAUDE_INSTALLATION_ID` and `runner.launchProfileFor`. */
  readonly adapter?: ClaudeRuntimeAdapterPort
  /** Options for the adapter the runner builds when `adapter` is absent (spawn, env, executable…). */
  readonly adapterOptions?: Omit<ClaudeCodeRuntimeAdapterOptions, "nodeId" | "installationId" | "projects" | "launchProfile">
  /** Per-job worktrees for triggers that name a `repo`. Absent: such jobs fail at start. */
  readonly workspaces?: RepoWorkspacePort
  /** Runs profile `script` / `pre` / `post` steps. Defaults to a `ScriptRunner` over `adapterOptions.env`. */
  readonly scripts?: ScriptRunnerPort
  /** Values redacted from script output tails (bearer/operator tokens). */
  readonly knownSecrets?: readonly string[]
  readonly pollIntervalMs?: number
  /** Milliseconds clock, for timeouts. */
  readonly clock?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  /**
   * Where the runner records what a job does while it runs (`message`,
   * `tool`, `result` events). Status events come from the `JobManager`.
   */
  readonly events?: JobEventLog
  /**
   * Where every spawned runtime process (Claude Code, `pre` / `script` /
   * `post`) is recorded until it exits, so the next bridge can stop orphans.
   */
  readonly processTracker?: RuntimeProcessTracker
}

/** A started job, returned by `start` and handed to `monitor`. */
export interface ClaudeJobLaunch {
  readonly job: JobRecord
  /** Working directory of every step: the job's worktree, or the allowlisted project directory. */
  readonly cwd: string
  /** Whole-job budget in seconds (profile `timeout_s`, else the trigger's). */
  readonly timeoutSeconds: number
  /** Present when `start` launched Claude Code as the job's first step (no `pre`, no `script`). */
  readonly claude?: ClaudeStepLaunch
  /** Claude Code's session UUID, when `start` launched it. */
  readonly runtimeSessionId?: string
  /** Clock reading when `start` began; the job's deadline is measured from it. */
  readonly startedAtMs?: number
}

/**
 * Thrown by `start` when the launch failed after `launchStartedAt` was
 * written. The job is already `failed` (its stored error is this message) and
 * reported: callers must not fail or report it again.
 */
export class ClaudeLaunchError extends JobLaunchError {
  override readonly code = "claude_launch_failed"
  constructor(message: string, job: JobRecord | undefined) {
    super(message, job, "claude_launch_failed")
  }
}

export class ClaudeJobRunner {
  readonly nodeId: string
  readonly #config: BridgeConfig
  readonly #runner: JobRunner
  readonly #launches = new WeakMap<ClaudeJobLaunch, JobLaunch>()

  constructor(options: ClaudeJobRunnerOptions) {
    this.#config = options.config
    this.nodeId = toOpaqueId(options.config.agent_id, "node")
    const driver = createClaudeDriver({
      config: options.config,
      nodeId: this.nodeId,
      adapter: options.adapter,
      adapterOptions: options.adapterOptions,
      processTracker: options.processTracker,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      launchProfileFor: (request) => this.launchProfileFor(request),
    })
    this.#runner = new JobRunner({
      config: options.config,
      jobManager: options.jobManager,
      reportTerminalJob: options.reportTerminalJob,
      ...(options.taskGraphSyncer !== undefined ? { taskGraphSyncer: options.taskGraphSyncer } : {}),
      driver,
      ...(options.workspaces !== undefined ? { workspaces: options.workspaces } : {}),
      ...(options.scripts !== undefined ? { scripts: options.scripts } : {}),
      scriptEnv: options.adapterOptions?.env ?? process.env,
      ...(options.knownSecrets !== undefined ? { knownSecrets: options.knownSecrets } : {}),
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      ...(options.events !== undefined ? { events: options.events } : {}),
      ...(options.processTracker !== undefined ? { processTracker: options.processTracker } : {}),
      createLaunchError: (message, job) => new ClaudeLaunchError(message, job),
    })
  }

  /** Launch-profile callback: derived from the envelope's (digest-stamped) requested capability. */
  launchProfileFor(request: LaunchAgentRequest): ClaudeLaunchProfile {
    const capability = request.dispatchEnvelope.requestedCapabilities[0]
    const name = Object.keys(this.#config.capability_profiles ?? {}).find(
      (candidate) => toOpaqueId(candidate, "capability") === capability,
    )
    if (name === undefined) throw new Error("The dispatch names no configured capability profile.")
    return buildClaudeLaunchProfile(this.#config, name)
  }

  supportsRuntime(kind: WorkerRuntimeKind): boolean {
    return kind === "claude"
  }

  hasCapacity(): boolean {
    return this.#runner.hasCapacity()
  }

  activeJobIds(): string[] {
    return this.#runner.activeJobIds()
  }

  isActive(jobId: string): boolean {
    return this.#runner.isActive(jobId)
  }

  async start(job: JobRecord): Promise<ClaudeJobLaunch> {
    const launch = await this.#runner.start(job)
    const claudeLaunch: ClaudeJobLaunch = {
      job: launch.job,
      cwd: launch.cwd,
      timeoutSeconds: launch.timeoutSeconds,
      ...(launch.driverRun?.metadata !== undefined ? { claude: launch.driverRun.metadata as ClaudeStepLaunch } : {}),
      ...(launch.runtimeSessionId !== undefined ? { runtimeSessionId: launch.runtimeSessionId } : {}),
      ...(launch.startedAtMs !== undefined ? { startedAtMs: launch.startedAtMs } : {}),
    }
    this.#launches.set(claudeLaunch, launch)
    return claudeLaunch
  }

  monitor(launch: ClaudeJobLaunch): Promise<JobRecord | undefined> {
    const inner = this.#launches.get(launch) ?? {
      job: launch.job,
      cwd: launch.cwd,
      timeoutSeconds: launch.timeoutSeconds,
      ...(launch.runtimeSessionId !== undefined ? { runtimeSessionId: launch.runtimeSessionId } : {}),
      ...(launch.startedAtMs !== undefined ? { startedAtMs: launch.startedAtMs } : {}),
    }
    return this.#runner.monitor(inner)
  }

  stopAll(reason: string = STOPPED_BY_OPERATOR, waitMs = 15_000): Promise<string[]> {
    return this.#runner.stopAll(reason, waitMs)
  }

  stop(jobId: string, reason: string, waitMs = 15_000): Promise<"stopping" | "already_stopping" | "not_active"> {
    return this.#runner.stop(jobId, reason, waitMs)
  }
}
