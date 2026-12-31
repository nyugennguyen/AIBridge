/**
 * Requester-side watchdog that marks silent active dispatches as `worker_lost`.
 *
 * Only active non-terminal statuses (`accepted`, `session_created`, `running`)
 * are eligible. Terminal statuses, `"unknown"`, `"awaiting_approval"`, and
 * `"blocked"` are skipped. Transitions go through
 * `DispatchLedger.markWorkerLostTransition()` so `onWorkerLost` fires at most
 * once per job and never triggers automatic retries.
 */
import type { DispatchLedger, DispatchLedgerEntry, DispatchStatus } from "./dispatch-ledger.js"

/** Default silence threshold before an active dispatch is marked `worker_lost`. */
export const DEFAULT_WORKER_LOST_SECONDS = 300

/** Default interval between watchdog sweeps. */
export const DEFAULT_WATCHDOG_INTERVAL_MS = 30_000

/** Active non-terminal dispatch statuses eligible for `worker_lost` detection. */
export const WORKER_LOST_ELIGIBLE_STATUSES: ReadonlySet<DispatchStatus> = new Set([
  "accepted",
  "session_created",
  "running",
])

export type WatchdogLogger = (level: "info" | "warn" | "error", message: string) => void

export interface SweepWorkerLostOptions {
  readonly ledger: Pick<DispatchLedger, "list" | "markWorkerLostTransition">
  readonly thresholdMs: number
  readonly nowMs?: () => number
  readonly onWorkerLost?: (entry: DispatchLedgerEntry) => Promise<void> | void
  readonly logger?: WatchdogLogger
}

/**
 * Scans the dispatch ledger once and transitions any silent eligible entry to
 * `worker_lost`. Returns the entries newly transitioned by this sweep.
 */
export async function sweepWorkerLost(options: SweepWorkerLostOptions): Promise<DispatchLedgerEntry[]> {
  const nowMs = options.nowMs ?? Date.now
  const entries = await options.ledger.list()
  const marked: DispatchLedgerEntry[] = []

  for (const entry of entries) {
    if (!WORKER_LOST_ELIGIBLE_STATUSES.has(entry.last_status)) continue

    const currentMs = nowMs()
    const parsedEventMs = entry.last_event_at !== undefined ? Date.parse(entry.last_event_at) : Number.NaN
    const parsedDispatchedMs = Date.parse(entry.dispatched_at)
    const rawAnchorMs =
      Number.isFinite(parsedEventMs) && parsedEventMs <= currentMs ? parsedEventMs : parsedDispatchedMs
    if (!Number.isFinite(rawAnchorMs)) continue
    const anchorMs = Math.min(rawAnchorMs, currentMs)
    if (currentMs - anchorMs < options.thresholdMs) continue

    const result = await options.ledger.markWorkerLostTransition(entry.job_id, new Date(currentMs).toISOString())
    if (!result.transitioned || result.entry === undefined) continue

    marked.push(result.entry)
    if (options.onWorkerLost !== undefined) {
      try {
        await options.onWorkerLost(result.entry)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        options.logger?.("warn", `onWorkerLost callback failed for job ${result.entry.job_id}: ${message}`)
      }
    }
  }

  return marked
}

export interface StartWorkerLostWatchdogOptions<THandle = unknown> {
  readonly ledger: Pick<DispatchLedger, "list" | "markWorkerLostTransition">
  readonly thresholdMs?: number
  readonly intervalMs?: number
  readonly nowMs?: () => number
  readonly onWorkerLost?: (entry: DispatchLedgerEntry) => Promise<void> | void
  readonly logger?: WatchdogLogger
  readonly scheduleInterval?: (fn: () => void, ms: number) => THandle
  readonly clearIntervalFn?: (handle: THandle) => void
}

/**
 * Starts a periodic `worker_lost` watchdog with overlap protection.
 * Returns an idempotent stop function.
 */
export function startWorkerLostWatchdog<THandle = unknown>(
  options: StartWorkerLostWatchdogOptions<THandle>,
): () => void {
  const thresholdMs = options.thresholdMs ?? DEFAULT_WORKER_LOST_SECONDS * 1000
  const intervalMs = options.intervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS
  const schedule =
    options.scheduleInterval ??
    ((fn: () => void, ms: number): THandle => {
      const handle = setInterval(fn, ms)
      if (typeof handle === "object" && handle !== null && "unref" in handle && typeof handle.unref === "function") {
        handle.unref()
      }
      return handle as unknown as THandle
    })
  const clear =
    options.clearIntervalFn ??
    ((handle: THandle): void => {
      clearInterval(handle as unknown as ReturnType<typeof setInterval>)
    })

  let inFlight = false
  let stopped = false

  const tick = (): void => {
    if (stopped || inFlight) return
    inFlight = true
    void sweepWorkerLost({
      ledger: options.ledger,
      thresholdMs,
      ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
      ...(options.onWorkerLost !== undefined ? { onWorkerLost: options.onWorkerLost } : {}),
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
    })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        options.logger?.("warn", `worker_lost watchdog sweep failed: ${message}`)
      })
      .finally(() => {
        inFlight = false
      })
  }

  const handle = schedule(tick, intervalMs)

  return () => {
    if (stopped) return
    stopped = true
    clear(handle)
  }
}
