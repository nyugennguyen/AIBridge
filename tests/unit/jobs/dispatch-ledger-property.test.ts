import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { FileDispatchLedger, type ApplyEventInput, type DispatchStatus } from "../../../src/jobs/dispatch-ledger.js"

const dirs: string[] = []

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aibr-ledger-prop-"))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Deterministic Mulberry32 PRNG (no external dependencies). */
function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function shuffle<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1))
    const tmp = copy[i]!
    copy[i] = copy[j]!
    copy[j] = tmp
  }
  return copy
}

const NON_TERMINAL: readonly DispatchStatus[] = ["accepted", "awaiting_approval", "blocked", "session_created", "running", "reporting"]
const TERMINAL: readonly DispatchStatus[] = ["completed", "failed", "timed_out", "callback_failed", "worker_lost"]
const TERMINAL_SET: ReadonlySet<DispatchStatus> = new Set(TERMINAL)

describe("FileDispatchLedger property invariants (3.3-E4-T4)", () => {
  it("preserves monotonic seq, terminal non-regression ('end once'), idempotency, and read stability across 80 randomized trials", async () => {
    const dir = makeStateDir()
    const ledger = new FileDispatchLedger(dir)
    const TRIALS = 80

    for (let trial = 0; trial < TRIALS; trial += 1) {
      const rng = createRng(0x5eed0000 + trial)
      const jobId = `prop_job_${trial}`
      await ledger.recordDispatch({
        job_id: jobId,
        peer: "worker-a",
        status: "accepted",
        at: "2026-12-26T00:00:00.000Z",
      })

      const stream: ApplyEventInput[] = []
      const count = 4 + Math.floor(rng() * 10)
      for (let seq = 1; seq <= count; seq += 1) {
        const isTerm = rng() < 0.3
        const pool = isTerm ? TERMINAL : NON_TERMINAL
        const status = pool[Math.floor(rng() * pool.length)]!
        const kind =
          status === "awaiting_approval"
            ? "approval_requested"
            : isTerm && rng() < 0.35
              ? "handoff"
              : isTerm
                ? "result"
                : "status_changed"
        const event: ApplyEventInput = {
          job_id: jobId,
          seq,
          status,
          kind,
          occurred_at: `2026-12-26T00:00:${String(seq).padStart(2, "0")}.000Z`,
          ...(kind === "handoff" && status !== "worker_lost"
            ? {
                handoff: {
                  summary: `handoff-${trial}-${seq}`,
                  outcome: status === "completed" || status === "failed" || status === "timed_out" || status === "callback_failed" ? status : "completed",
                },
              }
            : {}),
        }
        stream.push(event)
        // Duplicate some events and inject poll fallback (seq=0) / negative seq noise.
        if (rng() < 0.5) stream.push({ ...event })
        if (rng() < 0.35) {
          stream.push({
            job_id: jobId,
            seq: 0,
            status: pool[Math.floor(rng() * pool.length)]!,
            occurred_at: "2026-12-26T00:01:00.000Z",
          })
        }
        if (rng() < 0.15) {
          stream.push({
            job_id: jobId,
            seq: -1,
            status: "failed",
            occurred_at: "2026-12-26T00:01:01.000Z",
          })
        }
      }

      const shuffled = shuffle(stream, rng)
      let prevSeq = 0
      let lockedTerminal: DispatchStatus | undefined

      for (const ev of shuffled) {
        const before = (await ledger.get(jobId))!
        const result = await ledger.applyEvent(ev)
        const after = (await ledger.get(jobId))!

        // Monotonic last_event_seq.
        expect(after.last_event_seq).toBeGreaterThanOrEqual(prevSeq)
        prevSeq = after.last_event_seq

        // Terminal non-regression ("end once").
        if (lockedTerminal !== undefined) {
          expect(after.last_status).toBe(lockedTerminal)
          // Read flag must never flip back from true to false once terminal.
          if (before.read) {
            expect(after.read).toBe(true)
          }
        } else if (TERMINAL_SET.has(after.last_status)) {
          lockedTerminal = after.last_status
          await ledger.markRead(jobId)
          // Replaying the exact event after reaching terminal and marking read must be a no-op.
          const replay = await ledger.applyEvent(ev)
          expect(replay.applied).toBe(false)
          expect(replay.entry?.read).toBe(true)
          expect(replay.entry?.last_status).toBe(lockedTerminal)
        } else if (result.applied) {
          // Exact duplicate non-terminal event must be idempotent.
          const replay = await ledger.applyEvent(ev)
          if (ev.seq > 0) {
            expect(replay.applied).toBe(false)
            expect(replay.entry?.last_status).toBe(after.last_status)
          }
        }

        // Non-applied event must leave state unchanged (aside from lockedTerminal markRead above).
        if (!result.applied && ev.seq <= 0) {
          expect(after.last_status).toBe(before.last_status)
          expect(after.last_event_seq).toBe(before.last_event_seq)
        }
      }
    }
  })
})
