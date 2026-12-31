import { spawn } from "node:child_process"
import { resolve } from "node:path"
import type { BridgeConfig, JobStatusEvent, ReportCallback } from "../config/types.js"
import type { DispatchLedgerEntry, DispatchStatus } from "../jobs/dispatch-ledger.js"
import type { DisplayStateStatus } from "../jobs/display-state.js"
import { SdkOpencodeClientAdapter } from "../opencode/client.js"
import { CODEX_PROVIDER_ENV_KEYS, sanitizeChildProcessEnv } from "../runtime/sanitizer.js"
import {
  listWakeIpcRegistrations,
  sendWakeViaIpc,
  wakeIpcEnvelopeSchema,
  type WakeIpcRegistration,
} from "./ipc.js"
import {
  type OutboxDeliveryPolicy,
  type WakeHarness,
  type WakeOutboxRow,
  type WakeOutboxStore,
} from "./outbox.js"
import {
  buildWakePayload,
  formatWakeNoticeText,
  wakeDedupeKey,
  type WakePayload,
} from "./payload.js"

const DEFAULT_POLL_INTERVAL_MS = 5_000
const WAKE_DELIVERY_TIMEOUT_MS = 10_000
const CODEX_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

const TERMINAL_WAKE_STATUSES = new Set<DispatchStatus>([
  "completed",
  "failed",
  "timed_out",
  "callback_failed",
])

/**
 * Gentle retry policy for Antigravity wakes so rows remain `pending` for the
 * `PreInvocation` hook to pick up and acknowledge without spinning or failing
 * terminally.
 */
const ANTIGRAVITY_DEFER_POLICY: OutboxDeliveryPolicy = {
  backoffMs: [60_000],
  maxBackoffMs: 60_000,
  maxAttempts: 1_000_000,
}

export type WakeLogger = (level: "info" | "warn" | "error", message: string) => void

export interface WakeDispatcherOptions {
  readonly stateDir: string
  readonly config: BridgeConfig
  readonly outbox: WakeOutboxStore
  readonly logger?: WakeLogger
  readonly sendOpencodePrompt?: (sessionId: string, text: string, cwd: string) => Promise<void>
  readonly runCodexResume?: (sessionId: string, text: string, cwd: string) => Promise<void>
  readonly pollIntervalMs?: number
  readonly nowMs?: () => number
}

export interface WakeDispatcher {
  enqueueFromEvent(entry: DispatchLedgerEntry, event: JobStatusEvent): Promise<void>
  enqueueFromReport(entry: DispatchLedgerEntry, report: ReportCallback): Promise<void>
  enqueueFromWorkerLost(entry: DispatchLedgerEntry): Promise<void>
  flushDue(): Promise<void>
  start(): () => void
}

/**
 * Resolve the configured orchestrator harness for a project directory by
 * matching its resolved filesystem path against `config.projects`.
 */
export function resolveHarnessForProject(config: BridgeConfig, projectDir?: string): WakeHarness {
  if (!projectDir) return "unknown"
  const target = resolve(projectDir)
  const matched = config.projects.find((project) => resolve(project.path) === target)
  return matched?.orchestrator?.kind ?? "unknown"
}

function findProjectForEntry(config: BridgeConfig, entryProject?: string) {
  if (!entryProject) return undefined
  const byId = config.projects.find((project) => project.id === entryProject)
  if (byId !== undefined) return byId
  const target = resolve(entryProject)
  return config.projects.find((project) => resolve(project.path) === target)
}

function resolveHarnessForEntry(config: BridgeConfig, entry: DispatchLedgerEntry): WakeHarness {
  const matched = findProjectForEntry(config, entry.project)
  if (matched !== undefined) return matched.orchestrator?.kind ?? "unknown"
  return resolveHarnessForProject(config, entry.project)
}

function resolveProjectDirForEntry(config: BridgeConfig, entry: DispatchLedgerEntry): string | undefined {
  const matched = findProjectForEntry(config, entry.project)
  if (matched !== undefined) return matched.path
  return entry.project
}

