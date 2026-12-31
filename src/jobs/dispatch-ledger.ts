import { randomUUID } from "node:crypto"
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { z } from "zod"
import { jobHandoffPayloadSchema } from "../config/schemas.js"
import type { JobHandoffPayload, JobPushEventKind } from "../config/types.js"
import { redactSecretsFromText } from "../runtime/sanitizer.js"

export const dispatchStatusSchema = z.enum([
  "received",
  "accepted",
  "awaiting_approval",
  "blocked",
  "session_created",
  "running",
  "reporting",
  "completed",
  "failed",
  "timed_out",
  "callback_failed",
  "worker_lost",
  "unknown",
])
export type DispatchStatus = z.infer<typeof dispatchStatusSchema>

export const dispatchReportSchema = z.object({
  status: z.enum(["completed", "failed", "timed_out", "callback_failed"]),
  summary: z.string(),
  findings: z.array(
    z.object({
      severity: z.enum(["low", "medium", "high", "critical"]),
      title: z.string(),
      details: z.string(),
      reproduction: z.string().optional(),
    }),
  ),
  artifacts: z.array(z.object({ type: z.string(), path: z.string() })),
  started_at: z.string(),
  completed_at: z.string(),
  sha: z.string().optional(),
})
export type DispatchReportSummary = z.infer<typeof dispatchReportSchema>

export const dispatchLedgerEntrySchema = z.object({
  job_id: z.string().min(1),
  peer: z.string().min(1),
  project: z.string().min(1).optional(),
  capability: z.string().min(1).optional(),
  orchestrator_session_id: z.string().min(1).optional(),
  last_status: dispatchStatusSchema,
  last_event_seq: z.number().int().nonnegative(),
  last_event_at: z.string().optional(),
  last_report: dispatchReportSchema.optional(),
  error: z.string().optional(),
  approve_hint: z.string().max(512).optional(),
  last_event_summary: z.string().max(4096).optional(),
  last_handoff: jobHandoffPayloadSchema.optional(),
  read: z.boolean(),
  dispatched_at: z.string(),
  updated_at: z.string(),
})
export type DispatchLedgerEntry = z.infer<typeof dispatchLedgerEntrySchema>

export const dispatchLedgerFileSchema = z.object({
  version: z.literal(1),
  imported_legacy: z.boolean().optional(),
  entries: z.array(dispatchLedgerEntrySchema),
})

export interface DispatchLedgerFilter {
  readonly peer?: string
  readonly unreadOnly?: boolean
  readonly status?: DispatchStatus
  readonly orchestratorSessionId?: string
  readonly limit?: number
}

export interface RecordDispatchInput {
  readonly job_id: string
  readonly peer: string
  readonly project?: string
  readonly capability?: string
  readonly orchestrator_session_id?: string
  readonly status?: DispatchStatus
  readonly at?: string
}

export interface ApplyEventInput {
  readonly job_id: string
  readonly peer?: string
  readonly seq: number
  readonly status?: DispatchStatus
  readonly kind?: JobPushEventKind
  readonly error?: string
  readonly summary?: string
  readonly approve_hint?: string
  readonly handoff?: JobHandoffPayload
  readonly occurred_at?: string
  readonly report?: DispatchReportSummary
}

export interface ApplyEventResult {
  readonly applied: boolean
  readonly mismatch?: boolean
  readonly entry?: DispatchLedgerEntry
}

export interface ApplyReportInput extends DispatchReportSummary {
  readonly job_id: string
  readonly peer: string
}

export interface ApplyReportResult {
  readonly applied: boolean
  readonly mismatch?: boolean
  readonly created?: boolean
  readonly entry: DispatchLedgerEntry
}

