/**
 * OpenCode `RuntimeDriver` implementation (3.3-E2-T8, ADR 0020, Spike 3.3-S3).
 *
 * Runs OpenCode jobs behind the unified `JobRunner` interface with per-job git
 * worktree isolation (`directory = input.cwd`), fail-closed `profile.opencode`
 * policy mapping, mandatory `external_directory` deny rule, SSE tool/message
 * event streaming, `permission.asked` / `permission.v2.asked` handling honoring
 * `operatorApproved` only (never `metadata.plan_status`), usage extraction, and
 * clean abort on cancel/timeout.
 */
import type { BridgeConfig } from "../config/types.js"
import type { JobEventInput } from "../jobs/events.js"
import { StaticPermissionPolicy } from "../opencode/permissions.js"
import type {
  OpencodeClient,
  OpencodeEvent,
  OpencodePermissionRule,
  PermissionDecision,
  PermissionPolicy,
} from "../opencode/types.js"
import {
  AsyncEventQueue,
  type DriverLaunchInput,
  type DriverRunHandle,
  type DriverStepOutcome,
  type RuntimeDriver,
} from "./driver.js"
import { capabilityProfile } from "./job-runner.js"
import { redactSecretsFromText } from "./sanitizer.js"

const DEFAULT_POLL_INTERVAL_MS = 1_000

/** Mandatory deny rule preventing OpenCode sessions from escaping their worktree. */
export const EXTERNAL_DIRECTORY_DENY_RULE: OpencodePermissionRule = Object.freeze({
  permission: "external_directory",
  pattern: "*",
  action: "deny",
})

export interface OpencodeLaunchPolicy {
  readonly permissions: readonly OpencodePermissionRule[]
  readonly tools?: Readonly<Record<string, boolean>>
  readonly agent?: string
  readonly system?: string
  readonly permissionPolicy: PermissionPolicy
}

/**
 * Translates `capability_profiles.<name>.opencode` into session permissions,
 * tool booleans, and runtime SSE permission policy. Fails closed when the
 * profile or its `opencode` section is absent.
 */
export function buildOpencodeLaunchPolicy(config: BridgeConfig, profileName: string): OpencodeLaunchPolicy {
  const profile = capabilityProfile(config, profileName)
  if (profile === undefined) throw new Error(`Unknown capability profile: ${profileName}`)
  const section = profile.opencode
  if (section === undefined) {
    throw new Error(`Capability "${profileName}" has no "opencode" section; refusing to run unrestricted (ADR 0020).`)
  }

  const permissions: OpencodePermissionRule[] = [
    ...(section.permissions ?? []).map((rule) => ({
      permission: rule.permission,
      pattern: rule.pattern,
      action: rule.action,
    })),
    EXTERNAL_DIRECTORY_DENY_RULE,
  ]

  // Build tools boolean map; deny always wins over allow.
  const tools: Record<string, boolean> = {}
  for (const name of section.allow_tools ?? []) tools[name] = true
  for (const name of section.deny_tools ?? []) tools[name] = false
  const hasTools = Object.keys(tools).length > 0

  const basePolicy = new StaticPermissionPolicy(config.permissions)
  const deniedTools = new Set(section.deny_tools ?? [])
  const allowedTools = new Set(section.allow_tools ?? [])
  const profileRules = section.permissions ?? []

  const permissionPolicy: PermissionPolicy = {
    decide(tool: string, operatorApproved: boolean): PermissionDecision {
      if (tool === "external_directory") return "reject"
      if (deniedTools.has(tool)) return "reject"
      // Explicit profile rules take precedence; deny wins over ask/allow.
      const matching = profileRules.filter((rule) => rule.permission === tool || rule.permission === "*")
      if (matching.some((rule) => rule.action === "deny")) return "reject"
      if (matching.some((rule) => rule.action === "ask")) return operatorApproved ? "always" : "reject"
      if (matching.some((rule) => rule.action === "allow")) return "always"
      if (allowedTools.has(tool)) return "always"
      return basePolicy.decide(tool, operatorApproved)
    },
  }

  return {
    permissions,
    ...(hasTools ? { tools } : {}),
    ...(section.agent !== undefined ? { agent: section.agent } : {}),
    ...(profile.append_system_prompt !== undefined ? { system: profile.append_system_prompt } : {}),
    permissionPolicy,
  }
}

