/**
 * Dedicated Codex CLI `RuntimeDriver` implementation (3.3-E2-T5, ADR 0020).
 *
 * Wraps `CodexRuntimeAdapter` (updated for `codex-cli 0.180.0`) behind the
 * unified `JobRunner` interface with fail-closed `profile.codex` mapping,
 * isolated flags (`--ignore-user-config --ignore-rules`), process-group
 * tracking, and lazy JSONL event/result observation.
 */
import { isAbsolute, resolve } from "node:path"
import type { BridgeConfig, ProjectConfig } from "../config/types.js"
import type { JobEventInput } from "../jobs/events.js"
import type { JobRecord } from "../jobs/types.js"
import { digestDispatchEnvelope, digestJson } from "../orchestration/digest.js"
import { contractErrorSchema, type Result } from "../orchestration/errors.js"
import {
  CODEX_SECRET_ENV_KEYS,
  CodexRuntimeAdapter,
  type CodexLaunchProfile,
  type CodexRunUsage,
  type CodexRuntimeAdapterOptions,
} from "./codex-adapter.js"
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
import {
  launchAgentRequestSchema,
  type AgentRuntimeEvent,
  type LaunchAgentRequest,
  type RuntimeOperationContext,
  type RuntimeSession,
} from "./schemas.js"

/** Installation id the driver stamps into every envelope; the adapter uses the same one. */
export const CODEX_INSTALLATION_ID = "installation-codex"

const DEFAULT_POLL_INTERVAL_MS = 1_000
const HEARTBEAT_DETAIL = "Codex CLI executing"

/**
 * Translates a capability profile's explicit `codex` section into
 * `CodexLaunchProfile`. Fails closed when the `codex` section is absent.
 * Never enables `--approve-for-me` on `read-only` sandboxes (Spike 3.3-S2).
 */
export function buildCodexLaunchProfile(config: BridgeConfig, profileName: string): CodexLaunchProfile {
  const profile = capabilityProfile(config, profileName)
  if (profile === undefined) throw new Error(`Unknown capability profile: ${profileName}`)
  const section = profile.codex
  if (section === undefined) {
    throw new Error(`Capability "${profileName}" has no "codex" section; refusing to run unrestricted (ADR 0020).`)
  }
  return {
    sandbox: section.sandbox,
    ...(section.approvals_reviewer !== undefined ? { approvalsReviewer: section.approvals_reviewer } : {}),
    approveForMe: section.sandbox === "read-only" ? false : section.approve_for_me === true,
    ignoreUserConfig: true,
    ignoreRules: true,
  }
}

