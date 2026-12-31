/**
 * SQLite-backed implementation of `JobEventLog` (ADR 0018, database schema v3).
 *
 * Uses the `job_event_streams` and `job_events` tables inside the shared
 * `SqliteEventStore` database (`<stateDir>/events.sqlite`). Supports one-time
 * idempotent import of legacy `<jobsDir>/<sha256(id)>.events.jsonl` files,
 * renaming imported files to `.imported` without deleting evidence.
 */
import { readdir, readFile, rename } from "node:fs/promises"
import { join } from "node:path"
import type { JobEventRow, SqliteEventStore } from "../orchestration/event-store/index.js"
import {
  BoundedJobEventLog,
  jobEventsFileName,
  parseAnyJobEventLine,
  parseJobEventLine,
  type BoundedJobEventLogOptions,
  type JobEvent,
  type JobEventPage,
  type JobEventType,
  type StoredJobEvents,
} from "./events.js"

export interface SqliteJobEventLogOptions extends BoundedJobEventLogOptions {
  /** Directory containing legacy `<sha256(id)>.events.jsonl` files to import once. */
  readonly legacyJobsDir?: string
}

interface StreamAggregateRow {
  last_seq: number
  total_bytes: number
  closed: number
  updated_at: string
}

export class SqliteJobEventLog extends BoundedJobEventLog {
  private readonly legacyJobsDir?: string
  private readonly checkedLegacyJobs = new Set<string>()

  constructor(
    private readonly store: SqliteEventStore,
    options: SqliteJobEventLogOptions = {},
  ) {
    super(options)
    this.legacyJobsDir = options.legacyJobsDir
  }

  /**
   * Scans `legacyJobsDir` for `*.events.jsonl` files and imports their valid
   * events idempotently into `job_events`, renaming each file to `.imported`.
   */
  async importAllLegacyFiles(): Promise<number> {
    if (this.legacyJobsDir === undefined) return 0
    let entries: string[]
    try {
      entries = await readdir(this.legacyJobsDir)
    } catch (error) {
      if (isEnoent(error)) return 0
      throw error
    }

    let insertedTotal = 0
    for (const name of entries) {
      if (!name.endsWith(".events.jsonl")) continue
      const fullPath = join(this.legacyJobsDir, name)
      let content: string
      try {
        content = await readFile(fullPath, "utf8")
      } catch (error) {
        if (isEnoent(error)) continue
        throw error
      }
      const grouped = new Map<string, JobEvent[]>()
      for (const line of content.split("\n")) {
        const event = parseAnyJobEventLine(line)
        if (event === undefined) continue
        const bucket = grouped.get(event.job_id) ?? []
        bucket.push(event)
        grouped.set(event.job_id, bucket)
      }
      const inserted = this.persistImportedGroups(grouped)
      insertedTotal += inserted
      await rename(fullPath, `${fullPath}.imported`).catch(() => undefined)
      for (const jobId of grouped.keys()) this.checkedLegacyJobs.add(jobId)
    }
    return insertedTotal
  }

  /**
   * Imports `<legacyJobsDir>/<sha256(jobId)>.events.jsonl` once if it exists
   * and has not already been marked imported in `job_event_streams`.
   */
  async importLegacyJobFile(jobId: string): Promise<number> {
    if (this.legacyJobsDir === undefined || this.checkedLegacyJobs.has(jobId)) return 0
    const row = this.store.driver.get<{ imported_jsonl: number }>(
      "SELECT imported_jsonl FROM job_event_streams WHERE job_id = ?",
      jobId,
    )
    if (row?.imported_jsonl === 1) {
      this.checkedLegacyJobs.add(jobId)
      return 0
    }
    const legacyPath = join(this.legacyJobsDir, jobEventsFileName(jobId))
    let content: string
    try {
      content = await readFile(legacyPath, "utf8")
    } catch (error) {
      if (isEnoent(error)) {
        this.checkedLegacyJobs.add(jobId)
        return 0
      }
      throw error
    }
    const events: JobEvent[] = []
    for (const line of content.split("\n")) {
      const event = parseJobEventLine(line, jobId)
      if (event !== undefined) events.push(event)
    }
    const grouped = new Map<string, JobEvent[]>([[jobId, events]])
    const inserted = this.persistImportedGroups(grouped)
    await rename(legacyPath, `${legacyPath}.imported`).catch(() => undefined)
    this.checkedLegacyJobs.add(jobId)
    return inserted
  }