function pickClaudeRegistration(
  registrations: readonly WakeIpcRegistration[],
  sessionId: string | null,
  projectDir?: string,
): WakeIpcRegistration | undefined {
  if (registrations.length === 0) return undefined
  if (sessionId !== null && sessionId !== "") {
    const bySession = registrations.find((reg) => reg.session_id === sessionId)
    if (bySession !== undefined) return bySession
  }
  if (projectDir !== undefined && projectDir !== "") {
    const target = resolve(projectDir)
    const byCwd = registrations.find((reg) => resolve(reg.cwd) === target)
    if (byCwd !== undefined) return byCwd
  }
  if (registrations.length === 1) return registrations[0]
  return undefined
}

function parseStoredPayload(payloadJson: string): WakePayload | null {
  let raw: unknown
  try {
    raw = JSON.parse(payloadJson)
  } catch {
    return null
  }
  const parsed = wakeIpcEnvelopeSchema.shape.payload.safeParse(raw)
  if (!parsed.success) return null
  return parsed.data as WakePayload
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

function isValidCodexSessionId(sessionId: string): boolean {
  return CODEX_SESSION_ID_PATTERN.test(sessionId)
}

function spawnCodexResume(sessionId: string, text: string, cwd: string): Promise<void> {
  if (!isValidCodexSessionId(sessionId)) {
    return Promise.reject(new Error("invalid codex session_id"))
  }
  return new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false
    const child = spawn("codex", ["exec", "resume", "--json", sessionId, text], {
      cwd,
      env: sanitizeChildProcessEnv(process.env, CODEX_PROVIDER_ENV_KEYS),
      stdio: "ignore",
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill("SIGKILL")
      rejectPromise(new Error(`codex exec resume timed out after ${WAKE_DELIVERY_TIMEOUT_MS}ms`))
    }, WAKE_DELIVERY_TIMEOUT_MS)
    timer.unref?.()

    child.once("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectPromise(error)
    })
    child.once("close", (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) {
        resolvePromise()
        return
      }
      rejectPromise(
        new Error(
          signal !== null
            ? `codex exec resume terminated by signal ${signal}`
            : `codex exec resume exited with code ${code ?? "unknown"}`,
        ),
      )
    })
  })
}

/**
 * Create a durable wake dispatcher backed by `WakeOutboxStore`.
 *
 * Enqueues idempotent wake rows for `awaiting_approval`, terminal events,
 * `/report` callbacks, and `worker_lost` transitions, then routes due rows to
 * the target orchestrator harness without blocking bridge routes.
 */
