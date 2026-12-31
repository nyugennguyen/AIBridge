/**
 * Dedicated Claude Code `RuntimeDriver` implementation (3.3-E2-T2, ADR 0020).
 *
 * Wraps `ClaudeCodeRuntimeAdapter` with the mandatory safety floor deny list
 * (`CLAUDE_SAFETY_FLOOR_DENY`), explicit `profile.claude` sections (falling
 * back to 3.2.x top-level `allow`/`deny`/`max_turns` only for Claude),
 * digest-stamped launch envelopes, and lazy event/result observation.
 */
import { isAbsolute, resolve } from "node:path"
import type {
  BridgeConfig,
  ClaudeConfig,
  ProjectConfig,
  ReportFinding,
} from "../config/types.js"
import { claudeConfigSchema } from "../config/schemas.js"
import type { JobRecord } from "../jobs/types.js"
import type { JobEventInput } from "../jobs/events.js"
import { digestDispatchEnvelope, digestJson } from "../orchestration/digest.js"
import { contractErrorSchema, type Result } from "../orchestration/errors.js"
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
  jobTimeoutSeconds,
  MAX_DISPATCH_TIMEOUT_SECONDS,
  toOpaqueId,
  worktreePathId,
} from "./job-runner.js"
import type { RuntimeProcessTracker } from "./process-registry.js"
import { CLAUDE_PROVIDER_ENV_KEYS } from "./sanitizer.js"
import {
  launchAgentRequestSchema,
  type AgentRuntimeEvent,
  type LaunchAgentRequest,
  type RuntimeOperationContext,
  type RuntimeSession,
} from "./schemas.js"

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

/** The `claude` block with its defaults applied (the block itself is optional). */
export function resolveClaudeConfig(config: BridgeConfig): ClaudeConfig {
  return config.claude ?? claudeConfigSchema.parse({})
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

/**
 * The launch profile for a capability profile: prefers the explicit
 * `profile.claude` section (ADR 0020) and falls back to 3.2.x top-level
 * `allow`/`deny`/`max_turns`. `CLAUDE_SAFETY_FLOOR_DENY` is always unioned
 * into `disallowedTools` and stripped from `allowedTools`.
 */
export function buildClaudeLaunchProfile(config: BridgeConfig, profileName: string): ClaudeLaunchProfile {
  const profile = capabilityProfile(config, profileName)
  if (profile === undefined) throw new Error(`Unknown capability profile: ${profileName}`)
  const claude = resolveClaudeConfig(config)
  const floor = new Set(CLAUDE_SAFETY_FLOOR_DENY)
  const section = profile.claude
  const allow = section?.allow ?? profile.allow ?? []
  const deny = section?.deny ?? profile.deny ?? []
  const maxTurns = section?.max_turns ?? profile.max_turns
  const permissionMode = section?.permission_mode ?? DEFAULT_CLAUDE_PERMISSION_MODE
  return {
    permissionMode,
    allowedTools: unique(allow.filter((rule) => !floor.has(rule))),
    disallowedTools: unique([...CLAUDE_SAFETY_FLOOR_DENY, ...deny]),
    ...(profile.max_budget_usd !== undefined ? { maxBudgetUsd: profile.max_budget_usd } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    settingSources: [...claude.setting_sources],
    ...(claude.settings_path !== undefined ? { settingsPath: claude.settings_path } : {}),
    strictMcpConfig: claude.strict_mcp_config,
    ...(profile.append_system_prompt !== undefined ? { appendSystemPrompt: profile.append_system_prompt } : {}),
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
  /** Seconds left for this step; defaults to `jobTimeoutSeconds`. */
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

/** The slice of the adapter the driver uses. */
export type ClaudeRuntimeAdapterPort = Pick<
  ClaudeCodeRuntimeAdapter,
  "launch" | "observe" | "terminate" | "collectResult" | "usageFor"
>

/** A started Claude Code process of one job. */
export interface ClaudeStepLaunch {
  readonly session: RuntimeSession
  readonly operation: RuntimeOperationContext
  /** Claude Code's own session UUID. */
  readonly runtimeSessionId: string
  readonly timeoutSeconds: number
}

export interface CreateClaudeDriverOptions {
  readonly config: BridgeConfig
  readonly nodeId: string
  readonly adapter?: ClaudeRuntimeAdapterPort
  readonly adapterOptions?: Omit<ClaudeCodeRuntimeAdapterOptions, "nodeId" | "installationId" | "projects" | "launchProfile">
  readonly processTracker?: RuntimeProcessTracker
  readonly pollIntervalMs: number
  readonly launchProfileFor: (request: LaunchAgentRequest) => ClaudeLaunchProfile
}

export function createClaudeDriver(options: CreateClaudeDriverOptions): RuntimeDriver {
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

/** The adapter's polling heartbeat ("still executing"), which says nothing new. */
const HEARTBEAT_DETAIL = "Claude Code executing"

/**
 * What one adapter observation adds to the job's event log, or `undefined`
 * for nothing. Only the adapter's short, already-redacted texts are kept:
 * tool names and counts, lifecycle notes, and the final result summary.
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