  override async read(jobId: string, after: number, limit: number): Promise<JobEventPage> {
    await this.importLegacyJobFile(jobId)
    const from = Number.isFinite(after) && after > 0 ? Math.floor(after) : 0
    const count = Math.max(0, Math.floor(limit))
    if (count === 0) return { events: [], next: from }
    const rows = this.store.driver.all<JobEventRow>(
      "SELECT job_id, seq, type, occurred_at, data_json, byte_size FROM job_events WHERE job_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
      jobId,
      from,
      count,
    )
    const events = rows.map(mapEventRow)
    return { events, next: events.at(-1)?.seq ?? from }
  }

  protected async loadEvents(jobId: string): Promise<StoredJobEvents> {
    await this.importLegacyJobFile(jobId)
    const rows = this.store.driver.all<JobEventRow>(
      "SELECT job_id, seq, type, occurred_at, data_json, byte_size FROM job_events WHERE job_id = ? ORDER BY seq ASC",
      jobId,
    )
    let bytes = 0
    const events: JobEvent[] = []
    for (const row of rows) {
      bytes += row.byte_size
      events.push(mapEventRow(row))
    }
    return { events, bytes }
  }

  protected async storeLine(jobId: string, line: string): Promise<void> {
    const event = parseJobEventLine(line.trimEnd(), jobId)
    if (event === undefined) return
    const byteSize = Buffer.byteLength(line, "utf8")
    const dataJson = JSON.stringify(event.data)
    const isClosed = event.type === "truncated" ? 1 : 0
    this.store.driver.transaction(() => {
      const res = this.store.driver.run(
        "INSERT OR IGNORE INTO job_events (job_id, seq, type, occurred_at, data_json, byte_size) VALUES (?, ?, ?, ?, ?, ?)",
        event.job_id,
        event.seq,
        event.type,
        event.at,
        dataJson,
        byteSize,
      )
      if (res.changes > 0) {
        this.store.driver.run(
          `INSERT INTO job_event_streams (job_id, last_seq, total_bytes, closed, imported_jsonl, updated_at)
           VALUES (?, ?, ?, ?, 0, ?)
           ON CONFLICT(job_id) DO UPDATE SET
             last_seq = MAX(last_seq, excluded.last_seq),
             total_bytes = total_bytes + excluded.total_bytes,
             closed = MAX(closed, excluded.closed),
             updated_at = excluded.updated_at`,
          event.job_id,
          event.seq,
          byteSize,
          isClosed,
          event.at,
        )
      }
    })
  }

  private persistImportedGroups(grouped: ReadonlyMap<string, readonly JobEvent[]>): number {
    if (grouped.size === 0) return 0
    const fallbackNow = new Date().toISOString()
    return this.store.driver.transaction(() => {
      let inserted = 0
      for (const [jobId, events] of grouped) {
        for (const event of events) {
          const byteSize = Buffer.byteLength(`${JSON.stringify(event)}\n`, "utf8")
          const res = this.store.driver.run(
            "INSERT OR IGNORE INTO job_events (job_id, seq, type, occurred_at, data_json, byte_size) VALUES (?, ?, ?, ?, ?, ?)",
            event.job_id,
            event.seq,
            event.type,
            event.at,
            JSON.stringify(event.data),
            byteSize,
          )
          inserted += res.changes
        }
        const agg = this.store.driver.get<StreamAggregateRow>(
          `SELECT
             COALESCE(MAX(seq), 0) AS last_seq,
             COALESCE(SUM(byte_size), 0) AS total_bytes,
             COALESCE(MAX(CASE WHEN type = 'truncated' THEN 1 ELSE 0 END), 0) AS closed,
             COALESCE(MAX(occurred_at), ?) AS updated_at
           FROM job_events
           WHERE job_id = ?`,
          fallbackNow,
          jobId,
        )
        const lastSeq = agg?.last_seq ?? 0
        const totalBytes = agg?.total_bytes ?? 0
        const closed = agg?.closed ?? 0
        const updatedAt = agg?.updated_at ?? fallbackNow
        this.store.driver.run(
          `INSERT INTO job_event_streams (job_id, last_seq, total_bytes, closed, imported_jsonl, updated_at)
           VALUES (?, ?, ?, ?, 1, ?)
           ON CONFLICT(job_id) DO UPDATE SET
             last_seq = excluded.last_seq,
             total_bytes = excluded.total_bytes,
             closed = excluded.closed,
             imported_jsonl = 1,
             updated_at = excluded.updated_at`,
          jobId,
          lastSeq,
          totalBytes,
          closed,
          updatedAt,
        )
      }
      return inserted
    })
  }
}

function mapEventRow(row: JobEventRow): JobEvent {
  return {
    job_id: row.job_id,
    seq: row.seq,
    at: row.occurred_at,
    type: row.type as JobEventType,
    data: JSON.parse(row.data_json) as Record<string, unknown>,
  }
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT"
}