export function createWakeDispatcher(options: WakeDispatcherOptions): WakeDispatcher {
  const nowMs = options.nowMs ?? Date.now
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const jobProjectDirs = new Map<string, string>()

  let inFlight: Promise<void> | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let stopped = false

  const rememberProjectDir = (entry: DispatchLedgerEntry): void => {
    const projectDir = resolveProjectDirForEntry(options.config, entry)
    if (projectDir !== undefined && projectDir !== "") {
      jobProjectDirs.set(entry.job_id, projectDir)
    }
  }

  const sendOpencodePrompt =
    options.sendOpencodePrompt ??
    (async (sessionId: string, text: string, cwd: string): Promise<void> => {
      const baseUrl = options.config.wake?.opencode_base_url ?? options.config.opencode?.base_url
      if (!baseUrl) {
        throw new Error("missing opencode base_url")
      }
      const passwordEnv =
        options.config.wake?.opencode_password_env ??
        options.config.opencode?.password_env ??
        "OPENCODE_SERVER_PASSWORD"
      const client = new SdkOpencodeClientAdapter({
        baseUrl,
        username: options.config.opencode?.username ?? "opencode",
        password: process.env[passwordEnv],
      })
      await withTimeout(client.sendPromptAsync(sessionId, text, cwd), WAKE_DELIVERY_TIMEOUT_MS, "opencode prompt_async")
    })

  const runCodexResume = options.runCodexResume ?? spawnCodexResume

  const deliverRow = async (row: WakeOutboxRow): Promise<void> => {
    const claimToken = row.claim_token
    if (claimToken === null) return

    const payload = parseStoredPayload(row.payload_json)
    if (payload === null) {
      options.outbox.fail(row.wake_id, claimToken, "invalid wake payload json", nowMs(), {
        terminal: true,
      })
      return
    }

    const projectDir = row.project_dir ?? jobProjectDirs.get(row.job_id)
    const cwd = projectDir ?? process.cwd()

    if (row.harness === "claude" || row.harness === "unknown") {
      let registrations: WakeIpcRegistration[]
      try {
        registrations = await listWakeIpcRegistrations(options.stateDir)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        options.outbox.fail(row.wake_id, claimToken, `wake IPC list failed: ${message}`, nowMs())
        return
      }

      const target = pickClaudeRegistration(registrations, row.target_session_id, projectDir)
      if (target === undefined) {
        const reason =
          registrations.length === 0
            ? "no live Claude MCP wake registration"
            : "no matching live Claude MCP wake registration"
        options.outbox.fail(row.wake_id, claimToken, reason, nowMs())
        return
      }

      const result = await sendWakeViaIpc(target, { wake_id: row.wake_id, payload })
      if (result.ok) {
        const deliveredAt = nowMs()
        options.outbox.acknowledge(
          row.wake_id,
          claimToken,
          {
            transport: "claude_mcp_channel",
            mcp_instance_id: target.mcp_instance_id,
            delivered_at: new Date(deliveredAt).toISOString(),
          },
          deliveredAt,
        )
        return
      }

      options.outbox.fail(row.wake_id, claimToken, result.error, nowMs())
      return
    }

    if (row.harness === "antigravity") {
      options.outbox.fail(
        row.wake_id,
        claimToken,
        "deferred to antigravity PreInvocation hook",
        nowMs(),
        { terminal: false, policy: ANTIGRAVITY_DEFER_POLICY },
      )
      return
    }

    if (row.harness === "opencode") {
      const baseUrl = options.config.wake?.opencode_base_url ?? options.config.opencode?.base_url
      const sessionId = row.target_session_id
      if (!sessionId || !baseUrl) {
        const reason = !sessionId ? "missing opencode session_id" : "missing opencode base_url"
        options.outbox.fail(row.wake_id, claimToken, reason, nowMs())
        return
      }

      try {
        await sendOpencodePrompt(sessionId, formatWakeNoticeText(payload), cwd)
        const deliveredAt = nowMs()
        options.outbox.acknowledge(
          row.wake_id,
          claimToken,
          {
            transport: "opencode_prompt_async",
            session_id: sessionId,
            delivered_at: new Date(deliveredAt).toISOString(),
          },
          deliveredAt,
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        options.outbox.fail(row.wake_id, claimToken, message, nowMs())
      }
      return
    }

    if (row.harness === "codex") {
      if (options.config.wake?.codex_resume_enabled !== true) {
        const deliveredAt = nowMs()
        options.outbox.acknowledge(
          row.wake_id,
          claimToken,
          {
            transport: "ledger_only",
            reason: "codex_resume_disabled",
            delivered_at: new Date(deliveredAt).toISOString(),
          },
          deliveredAt,
        )
        return
      }

      const sessionId = row.target_session_id
      if (!sessionId) {
        const deliveredAt = nowMs()
        options.outbox.acknowledge(
          row.wake_id,
          claimToken,
          {
            transport: "ledger_only",
            reason: "missing_codex_session_id",
            delivered_at: new Date(deliveredAt).toISOString(),
          },
          deliveredAt,
        )
        return
      }

      if (!isValidCodexSessionId(sessionId)) {
        options.outbox.fail(row.wake_id, claimToken, "invalid codex session_id", nowMs(), {
          terminal: true,
        })
        return
      }

      try {
        await runCodexResume(sessionId, formatWakeNoticeText(payload), cwd)
        const deliveredAt = nowMs()
        options.outbox.acknowledge(
          row.wake_id,
          claimToken,
          {
            transport: "codex_exec_resume",
            session_id: sessionId,
            delivered_at: new Date(deliveredAt).toISOString(),
          },
          deliveredAt,
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        options.outbox.fail(row.wake_id, claimToken, message, nowMs())
      }
    }
  }

  const flushDue = (): Promise<void> => {
    if (inFlight !== null) return inFlight

    const run = Promise.resolve().then(async () => {
      try {
        options.outbox.recoverStale(nowMs())
        const rows = options.outbox.claimDue(nowMs())
        for (const row of rows) {
          try {
            await deliverRow(row)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            options.logger?.("warn", `wake delivery failed for ${row.wake_id}: ${message}`)
            if (row.claim_token !== null) {
              options.outbox.fail(row.wake_id, row.claim_token, message, nowMs())
            }
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        options.logger?.("warn", `wake flush failed: ${message}`)
      } finally {
        if (inFlight === run) inFlight = null
      }
    })

    inFlight = run
    return run
  }

  const enqueueFromEvent = async (entry: DispatchLedgerEntry, event: JobStatusEvent): Promise<void> => {
    const status = event.status ?? entry.last_status

    let trigger: "awaiting_approval" | "terminal"
    let wakeId: string
    if (status === "awaiting_approval") {
      if (event.kind === "handoff") return
      trigger = "awaiting_approval"
      wakeId = wakeDedupeKey(entry.job_id, "awaiting_approval", event.seq)
    } else if (TERMINAL_WAKE_STATUSES.has(status)) {
      trigger = "terminal"
      wakeId = wakeDedupeKey(entry.job_id, "terminal")
    } else {
      return
    }

    rememberProjectDir(entry)
    const projectDir = resolveProjectDirForEntry(options.config, entry)
    const payload = buildWakePayload({
      jobId: entry.job_id,
      peer: entry.peer,
      status: status as DisplayStateStatus,
      error: event.error ?? entry.error,
      summary: event.summary ?? event.handoff?.summary ?? entry.last_event_summary,
      approveHint: event.approve_hint ?? entry.approve_hint,
    })

    options.outbox.enqueue({
      wakeId,
      jobId: entry.job_id,
      peer: entry.peer,
      trigger,
      harness: resolveHarnessForEntry(options.config, entry),
      payload,
      targetSessionId: entry.orchestrator_session_id ?? null,
      projectDir: projectDir ?? null,
      nowMs: nowMs(),
    })

    void flushDue()
  }

  const enqueueFromReport = async (entry: DispatchLedgerEntry, report: ReportCallback): Promise<void> => {
    if (entry.last_status === "worker_lost") return

    rememberProjectDir(entry)
    const projectDir = resolveProjectDirForEntry(options.config, entry)
    const payload = buildWakePayload({
      jobId: entry.job_id,
      peer: entry.peer,
      status: report.status,
      error: entry.error,
      summary: report.summary || entry.last_event_summary,
      approveHint: entry.approve_hint,
    })

    options.outbox.enqueue({
      wakeId: wakeDedupeKey(entry.job_id, "terminal"),
      jobId: entry.job_id,
      peer: entry.peer,
      trigger: "terminal",
      harness: resolveHarnessForEntry(options.config, entry),
      payload,
      targetSessionId: entry.orchestrator_session_id ?? null,
      projectDir: projectDir ?? null,
      nowMs: nowMs(),
    })

    void flushDue()
  }

  const enqueueFromWorkerLost = async (entry: DispatchLedgerEntry): Promise<void> => {
    rememberProjectDir(entry)
    const projectDir = resolveProjectDirForEntry(options.config, entry)
    const payload = buildWakePayload({
      jobId: entry.job_id,
      peer: entry.peer,
      status: "worker_lost",
      error: entry.error ?? "worker lost",
      summary: entry.last_event_summary,
    })

    options.outbox.enqueue({
      wakeId: wakeDedupeKey(entry.job_id, "worker_lost"),
      jobId: entry.job_id,
      peer: entry.peer,
      trigger: "worker_lost",
      harness: resolveHarnessForEntry(options.config, entry),
      payload,
      targetSessionId: entry.orchestrator_session_id ?? null,
      projectDir: projectDir ?? null,
      nowMs: nowMs(),
    })

    void flushDue()
  }

  const start = (): (() => void) => {
    if (timer !== null) {
      return () => {
        if (stopped) return
        stopped = true
        if (timer !== null) {
          clearInterval(timer)
          timer = null
        }
      }
    }

    stopped = false
    try {
      const recovered = options.outbox.recoverStale(nowMs())
      if (recovered > 0) {
        options.logger?.("info", `recovered ${recovered} stale wake outbox row(s)`)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      options.logger?.("warn", `wake outbox recoverStale failed: ${message}`)
    }

    void flushDue()

    timer = setInterval(() => {
      if (stopped) return
      void flushDue()
    }, pollIntervalMs)
    timer.unref?.()

    return () => {
      if (stopped) return
      stopped = true
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }
  }

  return {
    enqueueFromEvent,
    enqueueFromReport,
    enqueueFromWorkerLost,
    flushDue,
    start,
  }
}