export interface DispatchLedger {
  recordDispatch(input: RecordDispatchInput): Promise<DispatchLedgerEntry>
  get(jobId: string): Promise<DispatchLedgerEntry | undefined>
  list(filter?: DispatchLedgerFilter): Promise<DispatchLedgerEntry[]>
  applyEvent(input: ApplyEventInput): Promise<ApplyEventResult>
  applyReport(input: ApplyReportInput): Promise<DispatchLedgerEntry>
  applyReportChecked?(input: ApplyReportInput): Promise<ApplyReportResult>
  markRead(jobId: string): Promise<boolean>
  bindSessionId?(jobId: string, sessionId: string): Promise<boolean>
  markWorkerLost(jobId: string, at?: string): Promise<DispatchLedgerEntry | undefined>
  markWorkerLostTransition(
    jobId: string,
    at?: string,
  ): Promise<{ readonly transitioned: boolean; readonly entry?: DispatchLedgerEntry }>
}

interface LedgerFs {
  readFile(path: string, encoding: "utf8"): Promise<string>
  writeFile(path: string, data: string, options: { encoding: "utf8"; mode: number }): Promise<void>
  rename(oldPath: string, newPath: string): Promise<void>
  unlink(path: string): Promise<void>
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>
}

export interface FileDispatchLedgerOptions {
  readonly filePath?: string
  readonly legacyPath?: string
  readonly now?: () => string
  readonly onUnreadable?: (file: string, reason: string) => void
  readonly fs?: Partial<LedgerFs>
}

const TERMINAL_STATUSES = new Set<DispatchStatus>(["completed", "failed", "timed_out", "callback_failed", "worker_lost"])
const ATTENTION_STATUSES = new Set<DispatchStatus>(["awaiting_approval", ...TERMINAL_STATUSES])
const ERROR_STATUSES = new Set<DispatchStatus>(["blocked", "failed", "timed_out", "callback_failed", "worker_lost"])
const WORKER_LOST_ELIGIBLE_STATUSES = new Set<DispatchStatus>(["accepted", "session_created", "running"])
const MAX_ERROR_CHARS = 2000
const MAX_APPROVE_HINT_CHARS = 512
const MAX_SUMMARY_CHARS = 4096
const LOCK_STALE_MS = 5_000
const LOCK_TIMEOUT_MS = 6_000
const LOCK_RETRY_DELAY_MS = 15

/** Allowed wire format for worker-supplied `approve_hint` values. */
export const APPROVE_HINT_PATTERN = /^aibr approve [A-Za-z0-9._:-]+(?: --profile [a-z0-9-]+)?$/

/** Returns `value` if it strictly matches `APPROVE_HINT_PATTERN` and length bounds; otherwise `undefined`. */
export function sanitizeApproveHint(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined
  if (value.length > MAX_APPROVE_HINT_CHARS) return undefined
  return APPROVE_HINT_PATTERN.test(value) ? value : undefined
}

function sanitizeBoundedText(value: string, maxChars: number): string {
  return redactSecretsFromText(value).slice(0, maxChars)
}

function sanitizeHandoff(handoff: JobHandoffPayload): JobHandoffPayload {
  return {
    summary: sanitizeBoundedText(handoff.summary, MAX_SUMMARY_CHARS),
    outcome: handoff.outcome,
    ...(handoff.sha !== undefined ? { sha: handoff.sha } : {}),
    ...(handoff.findings_count !== undefined ? { findings_count: handoff.findings_count } : {}),
    ...(handoff.artifacts !== undefined
      ? { artifacts: handoff.artifacts.map((a) => ({ type: a.type, path: a.path })) }
      : {}),
  }
}

function sanitizeReport(report: DispatchReportSummary): DispatchReportSummary {
  const summary = sanitizeBoundedText(report.summary, MAX_SUMMARY_CHARS)
  return {
    status: report.status,
    summary,
    findings: report.findings.map((f) => ({
      severity: f.severity,
      title: redactSecretsFromText(f.title),
      details: redactSecretsFromText(f.details),
      ...(f.reproduction !== undefined ? { reproduction: redactSecretsFromText(f.reproduction) } : {}),
    })),
    artifacts: report.artifacts.map((a) => ({ type: a.type, path: a.path })),
    started_at: report.started_at,
    completed_at: report.completed_at,
    ...(report.sha !== undefined ? { sha: report.sha } : {}),
  }
}

