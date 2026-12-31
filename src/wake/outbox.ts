import { randomBytes } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname, resolve } from "node:path"
import {
  backoffDelayMs,
  DELIVERY_BACKOFF_MS,
  exceedsMaxAttempts,
  MAX_DELIVERY_BACKOFF_MS,
  MESH_OUTBOX_CLAIM_LEASE_MS,
  MESH_OUTBOX_MAX_ATTEMPTS,
} from "../mesh/outbox/policy.js"
import {
  createSqliteDriver,
  type SqliteDriver,
} from "../orchestration/event-store/sqlite-driver.js"
import type { WakePayload, WakeTriggerKind } from "./payload.js"

export type WakeHarness = "claude" | "antigravity" | "opencode" | "codex" | "unknown"

export type WakeReceipt = Record<string, unknown>

export type WakeOutboxStatus = "pending" | "sending" | "delivered" | "failed"

/** Optional retry policy override for `WakeOutboxStore.fail()`. */
export interface OutboxDeliveryPolicy {
  readonly maxAttempts?: number
  readonly backoffMs?: readonly number[]
  readonly maxBackoffMs?: number
}

export interface WakeOutboxRow {
  readonly wake_id: string
  readonly job_id: string
  readonly peer: string
  readonly trigger_kind: WakeTriggerKind
  readonly harness: WakeHarness
  readonly target_session_id: string | null
  readonly project_dir: string | null
  readonly payload_json: string
  readonly status: WakeOutboxStatus
  readonly attempts: number
  readonly next_attempt_at_ms: number | null
  readonly claim_token: string | null
  readonly claimed_at_ms: number | null
  readonly delivered_at_ms: number | null
  readonly receipt_json: string | null
  readonly last_error: string | null
  readonly created_at_ms: number
  readonly updated_at_ms: number
}

export interface EnqueueWakeInput {
  readonly wakeId: string
  readonly jobId: string
  readonly peer: string
  readonly trigger: WakeTriggerKind
  readonly harness: WakeHarness
  readonly payload: WakePayload
  readonly targetSessionId?: string | null
  readonly projectDir?: string | null
  readonly nowMs?: number
}

export interface EnqueueWakeResult {
  readonly enqueued: boolean
  readonly row: WakeOutboxRow
}

export interface FailWakeOptions {
  readonly terminal?: boolean
  readonly policy?: OutboxDeliveryPolicy
}

const MAX_ERROR_LENGTH = 512

function computeBackoffDelay(attempts: number, policy?: OutboxDeliveryPolicy): number {
  if (policy === undefined) return backoffDelayMs(attempts)
  const table = policy.backoffMs ?? DELIVERY_BACKOFF_MS
  const maxMs = policy.maxBackoffMs ?? MAX_DELIVERY_BACKOFF_MS
  if (table.length === 0) return maxMs
  const index = Math.min(Math.max(attempts - 1, 0), table.length - 1)
  return Math.min(table[index] ?? maxMs, maxMs)
}

function isAttemptsExhausted(attempts: number, policy?: OutboxDeliveryPolicy): boolean {
  if (policy?.maxAttempts !== undefined) return attempts >= policy.maxAttempts
  return exceedsMaxAttempts(attempts)
}

/**
 * Durable SQLite outbox for orchestrator wake notifications with permanent
 * delivery receipts and idempotent `wake_id` deduplication.
 */
