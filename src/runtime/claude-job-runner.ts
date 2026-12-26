/**
 * Runs `/trigger` jobs on Claude Code under capability profiles (Phase 2 of
 * `Docs/implementation-plans/claude-adapter-and-plugin.md`).
 *
 * Since 3.3.0 (ADR 0020), all runtime-independent orchestration (worktrees,
 * `pre`/`script`/`post`, concurrency slots, timeouts, cancel, kill switch,
 * redaction, event log, reports) lives in `JobRunner` (`src/runtime/job-runner.ts`),
 * and this module provides the Claude `RuntimeDriver` plus the
 * backwards-compatible `ClaudeJobRunner` facade.
 */
import { isAbsolute, resolve } from "node:path"
import type {
  BridgeConfig,
  CapabilityProfile,
  ClaudeConfig,
  ProjectConfig,
  ReportFinding,
  TriggerRequest,
} from "../config/types.js"
import { claudeConfigSchema } from "../config/schemas.js"
import { approvalRequired } from "../planning/approval.js"
import type { JobManager } from "../jobs/manager.js"
import type { JobRecord } from "../jobs/types.js"
import type { JobEventInput, JobEventLog } from "../jobs/events.js"
import { CLAUDE_PROVIDER_ENV_KEYS } from "./sanitizer.js"
import type { RuntimeProcessTracker } from "./process-registry.js"
import { digestDispatchEnvelope, digestJson } from "../orchestration/digest.js"
import { contractErrorSchema, type Result } from "../orchestration/errors.js"
import type { TaskGraphSyncer } from "../tasks/types.js"
import {
  ClaudeCodeRuntimeAdapter,
  DEFAULT_CLAUDE_PERMISSION_MODE,
  type ClaudeCodeRuntimeAdapterOptions,
  type ClaudeLaunchProfile,
  type ClaudePermissionDenial,
  type ClaudeRunUsage,
} from "./claude-adapter.js"
import {
  AsyncEventQueue,
  type DriverLaunchInput,
  type DriverRunHandle,
  type DriverStepOutcome,
  type DriverStepState,
  type RuntimeDriver,
} from "./driver.js"
import {
  capabilityProfile,
  findAllowlistedProject,
  JobLaunchError,
  JobRunner,
  jobTimeoutSeconds,
  MAX_DISPATCH_TIMEOUT_SECONDS,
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
import {
  launchAgentRequestSchema,
  type AgentRuntimeEvent,
  type LaunchAgentRequest,
  type RuntimeOperationContext,
  type RuntimeSession,
} from "./schemas.js"

export {
  jobTimeoutSeconds as claudeTimeoutSeconds,
  maxConcurrentJobs,
  RunnerAtCapacityError,
  STOPPED_BY_BRIDGE_SHUTDOWN,
  STOPPED_BY_OPERATOR,
  toOpaqueId,
  worktreePathId,
  type RepoWorkspacePort,
  type ScriptRunnerPort,
}

/**
 * Deny rules every Claude Code launch gets, whatever its capability profile
 * says. Applied in code, not config: a profile's `deny` is UNIONED with this
 * list, and Claude Code evaluates deny before allow, so no `allow` entry (not
 * even a bare `Bash` or `Read`) can re-open what the floor closes.
 */
export const CLAUDE_SAFETY_FLOOR_DENY: readonly string[] = Object.freeze([
  "Read(./.env*)",
  "Read(**/.env*)",
  "Read(~/.ssh/**)",
  "Read(~/.aws/**)",
  "Read(~/.gnupg/**)",
  "Read(~/.netrc)",
  "Read(~/.claude/.credentials.json)",
  "Read(~/.config/aibridge/**)",
  "Read(~/.local/share/aibridge/**)",
  "Read(~/.local/state/aibridge/**)",
  "Edit(~/.claude/**)",
  "Edit(~/.config/aibridge/**)",
  "Edit(~/.local/share/aibridge/**)",
  "Edit(~/.local/state/aibridge/**)",
  "Bash(curl *)",
  "Bash(wget *)",
  "Bash(ssh *)",
  "Bash(scp *)",
  "Bash(sudo *)",
])

/** Installation id the runner stamps into every envelope; the adapter must be built with the same one. */
export const CLAUDE_INSTALLATION_ID = "installation-claude"

const MAX_FINDINGS = 50
const DEFAULT_POLL_INTERVAL_MS = 1_000

/** The `claude` block with its defaults applied (the block itself is optional). */
export function resolveClaudeConfig(config: BridgeConfig): ClaudeConfig {
  return config.claude ?? claudeConfigSchema.parse({})
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

/**
 * The launch profile for a capability profile: permission mode `dontAsk`, the
 * profile's allow rules, its deny rules unioned with the safety floor, its
 * budget/turn caps, and the node-wide `claude` isolation block.
 */
export function buildClaudeLaunchProfile(config: BridgeConfig, profileName: string): ClaudeLaunchProfile {
  const profile = capabilityProfile(config, profileName)
  if (profile === undefined) throw new Error(`Unknown capability profile: ${profileName}`)
  const claude = resolveClaudeConfig(config)
  const floor = new Set(CLAUDE_SAFETY_FLOOR_DENY)
  return {
    permissionMode: DEFAULT_CLAUDE_PERMISSION_MODE,
    allowedTools: unique((profile.allow ?? []).filter((rule) => !floor.has(rule))),
    disallowedTools: unique([...CLAUDE_SAFETY_FLOOR_DENY, ...(profile.deny ?? [])]),
    ...(profile.max_budget_usd !== undefined ? { maxBudgetUsd: profile.max_budget_usd } : {}),
    ...(profile.max_turns !== undefined ? { maxTurns: profile.max_turns } : {}),
    settingSources: [...claude.setting_sources],
    ...(claude.settings_path !== undefined ? { settingsPath: claude.settings_path } : {}),
    strictMcpConfig: claude.strict_mcp_config,
    ...(profile.append_system_prompt !== undefined ? { appendSystemPrompt: profile.append_system_prompt } : {}),
  }
}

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

/**
 * Maps the envelope's opaque `projectPathId` back to an allowlisted directory,
 * or to a per-job worktree this runner created (`worktrees`), and nothing else.
 */
export function createConfigProjectResolver(
  projects: readonly ProjectConfig[],
  worktrees: ReadonlyMap<string, string> = new Map(),
): NonNullable<ClaudeCodeRuntimeAdapterOptions["projects"]> {
  return {
    async resolve(scope): Promise<Result<string>> {
      const worktree = worktrees.get(scope.projectPathId)
      if (worktree !== undefined) return { ok: true, value: worktree }
      const project = projects.find((candidate) => toOpaqueId(candidate.id, "project") === scope.projectPathId)
      if (project === undefined || !isAbsolute(project.path)) {
        return {
          ok: false,
          error: contractErrorSchema.parse({
            schemaVersion: 1,
            category: "policy_denied",
            code: "runtime.launch.project_scope",
            message: "The project is not allowlisted on this node.",
            retryable: false,
          }),
        }
      }
      return { ok: true, value: resolve(project.path) }
    },
  }
}

export interface ClaudeLaunchRequestInput {
  readonly config: BridgeConfig
  readonly job: JobRecord
  readonly nodeId: string
  readonly installationId: string
  readonly now: string
  /** The job runs in its own worktree (`worktreePathId`), not the project directory. */
  readonly inWorktree?: boolean
  /** Seconds left for this step; defaults to `claudeTimeoutSeconds`. */
  readonly timeoutSeconds?: number
}

/**
 * The production dispatch envelope for a legacy `/trigger` job, with its digest.
 */
export function buildClaudeLaunchRequest(input: ClaudeLaunchRequestInput): LaunchAgentRequest {
  const { config, job, nodeId, installationId, now } = input
  const trigger = job.trigger
  const project = findAllowlistedProject(config.projects, trigger.project_dir)
  if (project === undefined) throw new Error(`Project directory is not allowlisted: ${trigger.project_dir}`)

  const projectId = toOpaqueId(project.id, "project")
  const capability = toOpaqueId(trigger.capability, "capability")
  const runId = toOpaqueId(`run-${job.id}`, "run")
  const dispatchId = toOpaqueId(`dispatch-${job.id}`, "dispatch")
  const taskId = toOpaqueId(`task-${job.id}`, "task")
  const profile = capabilityProfile(config, trigger.capability)
  const model = profile?.model ?? config.runtime.model
  const permission = {
    allowedCapabilities: [capability],
    deniedCapabilities: [],
    approvalRequirements: { destructiveEffects: false, externalEffects: false, capabilities: [] },
  }

  const envelope = {
    schemaVersion: 1,
    dispatchId,
    attempt: 1,
    projectId,
    runId,
    taskId,
    targetNodeId: nodeId,
    installationId,
    runtimeKind: "claude",
    projectPathId: input.inWorktree === true ? worktreePathId(job.id) : projectId,
    prompt: trigger.prompt,
    roleSnapshot: {
      schemaVersion: 1,
      roleId: "aibridge-claude-worker",
      templateVersion: 1,
      projectId,
      name: "AIBridge Claude worker",
      purpose: "Execute one job delegated to this node through /trigger.",
      instructions: [
        `You are running as an AIBridge worker on node "${config.agent_id}", executing job "${job.id}" delegated by "${trigger.source_agent_id}" under capability profile "${trigger.capability}".`,
        "Work only inside the current project directory.",
        ...(job.checkout !== undefined
          ? [`The directory is a detached checkout of repository "${job.checkout.repo}" at commit ${job.checkout.sha} (requested ref "${job.checkout.ref}").`]
          : []),
        "Tool permissions were fixed before launch. A denied tool call will not be approved later, so do not retry it: say what you could not do and why.",
        "Finish with a concise summary of what you found or changed.",
      ].join("\n"),
      requiredCapabilities: [capability],
      preferredRuntimeKinds: ["claude"],
      contextSelectionPolicyReference: { namespace: "policy", id: "none" },
      permissionRestrictions: permission,
      author: { kind: "system", name: "aibridge-trigger" },
      createdAt: now,
    },
    ruleSnapshots: [],
    contextManifest: { references: [], manifestDigest: digestJson({ references: [] }) },
    requestedCapabilities: [capability],
    permissionEnvelope: permission,
    dependencies: [],
    timeoutSeconds: Math.max(1, Math.min(input.timeoutSeconds ?? jobTimeoutSeconds(config, trigger), MAX_DISPATCH_TIMEOUT_SECONDS)),
    controllerEpoch: 1,
    ...(model !== undefined ? { model } : {}),
  }

  return launchAgentRequestSchema.parse({
    schemaVersion: 1,
    operation: {
      schemaVersion: 1,
      commandId: toOpaqueId(`launch-${job.id}`, "launch"),
      correlationId: toOpaqueId(job.id, "job"),
      projectId,
      runId,
      dispatchId,
      nodeId,
      controllerNodeId: nodeId,
      controllerEpoch: 1,
      leaseId: "lease-legacy-trigger",
    },
    dispatchEnvelope: envelope,
    dispatchEnvelopeDigest: digestDispatchEnvelope(envelope),
    approvalId:
      job.approval?.status === "approved"
        ? toOpaqueId(`approval-${job.id}`, "approval")
        : toOpaqueId(`trigger-${job.id}`, "trigger"),
  })
}

/** Tool denials as report findings, so the orchestrator sees why the agent got stuck. */
export function permissionDenialFindings(denials: readonly ClaudePermissionDenial[], profileName: string): ReportFinding[] {
  const seen = new Set<string>()
  const findings: ReportFinding[] = []
  let omitted = 0
  for (const denial of denials) {
    const key = `${denial.toolName}\u0000${denial.inputPreview ?? ""}`
    if (seen.has(key)) continue
    seen.add(key)
    if (findings.length >= MAX_FINDINGS) {
      omitted += 1
      continue
    }
    findings.push({
      severity: "medium",
      title: `Tool denied: ${denial.toolName}`,
      details: [
        `Denied by capability profile "${profileName}".`,
        denial.reason ? `Reason: ${denial.reason}` : undefined,
        denial.inputPreview ? `Input: ${denial.inputPreview}` : undefined,
      ]
        .filter((part): part is string => part !== undefined)
        .join(" "),
    })
  }
  if (omitted > 0) {
    findings.push({ severity: "low", title: "Further tool denials omitted", details: `${omitted} more distinct denials were not listed.` })
  }
  return findings
}

/** One line of run accounting, in the adapter's own footer format. */
export function formatClaudeUsageLine(usage: ClaudeRunUsage | undefined): string {
  if (usage === undefined) return "[claude] no usage recorded"
  const denials = usage.permissionDenials
  return `[claude] ${[
    `subtype=${usage.resultSubtype ?? "none"}`,
    usage.numTurns !== undefined ? `turns=${usage.numTurns}` : undefined,
    usage.totalCostUsd !== undefined ? `cost_usd=${usage.totalCostUsd}` : undefined,
    usage.durationMs !== undefined ? `duration_ms=${usage.durationMs}` : undefined,
    `session=${usage.providerSessionId}`,
    `permission_denials=${denials.length}`,
  ]
    .filter(Boolean)
    .join(" ")}`
}

/** The slice of the adapter the runner drives. */
export type ClaudeRuntimeAdapterPort = Pick<
  ClaudeCodeRuntimeAdapter,
  "launch" | "observe" | "terminate" | "collectResult" | "usageFor"
>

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

/** A started Claude Code process of one job. */
export interface ClaudeStepLaunch {
  readonly session: RuntimeSession
  readonly operation: RuntimeOperationContext
  /** Claude Code's own session UUID. */
  readonly runtimeSessionId: string
  readonly timeoutSeconds: number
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

interface CreateClaudeDriverOptions {
  readonly config: BridgeConfig
  readonly nodeId: string
  readonly adapter?: ClaudeRuntimeAdapterPort
  readonly adapterOptions?: ClaudeJobRunnerOptions["adapterOptions"]
  readonly processTracker?: RuntimeProcessTracker
  readonly pollIntervalMs: number
  readonly launchProfileFor: (request: LaunchAgentRequest) => ClaudeLaunchProfile
}

function createClaudeDriver(options: CreateClaudeDriverOptions): RuntimeDriver {
  const worktrees = new Map<string, string>()
  const launchingDispatches = new Map<string, string>()
  const sourceEnv = options.adapterOptions?.env ?? process.env
  const adapter: ClaudeRuntimeAdapterPort =
    options.adapter ??
    new ClaudeCodeRuntimeAdapter({
      executablePath: options.config.runtime.executable ?? "claude",
      ...options.adapterOptions,
      nodeId: options.nodeId,
      installationId: CLAUDE_INSTALLATION_ID,
      projects: createConfigProjectResolver(options.config.projects, worktrees),
      allowedProjectRoots: options.config.projects.map((project) => resolve(project.path)),
      launchProfile: options.launchProfileFor,
      ...(options.processTracker !== undefined
        ? {
            trackProcess: ({ dispatchId, pid, processGroup }: { dispatchId: string; pid: number; processGroup: boolean }) => {
              const jobId = launchingDispatches.get(dispatchId)
              return jobId === undefined ? undefined : options.processTracker?.track({ jobId, role: "claude", pid, processGroup })
            },
          }
        : {}),
    })

  const buildResult = async (
    job: JobRecord,
    claude: ClaudeStepLaunch,
    state: DriverStepState,
    detail: string | undefined,
  ): Promise<DriverStepOutcome> => {
    const usage = adapter.usageFor(claude.session.sessionId)
    const collected = await adapter.collectResult(claude.session, claude.operation)
    const collectedSummary = collected.ok ? collected.value.summary : collected.error.message
    const usageLine = formatClaudeUsageLine(usage)

    let summary: string
    switch (state) {
      case "completed":
      case "failed":
        summary = detail ? `Claude Code run failed: ${detail}` : collectedSummary
        break
      case "unknown":
        summary = `Claude Code exited without a verified result. ${collectedSummary}`
        break
      case "timed_out":
        summary = `Claude Code run exceeded its ${claude.timeoutSeconds}s timeout and was terminated.`
        break
    }
    if (!summary.includes("[claude]")) summary = `${summary}\n\n${usageLine}`

    return {
      state,
      summary,
      findings: permissionDenialFindings(usage?.permissionDenials ?? [], job.trigger.capability),
      usage: {
        ...(usage?.providerSessionId !== undefined ? { providerSessionId: usage.providerSessionId } : {}),
        ...(usage?.model !== undefined ? { model: usage.model } : {}),
        ...(usage?.resultSubtype !== undefined ? { resultSubtype: usage.resultSubtype } : {}),
        ...(usage?.totalCostUsd !== undefined ? { totalCostUsd: usage.totalCostUsd } : {}),
        ...(usage?.numTurns !== undefined ? { numTurns: usage.numTurns } : {}),
        ...(usage?.durationMs !== undefined ? { durationMs: usage.durationMs } : {}),
        permissionDenials: usage?.permissionDenials.length ?? 0,
      },
    }
  }

  return {
    kind: "claude",
    providerSecrets: CLAUDE_PROVIDER_ENV_KEYS.map((key) => sourceEnv[key]).filter(
      (value): value is string => typeof value === "string",
    ),
    launchFailureFallbackMessage: "Claude Code launch failed",
    registerWorktree(pathId: string, worktreePath: string): void {
      worktrees.set(pathId, worktreePath)
    },
    unregisterWorktree(pathId: string): void {
      worktrees.delete(pathId)
    },
    async launch(input: DriverLaunchInput): Promise<DriverRunHandle> {
      const request = buildClaudeLaunchRequest({
        config: input.config,
        job: input.job,
        nodeId: options.nodeId,
        installationId: CLAUDE_INSTALLATION_ID,
        now: new Date(input.clock()).toISOString(),
        inWorktree: input.inWorktree,
        timeoutSeconds: input.timeoutSeconds,
      })
      const dispatchId = request.dispatchEnvelope.dispatchId
      launchingDispatches.set(dispatchId, input.job.id)
      let launched: Awaited<ReturnType<ClaudeRuntimeAdapterPort["launch"]>>
      try {
        launched = await adapter.launch(request)
      } finally {
        launchingDispatches.delete(dispatchId)
      }
      if (!launched.ok) throw new Error(`Claude Code launch failed: ${launched.error.message}`)
      const session = launched.value
      const runtimeSessionId = adapter.usageFor(session.sessionId)?.providerSessionId ?? session.sessionId
      const claudeStep: ClaudeStepLaunch = {
        session,
        operation: request.operation,
        runtimeSessionId,
        timeoutSeconds: request.dispatchEnvelope.timeoutSeconds,
      }

      const queue = new AsyncEventQueue<JobEventInput>()
      let runPromise: Promise<DriverStepOutcome> | undefined

      const observeUntilTerminal = async (): Promise<{ state: DriverStepState; detail?: string }> => {
        while (true) {
          let latest: "starting" | "idle" | "working" | "blocked" | "completed" | "failed" | "unknown" | undefined
          for await (const observed of adapter.observe(session, request.operation)) {
            if (!observed.ok) return { state: "failed", detail: observed.error.message }
            if (observed.value.type === "lifecycle") latest = observed.value.state
            const event = jobEventFromRuntime(observed.value)
            if (event !== undefined) queue.push(event)
          }
          const stopReason = input.getStopReason()
          if (stopReason !== undefined) {
            await adapter.terminate(session, request.operation).catch(() => undefined)
            return { state: "failed", detail: stopReason }
          }
          if (latest === "completed" || latest === "failed" || latest === "unknown") return { state: latest }

          const remaining = input.deadlineMs - input.clock()
          if (remaining <= 0) {
            await adapter.terminate(session, request.operation).catch(() => undefined)
            return { state: "timed_out" }
          }
          await input.sleep(Math.min(options.pollIntervalMs, remaining))
        }
      }

      const ensureStarted = (): Promise<DriverStepOutcome> => {
        if (runPromise === undefined) {
          runPromise = (async () => {
            let state: DriverStepState
            let detail: string | undefined
            try {
              ;({ state, detail } = await observeUntilTerminal())
            } catch (error) {
              state = "failed"
              detail = error instanceof Error ? error.message : "Claude Code monitor failed"
            } finally {
              queue.close()
            }
            try {
              return await buildResult(input.job, claudeStep, state, detail)
            } catch (error) {
              return {
                state,
                summary: error instanceof Error ? error.message : "Claude Code result could not be collected",
                findings: [],
              }
            }
          })()
        }
        return runPromise
      }

      const terminate = async (): Promise<void> => {
        await adapter.terminate(session, request.operation).catch(() => undefined)
      }

      return {
        runtimeSessionId,
        metadata: claudeStep,
        events(): AsyncIterable<JobEventInput> {
          void ensureStarted()
          return queue
        },
        interrupt: terminate,
        terminate,
        result(): Promise<DriverStepOutcome> {
          return ensureStarted()
        },
      }
    },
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

/** The adapter's polling heartbeat ("still executing"), which says nothing new. */
const HEARTBEAT_DETAIL = "Claude Code executing"

/**
 * What one adapter observation adds to the job's event log, or `undefined`
 * for nothing. Only the adapter's short, already-redacted texts are kept:
 * tool names and counts, lifecycle notes, and the final result summary.
 * The text goes through the log's redaction again before it is stored.
 */
export function jobEventFromRuntime(event: AgentRuntimeEvent): JobEventInput | undefined {
  switch (event.type) {
    case "lifecycle": {
      const detail = event.detail
      if (detail === undefined || detail === HEARTBEAT_DETAIL) return undefined
      if (event.state === "completed" || event.state === "failed" || event.state === "unknown") return undefined
      const isTool = detail.startsWith("Tool call") || detail.startsWith("Tool result") || detail.startsWith("Permission denied")
      return { type: isTool ? "tool" : "message", data: { detail } }
    }
    case "result_available":
      return { type: "result", data: { outcome: event.result.outcome, summary: event.result.summary } }
    case "permission_requested":
      return { type: "tool", data: { detail: `Permission requested: ${event.permission}` } }
  }
}