export class FileDispatchLedger implements DispatchLedger {
  private readonly filePath: string
  private readonly legacyPath: string
  private readonly now: () => string
  private readonly onUnreadable: (file: string, reason: string) => void
  private readonly fs: LedgerFs
  private readonly useFileLock: boolean
  private readonly entries = new Map<string, DispatchLedgerEntry>()
  private importedLegacy = false
  private legacyChecked = false
  private writeChain: Promise<void> = Promise.resolve()

  constructor(private readonly stateDir: string, options: FileDispatchLedgerOptions = {}) {
    this.filePath = options.filePath ?? join(stateDir, "dispatch-ledger.json")
    this.legacyPath = options.legacyPath ?? join(stateDir, "mcp-jobs.json")
    this.now = options.now ?? (() => new Date().toISOString())
    this.onUnreadable =
      options.onUnreadable ??
      ((file, reason) => {
        process.stderr.write(`aibridge: ignoring unreadable dispatch ledger ${file} (${reason}); kept as ${file}.unreadable\n`)
      })
    this.fs = {
      readFile: options.fs?.readFile ?? readFile,
      writeFile: options.fs?.writeFile ?? writeFile,
      rename: options.fs?.rename ?? rename,
      unlink: options.fs?.unlink ?? unlink,
      mkdir: options.fs?.mkdir ?? mkdir,
    }
    this.useFileLock = options.fs === undefined
  }

  async importLegacyMcpJobs(): Promise<number> {
    return this.enqueue(async () => {
      await this.syncFromDisk(false)
      this.legacyChecked = true
      return this.runLegacyImport()
    })
  }

  async recordDispatch(input: RecordDispatchInput): Promise<DispatchLedgerEntry> {
    return this.enqueue(async () => {
      await this.syncFromDisk()
      const at = input.at ?? this.now()
      const entry: DispatchLedgerEntry = {
        job_id: input.job_id,
        peer: input.peer,
        ...(input.project !== undefined ? { project: input.project } : {}),
        ...(input.capability !== undefined ? { capability: input.capability } : {}),
        ...(input.orchestrator_session_id !== undefined ? { orchestrator_session_id: input.orchestrator_session_id } : {}),
        last_status: input.status ?? "accepted",
        last_event_seq: 0,
        read: false,
        dispatched_at: at,
        updated_at: at,
      }
      await this.commitWith(entry)
      return entry
    })
  }

  async get(jobId: string): Promise<DispatchLedgerEntry | undefined> {
    return this.enqueue(async () => {
      await this.syncFromDisk()
      return this.entries.get(jobId)
    })
  }

  async list(filter: DispatchLedgerFilter = {}): Promise<DispatchLedgerEntry[]> {
    return this.enqueue(async () => {
      await this.syncFromDisk()
      return this.filterEntries(this.entries.values(), filter)
    })
  }

  /**
   * Reads ledger entries from disk without creating directories/files, taking
   * the lockfile, running legacy import, or renaming unreadable files.
   */
  async listReadOnly(filter: DispatchLedgerFilter = {}): Promise<DispatchLedgerEntry[]> {
    try {
      const raw = await this.fs.readFile(this.filePath, "utf8")
      const parsed = dispatchLedgerFileSchema.safeParse(JSON.parse(raw))
      if (!parsed.success) return []
      return this.filterEntries(parsed.data.entries, filter)
    } catch {
      return []
    }
  }

  private filterEntries(source: Iterable<DispatchLedgerEntry>, filter: DispatchLedgerFilter): DispatchLedgerEntry[] {
    let items = [...source]
    if (filter.peer !== undefined) items = items.filter((e) => e.peer === filter.peer)
    if (filter.unreadOnly) items = items.filter((e) => !e.read)
    if (filter.status !== undefined) items = items.filter((e) => e.last_status === filter.status)
    if (filter.orchestratorSessionId !== undefined) {
      items = items.filter((e) => e.orchestrator_session_id === filter.orchestratorSessionId)
    }
    items.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    if (filter.limit !== undefined && filter.limit >= 0) items = items.slice(0, filter.limit)
    return items
  }

