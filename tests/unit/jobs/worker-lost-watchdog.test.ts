import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { FileDispatchLedger, type DispatchLedgerEntry } from "../../../src/jobs/dispatch-ledger.js"
import {
  DEFAULT_WATCHDOG_INTERVAL_MS,
  DEFAULT_WORKER_LOST_SECONDS,
  WORKER_LOST_ELIGIBLE_STATUSES,
  startWorkerLostWatchdog,
  sweepWorkerLost,
} from "../../../src/jobs/worker-lost-watchdog.js"

const dirs: string[] = []

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aibr-watchdog-"))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("worker-lost-watchdog (3.3-E4-T7)", () => {
  it("exports expected defaults and eligible statuses", () => {
    expect(DEFAULT_WORKER_LOST_SECONDS).toBe(300)
    expect(DEFAULT_WATCHDOG_INTERVAL_MS).toBe(30_000)
    expect([...WORKER_LOST_ELIGIBLE_STATUSES].sort()).toEqual(["accepted", "running", "session_created"])
  })

  it("enforces exact threshold boundary, resets silence timer on last_event_at, and fires onWorkerLost once", async () => {
    const dir = makeStateDir()
    const ledger = new FileDispatchLedger(dir)
    const t0 = Date.parse("2026-12-26T10:00:00.000Z")
    const thresholdMs = 300_000

    await ledger.recordDispatch({ job_id: "j_silent", peer: "w1", status: "accepted", at: new Date(t0).toISOString() })
    await ledger.recordDispatch({ job_id: "j_active", peer: "w1", status: "accepted", at: new Date(t0).toISOString() })
    await ledger.applyEvent({
      job_id: "j_active",
      seq: 1,
      status: "running",
      occurred_at: new Date(t0 + 120_000).toISOString(),
    })

    const woken: string[] = []

    // Just below threshold (299_999 ms) -> neither marked.
    let clock = t0 + thresholdMs - 1
    expect(
      await sweepWorkerLost({
        ledger,
        thresholdMs,
        nowMs: () => clock,
        onWorkerLost: (e) => {
          woken.push(e.job_id)
        },
      }),
    ).toEqual([])
    expect(woken).toEqual([])

    // Exactly at threshold (300_000 ms) -> j_silent marked; j_active reset by last_event_at at t0+120s.
    clock = t0 + thresholdMs
    const firstSweep = await sweepWorkerLost({
      ledger,
      thresholdMs,
      nowMs: () => clock,
      onWorkerLost: (e) => {
        woken.push(e.job_id)
      },
    })
    expect(firstSweep.map((e) => e.job_id)).toEqual(["j_silent"])
    expect(woken).toEqual(["j_silent"])
    expect((await ledger.get("j_silent"))?.last_status).toBe("worker_lost")
    expect((await ledger.get("j_silent"))?.error).toBe("worker lost")
    expect((await ledger.get("j_active"))?.last_status).toBe("running")

    // Subsequent sweep after j_active crosses threshold -> j_active marked; j_silent NOT woken again.
    clock = t0 + 120_000 + thresholdMs
    const secondSweep = await sweepWorkerLost({
      ledger,
      thresholdMs,
      nowMs: () => clock,
      onWorkerLost: (e) => {
        woken.push(e.job_id)
      },
    })
    expect(secondSweep.map((e) => e.job_id)).toEqual(["j_active"])
    expect(woken).toEqual(["j_silent", "j_active"])

    // Third sweep -> no duplicates, no auto-retry.
    const thirdSweep = await sweepWorkerLost({
      ledger,
      thresholdMs,
      nowMs: () => clock + 600_000,
      onWorkerLost: (e) => {
        woken.push(e.job_id)
      },
    })
    expect(thirdSweep).toEqual([])
    expect(woken).toEqual(["j_silent", "j_active"])
  })

  it("skips awaiting_approval, blocked, unknown, and all terminal statuses", async () => {
    const dir = makeStateDir()
    const ledger = new FileDispatchLedger(dir)
    const oldAt = "2026-12-26T00:00:00.000Z"
    const now = Date.parse("2026-12-26T12:00:00.000Z")
    const skipped = ["awaiting_approval", "blocked", "unknown", "completed", "failed", "timed_out", "callback_failed", "worker_lost"] as const

    for (const status of skipped) {
      await ledger.recordDispatch({ job_id: `skip_${status}`, peer: "w1", status, at: oldAt })
    }
    await ledger.recordDispatch({ job_id: "eligible_sc", peer: "w1", status: "session_created", at: oldAt })

    const marked = await sweepWorkerLost({
      ledger,
      thresholdMs: 60_000,
      nowMs: () => now,
    })
    expect(marked.map((e) => e.job_id)).toEqual(["eligible_sc"])

    for (const status of skipped) {
      expect((await ledger.get(`skip_${status}`))?.last_status).toBe(status)
    }
  })

  it("contains onWorkerLost callback errors and continues sweeping remaining entries", async () => {
    const dir = makeStateDir()
    const ledger = new FileDispatchLedger(dir)
    const oldAt = "2026-12-26T00:00:00.000Z"
    await ledger.recordDispatch({ job_id: "j1", peer: "w1", status: "running", at: oldAt })
    await ledger.recordDispatch({ job_id: "j2", peer: "w1", status: "running", at: oldAt })

    const warnings: string[] = []
    const seen: string[] = []
    const marked = await sweepWorkerLost({
      ledger,
      thresholdMs: 1_000,
      nowMs: () => Date.parse("2026-12-26T01:00:00.000Z"),
      onWorkerLost: async (entry) => {
        seen.push(entry.job_id)
        if (entry.job_id === "j1") throw new Error("wake boom")
      },
      logger: (level, message) => {
        if (level === "warn") warnings.push(message)
      },
    })

    expect(marked.map((e) => e.job_id).sort()).toEqual(["j1", "j2"])
    expect(seen.sort()).toEqual(["j1", "j2"])
    expect(warnings.some((m) => m.includes("j1") && m.includes("wake boom"))).toBe(true)
  })

  it("prevents overlapping sweeps and stops cleanly on stop()", async () => {
    let scheduledFn: (() => void) | undefined
    let cleared = 0
    let listCalls = 0
    let releaseFirstSweep: (() => void) | undefined
    const fakeLedger = {
      list: async (): Promise<DispatchLedgerEntry[]> => {
        listCalls += 1
        if (listCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstSweep = resolve
          })
        }
        return []
      },
      markWorkerLostTransition: async () => ({ transitioned: false }),
    }

    const stop = startWorkerLostWatchdog({
      ledger: fakeLedger,
      thresholdMs: 1_000,
      intervalMs: 100,
      scheduleInterval: (fn) => {
        scheduledFn = fn
        return 42
      },
      clearIntervalFn: (handle) => {
        expect(handle).toBe(42)
        cleared += 1
      },
    })

    expect(scheduledFn).toBeDefined()
    scheduledFn!()
    // Overlap tick while first sweep is in flight must be ignored.
    scheduledFn!()
    expect(listCalls).toBe(1)

    releaseFirstSweep!()
    await Promise.resolve()
    await Promise.resolve()

    // Stop is idempotent and prevents further ticks.
    stop()
    stop()
    expect(cleared).toBe(1)
    scheduledFn!()
    expect(listCalls).toBe(1)
  })

  it("clamps future and malformed last_event_at back to dispatched_at so worker_lost cannot be disabled", async () => {
    const dir = makeStateDir()
    const ledger = new FileDispatchLedger(dir)
    const t0 = Date.parse("2026-12-26T10:00:00.000Z")
    const thresholdMs = 300_000

    await ledger.recordDispatch({ job_id: "j_future", peer: "w1", status: "running", at: new Date(t0).toISOString() })
    await ledger.applyEvent({
      job_id: "j_future",
      seq: 1,
      status: "running",
      occurred_at: "2099-01-01T00:00:00.000Z",
    })

    await ledger.recordDispatch({ job_id: "j_malformed", peer: "w1", status: "running", at: new Date(t0).toISOString() })
    await ledger.applyEvent({
      job_id: "j_malformed",
      seq: 1,
      status: "running",
      occurred_at: "not-a-valid-timestamp",
    })

    const marked = await sweepWorkerLost({
      ledger,
      thresholdMs,
      nowMs: () => t0 + thresholdMs,
    })
    expect(marked.map((e) => e.job_id).sort()).toEqual(["j_future", "j_malformed"])
  })
})