export class WakeOutboxStore {
  readonly #driver: SqliteDriver

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(resolve(dbPath)), { recursive: true, mode: 0o700 })
    }
    this.#driver = createSqliteDriver({ path: dbPath, create: true })
    this.ensureSchema()
  }

  private ensureSchema(): void {
    this.#driver.exec(`
      CREATE TABLE IF NOT EXISTS wake_outbox (
        wake_id            TEXT PRIMARY KEY,
        job_id             TEXT NOT NULL,
        peer               TEXT NOT NULL,
        trigger_kind       TEXT NOT NULL CHECK (trigger_kind IN ('awaiting_approval', 'terminal', 'worker_lost')),
        harness            TEXT NOT NULL CHECK (harness IN ('claude', 'antigravity', 'opencode', 'codex', 'unknown')),
        target_session_id  TEXT,
        project_dir        TEXT,
        payload_json       TEXT NOT NULL,
        status             TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'delivered', 'failed')),
        attempts           INTEGER NOT NULL DEFAULT 0,
        next_attempt_at_ms INTEGER,
        claim_token        TEXT,
        claimed_at_ms      INTEGER,
        delivered_at_ms    INTEGER,
        receipt_json       TEXT,
        last_error         TEXT,
        created_at_ms      INTEGER NOT NULL,
        updated_at_ms      INTEGER NOT NULL,
        CHECK (attempts >= 0)
      );
      CREATE INDEX IF NOT EXISTS wake_outbox_claimable
        ON wake_outbox (status, next_attempt_at_ms, created_at_ms);
      CREATE INDEX IF NOT EXISTS wake_outbox_harness_pending
        ON wake_outbox (harness, status, created_at_ms);
    `)
    const columns = this.#driver.all<{ name: string }>("PRAGMA table_info(wake_outbox)")
    if (!columns.some((col) => col.name === "project_dir")) {
      this.#driver.exec("ALTER TABLE wake_outbox ADD COLUMN project_dir TEXT")
    }
  }

  /**
   * Idempotently enqueue a wake notification keyed by `wakeId`.
   * Re-enqueueing an existing `wakeId` (including delivered/failed rows) is a no-op.
   */
  enqueue(input: EnqueueWakeInput): EnqueueWakeResult {
    const nowMs = input.nowMs ?? Date.now()
    const payloadJson = JSON.stringify(input.payload)
    const result = this.#driver.run(
      `INSERT INTO wake_outbox (
        wake_id, job_id, peer, trigger_kind, harness, target_session_id,
        project_dir, payload_json, status, attempts, next_attempt_at_ms,
        created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
      ON CONFLICT(wake_id) DO NOTHING`,
      input.wakeId,
      input.jobId,
      input.peer,
      input.trigger,
      input.harness,
      input.targetSessionId ?? null,
      input.projectDir ?? null,
      payloadJson,
      nowMs,
      nowMs,
      nowMs,
    )
    const row = this.get(input.wakeId)!
    return { enqueued: result.changes > 0, row }
  }

  /**
   * Atomically claim due `pending` rows into `sending`, minting a `claim_token`
   * and incrementing `attempts`.
   */
  claimDue(nowMs: number, limit = 10): readonly WakeOutboxRow[] {
    if (limit <= 0) return []
    const claimToken = randomBytes(16).toString("hex")

    this.#driver.transaction(() => {
      this.#driver.run(
        `UPDATE wake_outbox
         SET status = 'sending',
             claim_token = ?,
             claimed_at_ms = ?,
             attempts = attempts + 1,
             updated_at_ms = ?
         WHERE wake_id IN (
           SELECT wake_id FROM wake_outbox
           WHERE status = 'pending' AND (next_attempt_at_ms IS NULL OR next_attempt_at_ms <= ?)
           ORDER BY created_at_ms ASC, wake_id ASC
           LIMIT ?
         )`,
        claimToken,
        nowMs,
        nowMs,
        nowMs,
        limit,
      )
    })

    return this.#driver.all<WakeOutboxRow>(
      `SELECT * FROM wake_outbox
       WHERE claim_token = ? AND status = 'sending'
       ORDER BY created_at_ms ASC, wake_id ASC`,
      claimToken,
    )
  }

  /**
   * Permanently mark a claimed `sending` row as `delivered` with its receipt.
   * Returns `true` only if the row transitioned from `sending` with `claimToken`.
   */
  acknowledge(wakeId: string, claimToken: string, receipt: WakeReceipt, nowMs: number): boolean {
    const receiptJson = JSON.stringify(receipt)
    const result = this.#driver.run(
      `UPDATE wake_outbox
       SET status = 'delivered',
           claim_token = NULL,
           claimed_at_ms = NULL,
           next_attempt_at_ms = NULL,
           delivered_at_ms = ?,
           receipt_json = ?,
           updated_at_ms = ?
       WHERE wake_id = ? AND claim_token = ? AND status = 'sending'`,
      nowMs,
      receiptJson,
      nowMs,
      wakeId,
      claimToken,
    )
    return result.changes > 0
  }

  /**
   * Mark a `pending` or `sending` row as `delivered` by `wakeId` without a
   * claim token (used for pull-based delivery receipts such as PreInvocation hooks).
   */
  acknowledgeById(wakeId: string, receipt: WakeReceipt, nowMs: number): boolean {
    const receiptJson = JSON.stringify(receipt)
    const result = this.#driver.run(
      `UPDATE wake_outbox
       SET status = 'delivered',
           claim_token = NULL,
           claimed_at_ms = NULL,
           next_attempt_at_ms = NULL,
           delivered_at_ms = ?,
           receipt_json = ?,
           updated_at_ms = ?
       WHERE wake_id = ? AND status IN ('pending', 'sending')`,
      nowMs,
      receiptJson,
      nowMs,
      wakeId,
    )
    return result.changes > 0
  }

  /**
   * Record a delivery failure for a claimed row: returns it to `pending` with
   * exponential backoff, or marks it permanently `failed` when `terminal` is
   * set or `attempts` reaches the configured limit.
   */
  fail(
    wakeId: string,
    claimToken: string,
    error: string,
    nowMs: number,
    options?: FailWakeOptions,
  ): "requeued" | "terminal" | "noop" {
    const message = error.slice(0, MAX_ERROR_LENGTH)

    return this.#driver.transaction(() => {
      const row = this.#driver.get<{ attempts: number }>(
        `SELECT attempts FROM wake_outbox
         WHERE wake_id = ? AND claim_token = ? AND status = 'sending'`,
        wakeId,
        claimToken,
      )
      if (!row) return "noop"

      const terminal = options?.terminal === true || isAttemptsExhausted(row.attempts, options?.policy)
      if (terminal) {
        this.#driver.run(
          `UPDATE wake_outbox
           SET status = 'failed',
               claim_token = NULL,
               claimed_at_ms = NULL,
               next_attempt_at_ms = NULL,
               last_error = ?,
               updated_at_ms = ?
           WHERE wake_id = ? AND claim_token = ? AND status = 'sending'`,
          message,
          nowMs,
          wakeId,
          claimToken,
        )
        return "terminal"
      }

      const nextAttemptAtMs = nowMs + computeBackoffDelay(row.attempts, options?.policy)
      this.#driver.run(
        `UPDATE wake_outbox
         SET status = 'pending',
             claim_token = NULL,
             claimed_at_ms = NULL,
             next_attempt_at_ms = ?,
             last_error = ?,
             updated_at_ms = ?
         WHERE wake_id = ? AND claim_token = ? AND status = 'sending'`,
        nextAttemptAtMs,
        message,
        nowMs,
        wakeId,
        claimToken,
      )
      return "requeued"
    })
  }

  /**
   * Reclaim `sending` rows whose claim lease has expired back to `pending`,
   * preserving `attempts` so repeatedly crashing deliveries eventually terminate.
   */
  recoverStale(nowMs: number, leaseMs = MESH_OUTBOX_CLAIM_LEASE_MS): number {
    const threshold = nowMs - leaseMs
    const result = this.#driver.run(
      `UPDATE wake_outbox
       SET status = 'pending',
           claim_token = NULL,
           claimed_at_ms = NULL,
           next_attempt_at_ms = ?,
           updated_at_ms = ?
       WHERE status = 'sending' AND claimed_at_ms IS NOT NULL AND claimed_at_ms <= ?`,
      nowMs,
      nowMs,
      threshold,
    )
    return result.changes
  }

  listPendingForHarness(harness: WakeHarness, limit = 50): readonly WakeOutboxRow[] {
    if (limit <= 0) return []
    return this.#driver.all<WakeOutboxRow>(
      `SELECT * FROM wake_outbox
       WHERE harness = ? AND status = 'pending'
       ORDER BY created_at_ms ASC, wake_id ASC
       LIMIT ?`,
      harness,
      limit,
    )
  }

  get(wakeId: string): WakeOutboxRow | null {
    return this.#driver.get<WakeOutboxRow>(
      "SELECT * FROM wake_outbox WHERE wake_id = ?",
      wakeId,
    ) ?? null
  }

  list(): readonly WakeOutboxRow[] {
    return this.#driver.all<WakeOutboxRow>(
      "SELECT * FROM wake_outbox ORDER BY created_at_ms ASC, wake_id ASC",
    )
  }

  close(): void {
    this.#driver.close()
  }
}

export { MESH_OUTBOX_MAX_ATTEMPTS }