export interface MappedOpencodeEvent {
  readonly jobEvent?: JobEventInput
  readonly assistantText?: string
  readonly terminalError?: string
  readonly idle?: boolean
  readonly permissionRequest?: {
    readonly permissionId: string
    readonly permission: string
  }
}

function eventSessionId(properties: Record<string, unknown> | undefined): string | undefined {
  if (!properties) return undefined
  if (typeof properties.sessionID === "string") return properties.sessionID
  const part = properties.part as Record<string, unknown> | undefined
  if (typeof part?.sessionID === "string") return part.sessionID
  const info = properties.info as Record<string, unknown> | undefined
  if (typeof info?.sessionID === "string") return info.sessionID
  return undefined
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/**
 * Maps one `@opencode-ai/sdk/v2` SSE event for `sessionId` into normalized
 * job events and lifecycle signals.
 */
export function mapOpencodeSdkEvent(event: OpencodeEvent, sessionId: string): MappedOpencodeEvent {
  const props = event.properties as Record<string, unknown> | undefined
  const target = eventSessionId(props)
  if (target !== undefined && target !== sessionId) return {}

  if (event.type === "message.part.updated") {
    const part = props?.part as Record<string, unknown> | undefined
    if (!part) return {}
    if (part.type === "tool") {
      const tool = redactSecretsFromText(String(part.tool ?? "tool"))
      const state = part.state as Record<string, unknown> | undefined
      const status = typeof state?.status === "string" ? state.status : "unknown"
      const callId = typeof part.callID === "string" ? part.callID : undefined
      const detail = truncate(redactSecretsFromText(`Tool ${tool}: ${status}`), 300)
      return {
        jobEvent: {
          type: "tool",
          data: {
            tool,
            ...(callId !== undefined ? { call_id: callId } : {}),
            status,
            detail,
          },
        },
      }
    }
    if (part.type === "text" && typeof part.text === "string" && part.text.trim() !== "") {
      const cleaned = redactSecretsFromText(part.text)
      return {
        assistantText: cleaned,
        jobEvent: {
          type: "message",
          data: { detail: truncate(cleaned, 500) },
        },
      }
    }
    return {}
  }

  if (event.type === "permission.asked" || event.type === "permission.v2.asked") {
    const permissionId = String(props?.permissionID ?? props?.id ?? "")
    const permission = String(props?.permission ?? "")
    if (!permissionId || !permission) return {}
    return { permissionRequest: { permissionId, permission } }
  }

  if (event.type === "session.error") {
    const errorObj = props?.error as Record<string, unknown> | undefined
    const raw =
      typeof errorObj?.message === "string"
        ? errorObj.message
        : typeof errorObj?.name === "string"
          ? errorObj.name
          : typeof props?.message === "string"
            ? props.message
            : "OpenCode session error"
    return { terminalError: redactSecretsFromText(raw) }
  }

  if (event.type === "session.idle") {
    return { idle: true }
  }

  if (event.type === "session.status") {
    const status = props?.status as { type?: unknown } | undefined
    if (status?.type === "idle") return { idle: true }
  }

  return {}
}

export interface CreateOpencodeDriverOptions {
  readonly client: OpencodeClient
  readonly pollIntervalMs?: number
}

export function createOpencodeDriver(options: CreateOpencodeDriverOptions): RuntimeDriver {
  const { client } = options
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS

  return {
    kind: "opencode",
    launchFailureFallbackMessage: "OpenCode launch failed",
    async launch(input: DriverLaunchInput): Promise<DriverRunHandle> {
      if (!(await client.health())) {
        throw new Error("OpenCode server unhealthy")
      }
      const policy = buildOpencodeLaunchPolicy(input.config, input.job.trigger.capability)
      const { id: sessionId } = await client.createSession(
        `AIBridge job ${input.job.id}`,
        input.cwd,
        {
          permission: policy.permissions,
          ...(policy.agent !== undefined ? { agent: policy.agent } : {}),
        },
      )
      await client.sendPromptAsync(sessionId, input.job.trigger.prompt, input.cwd, {
        ...(policy.system !== undefined ? { system: policy.system } : {}),
        ...(policy.tools !== undefined ? { tools: policy.tools } : {}),
        ...(policy.agent !== undefined ? { agent: policy.agent } : {}),
      })

      const operatorApproved = input.job.approval?.status === "approved"
      const queue = new AsyncEventQueue<JobEventInput>()
      let runPromise: Promise<DriverStepOutcome> | undefined

      let aborted = false
      const abort = async (): Promise<void> => {
        if (aborted) return
        aborted = true
        await client.abortSession(sessionId).catch(() => undefined)
      }

      const ensureStarted = (): Promise<DriverStepOutcome> => {
        if (runPromise !== undefined) return runPromise
        runPromise = new Promise<DriverStepOutcome>((resolveOutcome) => {
          let settled = false
          let lastAssistantText = ""
          let permissionDenials = 0
          let timer: ReturnType<typeof setInterval> | undefined

          const finish = async (outcome: DriverStepOutcome): Promise<void> => {
            if (settled) return
            settled = true
            if (timer !== undefined) clearInterval(timer)
            if (outcome.state === "completed") {
              queue.push({ type: "result", data: { outcome: "succeeded", summary: outcome.summary } })
              const usage = await client.getSessionUsage?.(sessionId).catch(() => undefined)
              queue.close()
              resolveOutcome({
                ...outcome,
                usage: {
                  providerSessionId: sessionId,
                  ...(usage?.cost !== undefined ? { totalCostUsd: usage.cost } : {}),
                  permissionDenials,
                },
              })
              return
            }
            queue.close()
            resolveOutcome(outcome)
          }

          const checkPoll = async (): Promise<void> => {
            if (settled) return
            const stopReason = input.getStopReason()
            if (stopReason !== undefined) {
              await abort()
              await finish({ state: "failed", summary: stopReason, error: stopReason, findings: [] })
              return
            }
            if (input.deadlineMs - input.clock() <= 0) {
              await abort()
              await finish({
                state: "timed_out",
                summary: `OpenCode session exceeded its ${input.timeoutSeconds}s timeout and was aborted.`,
                findings: [],
              })
              return
            }
            try {
              const status = await client.getSessionStatus(sessionId)
              if (status === "idle") {
                await finish({
                  state: "completed",
                  summary: lastAssistantText || "OpenCode session completed.",
                  findings: [],
                })
              }
            } catch {
              // Transient poll error; keep watching SSE stream and next tick.
            }
          }

          timer = setInterval(() => {
            void checkPoll()
          }, pollIntervalMs)
          if (typeof timer.unref === "function") timer.unref()

          void (async () => {
            try {
              const stream = await client.subscribeEvents(input.cwd)
              for await (const raw of stream) {
                if (settled) break
                const stopReason = input.getStopReason()
                if (stopReason !== undefined) {
                  await abort()
                  await finish({ state: "failed", summary: stopReason, error: stopReason, findings: [] })
                  break
                }
                if (input.deadlineMs - input.clock() <= 0) {
                  await abort()
                  await finish({
                    state: "timed_out",
                    summary: `OpenCode session exceeded its ${input.timeoutSeconds}s timeout and was aborted.`,
                    findings: [],
                  })
                  break
                }
                const mapped = mapOpencodeSdkEvent(raw, sessionId)
                if (mapped.assistantText !== undefined) lastAssistantText = mapped.assistantText
                if (mapped.jobEvent !== undefined) queue.push(mapped.jobEvent)
                if (mapped.permissionRequest !== undefined) {
                  const decision = policy.permissionPolicy.decide(mapped.permissionRequest.permission, operatorApproved)
                  if (decision === "reject") permissionDenials += 1
                  await client.replyPermission(sessionId, mapped.permissionRequest.permissionId, decision)
                  queue.push({
                    type: "tool",
                    data: { detail: `Permission ${mapped.permissionRequest.permission}: ${decision}` },
                  })
                }
                if (mapped.terminalError !== undefined) {
                  await finish({ state: "failed", summary: mapped.terminalError, findings: [] })
                  break
                }
                if (mapped.idle) {
                  await finish({
                    state: "completed",
                    summary: lastAssistantText || "OpenCode session completed.",
                    findings: [],
                  })
                  break
                }
              }
            } catch {
              // Stream failed; polling timer drives completion or timeout.
            }
          })()
        })
        return runPromise
      }

      return {
        runtimeSessionId: sessionId,
        events(): AsyncIterable<JobEventInput> {
          void ensureStarted()
          return queue
        },
        interrupt: abort,
        terminate: abort,
        result(): Promise<DriverStepOutcome> {
          return ensureStarted()
        },
      }
    },
  }
}