export function createCodexProjectResolver(
  projects: readonly ProjectConfig[],
  worktrees: ReadonlyMap<string, string> = new Map(),
): CodexRuntimeAdapterOptions["projects"] {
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

export interface CodexLaunchRequestInput {
  readonly config: BridgeConfig
  readonly job: JobRecord
  readonly nodeId: string
  readonly installationId: string
  readonly now: string
  readonly inWorktree?: boolean
  readonly timeoutSeconds?: number
}

export function buildCodexLaunchRequest(input: CodexLaunchRequestInput): LaunchAgentRequest {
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
  const model = project.runtime?.model ?? profile?.model ?? config.runtime.model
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
    runtimeKind: "codex",
    projectPathId: input.inWorktree === true ? worktreePathId(job.id) : projectId,
    prompt: trigger.prompt,
    roleSnapshot: {
      schemaVersion: 1,
      roleId: "aibridge-codex-worker",
      templateVersion: 1,
      projectId,
      name: "AIBridge Codex worker",
      purpose: "Execute one job delegated to this node through /trigger.",
      instructions: [
        `You are running as an AIBridge worker on node "${config.agent_id}", executing job "${job.id}" delegated by "${trigger.source_agent_id}" under capability profile "${trigger.capability}".`,
        "Work only inside the current project directory.",
        ...(job.checkout !== undefined
          ? [`The directory is a detached checkout of repository "${job.checkout.repo}" at commit ${job.checkout.sha} (requested ref "${job.checkout.ref}").`]
          : []),
        "Finish with a concise summary of what you found or changed.",
      ].join("\n"),
      requiredCapabilities: [capability],
      preferredRuntimeKinds: ["codex"],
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

export function formatCodexUsageLine(usage: CodexRunUsage | undefined): string {
  if (usage === undefined) return "[codex] no usage recorded"
  return `[codex] ${[
    `session=${usage.providerSessionId}`,
    usage.inputTokens !== undefined ? `input_tokens=${usage.inputTokens}` : undefined,
    usage.cachedInputTokens !== undefined ? `cached_input_tokens=${usage.cachedInputTokens}` : undefined,
    usage.outputTokens !== undefined ? `output_tokens=${usage.outputTokens}` : undefined,
  ]
    .filter(Boolean)
    .join(" ")}`
}

export function jobEventFromCodexRuntime(event: AgentRuntimeEvent): JobEventInput | undefined {
  switch (event.type) {
    case "lifecycle": {
      const detail = event.detail
      if (detail === undefined || detail === HEARTBEAT_DETAIL) return undefined
      if (event.state === "completed" || event.state === "failed" || event.state === "unknown") return undefined
      const isTool = detail.startsWith("Tool call:") || detail.startsWith("Tool result:")
      return { type: isTool ? "tool" : "message", data: { detail } }
    }
    case "result_available":
      return { type: "result", data: { outcome: event.result.outcome, summary: event.result.summary } }
    case "permission_requested":
      return { type: "tool", data: { detail: `Permission requested: ${event.permission}` } }
  }
}

export type CodexRuntimeAdapterPort = Pick<
  CodexRuntimeAdapter,
  "launch" | "observe" | "interrupt" | "terminate" | "collectResult" | "usageFor"
>

export interface CodexStepLaunch {
  readonly session: RuntimeSession
  readonly operation: RuntimeOperationContext
  readonly runtimeSessionId: string
  readonly timeoutSeconds: number
}

export interface CreateCodexDriverOptions {
  readonly config: BridgeConfig
  readonly nodeId: string
  readonly adapter?: CodexRuntimeAdapterPort
  readonly adapterOptions?: Omit<CodexRuntimeAdapterOptions, "nodeId" | "installationId" | "projects" | "launchProfile">
  readonly processTracker?: RuntimeProcessTracker
  readonly pollIntervalMs?: number
  readonly launchProfileFor?: (request: LaunchAgentRequest) => CodexLaunchProfile
}

export function createCodexDriver(options: CreateCodexDriverOptions): RuntimeDriver {
  const worktrees = new Map<string, string>()
  const launchingDispatches = new Map<string, string>()
  const launchingKnownSecrets = new Map<string, readonly string[]>()
  const sourceEnv = options.adapterOptions?.env ?? process.env
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS

  const defaultLaunchProfileFor = (request: LaunchAgentRequest): CodexLaunchProfile => {
    const capability = request.dispatchEnvelope.requestedCapabilities[0]
    const name = Object.keys(options.config.capability_profiles ?? {}).find(
      (candidate) => toOpaqueId(candidate, "capability") === capability,
    )
    if (name === undefined) throw new Error("The dispatch names no configured capability profile.")
    return buildCodexLaunchProfile(options.config, name)
  }

  const adapter: CodexRuntimeAdapterPort =
    options.adapter ??
    new CodexRuntimeAdapter({
      executablePath: options.config.runtime.executable ?? "codex",
      ...options.adapterOptions,
      nodeId: options.nodeId,
      installationId: CODEX_INSTALLATION_ID,
      projects: createCodexProjectResolver(options.config.projects, worktrees),
      allowedProjectRoots: () => [
        ...options.config.projects.map((project) => resolve(project.path)),
        ...worktrees.values(),
      ],
      knownSecretsFor: (dispatchId) => launchingKnownSecrets.get(dispatchId),
      launchProfile: options.launchProfileFor ?? defaultLaunchProfileFor,
      ...(options.processTracker !== undefined
        ? {
            trackProcess: ({ dispatchId, pid, processGroup }: { dispatchId: string; pid: number; processGroup: boolean }) => {
              const jobId = launchingDispatches.get(dispatchId)
              return jobId === undefined ? undefined : options.processTracker?.track({ jobId, role: "codex", pid, processGroup })
            },
          }
        : {}),
    })

  const buildResult = async (
    step: CodexStepLaunch,
    state: DriverStepState,
    detail: string | undefined,
  ): Promise<DriverStepOutcome> => {
    const usage = adapter.usageFor(step.session.sessionId)
    const collected = await adapter.collectResult(step.session, step.operation)
    const collectedSummary = collected.ok ? collected.value.summary : collected.error.message
    const usageLine = formatCodexUsageLine(usage)

    let summary: string
    switch (state) {
      case "completed":
      case "failed":
        summary = detail ? `Codex run failed: ${detail}` : collectedSummary
        break
      case "unknown":
        summary = `Codex exited without a verified result. ${collectedSummary}`
        break
      case "timed_out":
        summary = `Codex run exceeded its ${step.timeoutSeconds}s timeout and was terminated.`
        break
    }
    if (!summary.includes("[codex]")) summary = `${summary}\n\n${usageLine}`

    return {
      state,
      summary,
      findings: [],
      usage: {
        ...(usage?.providerSessionId !== undefined ? { providerSessionId: usage.providerSessionId } : {}),
        ...(usage?.model !== undefined ? { model: usage.model } : {}),
        permissionDenials: 0,
      },
    }
  }

  return {
    kind: "codex",
    providerSecrets: CODEX_SECRET_ENV_KEYS.map((key) => sourceEnv[key]).filter(
      (value): value is string => typeof value === "string",
    ),
    launchFailureFallbackMessage: "Codex launch failed",
    registerWorktree(pathId: string, worktreePath: string): void {
      worktrees.set(pathId, worktreePath)
    },
    unregisterWorktree(pathId: string): void {
      worktrees.delete(pathId)
    },
    async launch(input: DriverLaunchInput): Promise<DriverRunHandle> {
      const request = buildCodexLaunchRequest({
        config: input.config,
        job: input.job,
        nodeId: options.nodeId,
        installationId: CODEX_INSTALLATION_ID,
        now: new Date(input.clock()).toISOString(),
        inWorktree: input.inWorktree,
        timeoutSeconds: input.timeoutSeconds,
      })
      const dispatchId = request.dispatchEnvelope.dispatchId
      launchingDispatches.set(dispatchId, input.job.id)
      if (input.knownSecrets !== undefined && input.knownSecrets.length > 0) {
        launchingKnownSecrets.set(dispatchId, [...input.knownSecrets])
      }
      let launched: Awaited<ReturnType<CodexRuntimeAdapterPort["launch"]>>
      try {
        launched = await adapter.launch(request)
      } finally {
        launchingDispatches.delete(dispatchId)
        launchingKnownSecrets.delete(dispatchId)
      }
      if (!launched.ok) throw new Error(`Codex launch failed: ${launched.error.message}`)
      const session = launched.value
      const runtimeSessionId = adapter.usageFor(session.sessionId)?.providerSessionId ?? session.sessionId
      const step: CodexStepLaunch = {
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
            const event = jobEventFromCodexRuntime(observed.value)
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
          await input.sleep(Math.min(pollIntervalMs, remaining))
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
              detail = error instanceof Error ? error.message : "Codex monitor failed"
            } finally {
              queue.close()
            }
            try {
              return await buildResult(step, state, detail)
            } catch (error) {
              return {
                state,
                summary: error instanceof Error ? error.message : "Codex result could not be collected",
                findings: [],
              }
            }
          })()
        }
        return runPromise
      }

      const interrupt = async (): Promise<void> => {
        await adapter.interrupt(session, request.operation).catch(() => undefined)
      }
      const terminate = async (): Promise<void> => {
        await adapter.terminate(session, request.operation).catch(() => undefined)
      }

      return {
        get runtimeSessionId() {
          return adapter.usageFor(session.sessionId)?.providerSessionId ?? runtimeSessionId
        },
        metadata: step,
        events(): AsyncIterable<JobEventInput> {
          void ensureStarted()
          return queue
        },
        interrupt,
        terminate,
        result(): Promise<DriverStepOutcome> {
          return ensureStarted()
        },
      }
    },
  }
}