  async applyEvent(input: ApplyEventInput): Promise<ApplyEventResult> {
    return this.enqueue(async () => {
      await this.syncFromDisk()
      const existing = this.entries.get(input.job_id)
      if (existing === undefined) return { applied: false }
      if (input.peer !== undefined && existing.peer !== input.peer) {
        return { applied: false, mismatch: true, entry: existing }
      }
      if (input.seq < 0) return { applied: false, entry: existing }
      if (input.seq > 0 && input.seq <= existing.last_event_seq) {
        return { applied: false, entry: existing }
      }
      if (input.seq === 0 && existing.last_event_seq > 0) {
        return { applied: false, entry: existing }
      }
      if (TERMINAL_STATUSES.has(existing.last_status)) {
        if (
          input.kind === "handoff" &&
          input.status === existing.last_status &&
          input.seq > existing.last_event_seq &&
          input.handoff !== undefined
        ) {
          const at = input.occurred_at ?? this.now()
          const updated: DispatchLedgerEntry = {
            ...existing,
            last_event_seq: input.seq,
            last_event_at: at,
            last_handoff: sanitizeHandoff(input.handoff),
            updated_at: at,
          }
          await this.commitWith(updated)
          return { applied: true, entry: updated }
        }
        return { applied: false, entry: existing }
      }
      const at = input.occurred_at ?? this.now()
      const nextStatus = input.status ?? existing.last_status
      const needsAttention = ATTENTION_STATUSES.has(nextStatus)
      const nextError =
        input.error !== undefined
          ? sanitizeBoundedText(input.error, MAX_ERROR_CHARS)
          : ERROR_STATUSES.has(nextStatus)
            ? existing.error
            : undefined
      const approveHint = sanitizeApproveHint(input.approve_hint)
      const { error: _staleError, ...base } = existing
      const updated: DispatchLedgerEntry = {
        ...base,
        last_status: nextStatus,
        last_event_seq: Math.max(existing.last_event_seq, input.seq),
        last_event_at: at,
        ...(nextError !== undefined ? { error: nextError } : {}),
        ...(approveHint !== undefined ? { approve_hint: approveHint } : {}),
        ...(input.summary !== undefined
          ? { last_event_summary: sanitizeBoundedText(input.summary, MAX_SUMMARY_CHARS) }
          : {}),
        ...(input.handoff !== undefined ? { last_handoff: sanitizeHandoff(input.handoff) } : {}),
        ...(input.report !== undefined ? { last_report: sanitizeReport(input.report) } : {}),
        read: needsAttention ? false : existing.read,
        updated_at: at,
      }
      await this.commitWith(updated)
      return { applied: true, entry: updated }
    })
  }

  async applyReportChecked(input: ApplyReportInput): Promise<ApplyReportResult> {
    return this.enqueue(async () => {
      await this.syncFromDisk()
      const at = input.completed_at || this.now()
      const report = sanitizeReport(input)
      const existing = this.entries.get(input.job_id)
      if (existing === undefined) {
        const entry: DispatchLedgerEntry = {
          job_id: input.job_id,
          peer: input.peer,
          last_status: report.status,
          last_event_seq: 0,
          last_report: report,
          read: false,
          dispatched_at: input.started_at || at,
          updated_at: at,
        }
        await this.commitWith(entry)
        return { applied: true, created: true, entry }
      }
      if (existing.peer !== input.peer) {
        return { applied: false, mismatch: true, created: false, entry: existing }
      }
      if (TERMINAL_STATUSES.has(existing.last_status)) {
        if (existing.last_status !== report.status || existing.last_report !== undefined) {
          return { applied: false, created: false, entry: existing }
        }
        const entry: DispatchLedgerEntry = {
          ...existing,
          last_report: report,
          read: false,
          updated_at: at,
        }
        await this.commitWith(entry)
        return { applied: true, created: false, entry }
      }
      const { error: _staleError, ...base } = existing
      const keepError = ERROR_STATUSES.has(report.status) && existing.error !== undefined
      const entry: DispatchLedgerEntry = {
        ...base,
        ...(keepError ? { error: existing.error } : {}),
        last_status: report.status,
        last_report: report,
        read: false,
        updated_at: at,
      }
      await this.commitWith(entry)
      return { applied: true, created: false, entry }
    })
  }

  async applyReport(input: ApplyReportInput): Promise<DispatchLedgerEntry> {
    const result = await this.applyReportChecked(input)
    return result.entry
  }

  async markRead(jobId: string): Promise<boolean> {
    return this.enqueue(async () => {
      await this.syncFromDisk()
      const existing = this.entries.get(jobId)
      if (existing === undefined) return false
      if (existing.read) return true
      await this.commitWith({ ...existing, read: true })
      return true
    })
  }

  /**
   * Bind `orchestrator_session_id` (non-authoritative routing metadata only)
   * when it is currently unset. Returns `true` if updated, `false` otherwise.
   */
  async bindSessionId(jobId: string, sessionId: string): Promise<boolean> {
    return this.enqueue(async () => {
      if (sessionId === "") return false
      await this.syncFromDisk()
      const existing = this.entries.get(jobId)
      if (existing === undefined) return false
      if (existing.orchestrator_session_id !== undefined && existing.orchestrator_session_id !== "") {
        return false
      }
      await this.commitWith({ ...existing, orchestrator_session_id: sessionId })
      return true
    })
  }

  async markWorkerLost(jobId: string, at?: string): Promise<DispatchLedgerEntry | undefined> {
    return this.enqueue(async () => {
      await this.syncFromDisk()
      const existing = this.entries.get(jobId)
      if (existing === undefined) return undefined
      if (TERMINAL_STATUSES.has(existing.last_status)) return existing
      const updated: DispatchLedgerEntry = {
        ...existing,
        last_status: "worker_lost",
        error: "worker lost",
        read: false,
        updated_at: at ?? this.now(),
      }
      await this.commitWith(updated)
      return updated
    })
  }

  async markWorkerLostTransition(
    jobId: string,
    at?: string,
  ): Promise<{ readonly transitioned: boolean; readonly entry?: DispatchLedgerEntry }> {
    return this.enqueue(async () => {
      await this.syncFromDisk()
      const existing = this.entries.get(jobId)
      if (existing === undefined) return { transitioned: false }
      if (!WORKER_LOST_ELIGIBLE_STATUSES.has(existing.last_status)) {
        return { transitioned: false, entry: existing }
      }
      const updated: DispatchLedgerEntry = {
        ...existing,
        last_status: "worker_lost",
        error: "worker lost",
        read: false,
        updated_at: at ?? this.now(),
      }
      await this.commitWith(updated)
      return { transitioned: true, entry: updated }
    })
  }

  private async syncFromDisk(runLegacy = true): Promise<void> {
    try {
      const raw = await this.fs.readFile(this.filePath, "utf8")
      const parsed = dispatchLedgerFileSchema.safeParse(JSON.parse(raw))
      if (!parsed.success) throw parsed.error
      this.entries.clear()
      this.importedLegacy = parsed.data.imported_legacy === true
      for (const entry of parsed.data.entries) this.entries.set(entry.job_id, entry)
    } catch (error) {
      if (isEnoent(error)) {
        this.entries.clear()
      } else if (error instanceof SyntaxError || error instanceof z.ZodError) {
        this.entries.clear()
        const reason =
          error instanceof z.ZodError
            ? (error.issues[0]?.message ?? "invalid ledger schema")
            : error.message
        this.onUnreadable(this.filePath, reason)
        await this.fs.rename(this.filePath, `${this.filePath}.unreadable`).catch(() => undefined)
      } else {
        // Transient I/O error (e.g. EBUSY, EAGAIN, EMFILE): never quarantine or clear state.
        throw error
      }
    }
    if (runLegacy && !this.importedLegacy && !this.legacyChecked) {
      this.legacyChecked = true
      await this.runLegacyImport()
    }
  }

  private async runLegacyImport(): Promise<number> {
    if (this.importedLegacy) return 0
    let raw: string
    try {
      raw = await this.fs.readFile(this.legacyPath, "utf8")
    } catch (error) {
      if (isEnoent(error)) return 0
      this.onUnreadable(this.legacyPath, error instanceof Error ? error.message : String(error))
      return 0
    }
    let added = 0
    const next = new Map(this.entries)
    try {
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item === null || typeof item !== "object") continue
          const rec = item as { job_id?: unknown; target?: unknown; at?: unknown }
          if (typeof rec.job_id !== "string" || rec.job_id === "" || typeof rec.target !== "string" || rec.target === "") continue
          if (next.has(rec.job_id)) continue
          const at = typeof rec.at === "string" && rec.at !== "" ? rec.at : this.now()
          next.set(rec.job_id, {
            job_id: rec.job_id,
            peer: rec.target,
            last_status: "unknown",
            last_event_seq: 0,
            read: true,
            dispatched_at: at,
            updated_at: at,
          })
          added += 1
        }
      }
    } catch (error) {
      this.onUnreadable(this.legacyPath, error instanceof Error ? error.message : String(error))
    }
    await this.persist(next, true)
    this.entries.clear()
    for (const [k, v] of next) this.entries.set(k, v)
    this.importedLegacy = true
    await this.fs.rename(this.legacyPath, `${this.legacyPath}.imported`).catch(() => undefined)
    return added
  }

  private async commitWith(entry: DispatchLedgerEntry): Promise<void> {
    const next = new Map(this.entries)
    next.set(entry.job_id, entry)
    await this.persist(next, this.importedLegacy)
    this.entries.set(entry.job_id, entry)
  }

  private async persist(entries: ReadonlyMap<string, DispatchLedgerEntry>, importedLegacy: boolean): Promise<void> {
    await this.fs.mkdir(this.stateDir, { recursive: true })
    const tmp = join(this.stateDir, `.dispatch-ledger-${process.pid}-${randomUUID()}.tmp`)
    const payload = JSON.stringify({ version: 1, imported_legacy: importedLegacy, entries: [...entries.values()] }, null, 2)
    try {
      await this.fs.writeFile(tmp, `${payload}\n`, { encoding: "utf8", mode: 0o600 })
      await this.fs.rename(tmp, this.filePath)
    } catch (error) {
      await this.fs.unlink(tmp).catch(() => undefined)
      throw error
    }
  }

  private async withFileLock<T>(task: () => Promise<T>): Promise<T> {
    if (!this.useFileLock) return task()
    const lockPath = `${this.filePath}.lock`
    await this.fs.mkdir(dirname(this.filePath), { recursive: true })
    const token = `${process.pid}:${randomUUID()}`
    const deadline = Date.now() + LOCK_TIMEOUT_MS
    let acquired = false

    while (!acquired) {
      try {
        const handle = await open(lockPath, "wx", 0o600)
        try {
          await handle.writeFile(token, "utf8")
        } finally {
          await handle.close()
        }
        acquired = true
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error
        try {
          const info = await stat(lockPath)
          if (Date.now() - info.mtimeMs >= LOCK_STALE_MS) {
            await this.fs.unlink(lockPath).catch(() => undefined)
            continue
          }
        } catch (statError) {
          if (isEnoent(statError)) continue
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out acquiring dispatch ledger lock ${lockPath}`)
        }
        await sleepMs(LOCK_RETRY_DELAY_MS)
      }
    }

    try {
      return await task()
    } finally {
      try {
        const owner = await this.fs.readFile(lockPath, "utf8")
        if (owner === token) {
          await this.fs.unlink(lockPath).catch(() => undefined)
        }
      } catch {
        // Lock was already removed or replaced.
      }
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(() => this.withFileLock(task), () => this.withFileLock(task))
    this.writeChain = run.then(() => undefined, () => undefined)
    return run
  }
}

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined
}

function isEnoent(error: unknown): boolean {
  return errorCode(error) === "ENOENT"
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
