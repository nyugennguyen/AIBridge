import { afterEach, describe, expect, it } from "vitest"

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { displayStateForStatus, type DisplayState, type DisplayStateStatus } from "../../../src/jobs/display-state.js"
import { bridgeConfigSchema } from "../../../src/config/schemas.js"
import {
  buildWakePayload,
  formatWakeNoticeText,
  WAKE_PAYLOAD_MAX_BYTES,
  wakeDedupeKey,
} from "../../../src/wake/payload.js"
import { WakeOutboxStore } from "../../../src/wake/outbox.js"

const tempDirs: string[] = []

function makeTempDbPath(filename = "wake_outbox.db"): string {
  const dir = mkdtempSync(join(tmpdir(), "aibr-wake-test-"))
  tempDirs.push(dir)
  return join(dir, "nested", filename)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("bridgeConfigSchema wake block", () => {
  it("accepts optional wake configuration fields without requiring them", () => {
    const base = {
      agent_id: "orch-1",
      accept_jobs: false,
      bridge: { host: "127.0.0.1", port: 8787, public_url: "http://127.0.0.1:8787" },
      security: { allowed_sources: [] },
      permissions: { default_response: "reject", allow_tools: [], require_plan_approval_for_tools: [] },
      projects: [],
      agents: [],
      timeouts: { default_job_seconds: 60, callback_retry_attempts: 3 },
      planning: { plan_annotator_enabled: false, require_approval_for: [] },
    }
    expect(bridgeConfigSchema.parse(base).wake).toBeUndefined()
    const withWake = bridgeConfigSchema.parse({
      ...base,
      wake: {
        codex_resume_enabled: true,
        opencode_base_url: "http://127.0.0.1:4096",
        opencode_password_env: "OPENCODE_SERVER_PASSWORD",
      },
    })
    expect(withWake.wake).toEqual({
      codex_resume_enabled: true,
      opencode_base_url: "http://127.0.0.1:4096",
      opencode_password_env: "OPENCODE_SERVER_PASSWORD",
    })
  })
})

describe("displayStateForStatus", () => {
  it("maps all valid DisplayStateStatus values and rejects unknown values", () => {
    const expected: Record<DisplayStateStatus, DisplayState> = {
      received: "working",
      accepted: "working",
      blocked: "working",
      awaiting_approval: "needs_input",
      session_created: "working",
      running: "working",
      reporting: "working",
      completed: "done",
      failed: "failed",
      timed_out: "failed",
      callback_failed: "failed",
      worker_lost: "failed",
    }

    for (const [status, state] of Object.entries(expected)) {
      expect(displayStateForStatus(status)).toBe(state)
    }

    expect(displayStateForStatus("failed", "cancelled by operator")).toBe("stopped")
    expect(displayStateForStatus("unknown")).toBeUndefined()
    expect(displayStateForStatus("bogus_status")).toBeUndefined()
    expect(displayStateForStatus("")).toBeUndefined()
    expect(displayStateForStatus(null)).toBeUndefined()
    expect(displayStateForStatus(undefined)).toBeUndefined()
    expect(displayStateForStatus(42)).toBeUndefined()
  })
})

describe("wakeDedupeKey", () => {
  it("formats deduplication keys for terminal, awaiting_approval, and worker_lost triggers", () => {
    expect(wakeDedupeKey("job-123", "terminal")).toBe("wake:job-123:terminal")
    expect(wakeDedupeKey("job-123", "terminal", 99)).toBe("wake:job-123:terminal")
    expect(wakeDedupeKey("job-123", "awaiting_approval")).toBe("wake:job-123:awaiting_approval:0")
    expect(wakeDedupeKey("job-123", "awaiting_approval", 7)).toBe("wake:job-123:awaiting_approval:7")
    expect(wakeDedupeKey("job-123", "worker_lost")).toBe("wake:job-123:worker_lost")
  })
})

describe("buildWakePayload & formatWakeNoticeText", () => {
  it("redacts OpenAI, GitHub, and Tailscale secrets from summary, error, and approveHint before assembly", () => {
    const openai = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"
    const github = "ghp_0123456789abcdefghijklmnopqrstuvwxyz"
    const tailscale = "tskey-auth-k123456CNTRL-abcdefghijklmnopqrstuvwxyz"

    const fromSummary = buildWakePayload({
      jobId: "job-sec-1",
      peer: "worker-a",
      status: "completed",
      summary: `Done\nwith\t${openai} and ${github}`,
      approveHint: `token=${tailscale}`,
    })
    expect(fromSummary.summary).not.toContain(openai)
    expect(fromSummary.summary).not.toContain(github)
    expect(fromSummary.summary).not.toContain(tailscale)
    expect(fromSummary.summary).toContain("[REDACTED]")
    expect(fromSummary.summary).not.toMatch(/[\r\n\t]/)
    expect(fromSummary.untrusted_worker_output).toBe(true)
    expect(fromSummary.display_state).toBe("done")

    const fromError = buildWakePayload({
      jobId: "job-sec-2",
      peer: "worker-a",
      status: "failed",
      error: `Auth failed: ${openai}`,
    })
    expect(fromError.summary).not.toContain(openai)
    expect(fromError.summary).toContain("[REDACTED]")
    expect(fromError.display_state).toBe("failed")

    const cancelled = buildWakePayload({
      jobId: "job-sec-3",
      peer: "worker-a",
      status: "failed",
      error: `cancelled by operator ${github}`,
    })
    expect(cancelled.display_state).toBe("stopped")
    expect(cancelled.summary).not.toContain(github)

    const validHint = buildWakePayload({
      jobId: "job-hint-1",
      peer: "worker-a",
      status: "awaiting_approval",
      approveHint: "aibr approve job-hint-1 --profile prod-1",
    })
    expect(validHint.summary).toContain("aibr approve job-hint-1 --profile prod-1")

    const evilHint = buildWakePayload({
      jobId: "job-hint-2",
      peer: "worker-a",
      status: "awaiting_approval",
      approveHint: "aibr approve job-hint-2; echo pwned",
    })
    expect(evilHint.summary).not.toContain("echo pwned")
    expect(evilHint.summary).toBe("Job job-hint-2 awaiting_approval")
  })

  it("falls back to Job <jobId> <status> when no summary or error is supplied", () => {
    const payload = buildWakePayload({
      jobId: "job-empty",
      peer: "worker-b",
      status: "worker_lost",
    })
    expect(payload.summary).toBe("Job job-empty worker_lost")
    expect(payload.display_state).toBe("failed")
  })

  it("enforces <= 1024 UTF-8 bytes for long ASCII, multi-byte Unicode, quotes, and oversized jobId/peer", () => {
    const cases = [
      {
        jobId: "job-long",
        peer: "worker-1",
        summary: "x".repeat(4000),
      },
      {
        jobId: "job-unicode",
        peer: "worker-vi",
        summary: "Hoàn thành kiểm tra bảo mật 🚀🔥日本語テスト ".repeat(120),
      },
      {
        jobId: "job-escaped",
        peer: "worker-esc",
        summary: '\\"quoted\\" '.repeat(500),
      },
      {
        jobId: "j".repeat(1500),
        peer: "worker-short",
        summary: "summary",
      },
      {
        jobId: "job-short",
        peer: "p".repeat(1500),
        summary: "summary",
      },
      {
        jobId: "🎉".repeat(500),
        peer: "日本語".repeat(400),
        summary: "long body ".repeat(200),
      },
    ]

    for (const c of cases) {
      const payload = buildWakePayload({
        jobId: c.jobId,
        peer: c.peer,
        status: "completed",
        summary: c.summary,
      })
      const json = JSON.stringify(payload)
      expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(WAKE_PAYLOAD_MAX_BYTES)
      // Ensure no lone UTF-16 surrogates were produced by truncation.
      expect(payload.summary).not.toMatch(LONE_SURROGATE)
      expect(payload.job_id).not.toMatch(LONE_SURROGATE)
      expect(payload.peer).not.toMatch(LONE_SURROGATE)

      const notice = formatWakeNoticeText(payload)
      expect(Buffer.byteLength(notice, "utf8")).toBeLessThanOrEqual(WAKE_PAYLOAD_MAX_BYTES)
      expect(notice).not.toMatch(LONE_SURROGATE)
      expect(notice).toContain("[untrusted worker output]")
      expect(notice).toContain("Call bridge_result for full detail.")
    }
  })

  it("caps formatWakeNoticeText even when given an uncompacted oversized payload", () => {
    const notice = formatWakeNoticeText({
      job_id: "j".repeat(900),
      peer: "p".repeat(900),
      status: "failed",
      display_state: "failed",
      summary: "🚀".repeat(500),
      untrusted_worker_output: true,
    })
    expect(Buffer.byteLength(notice, "utf8")).toBeLessThanOrEqual(WAKE_PAYLOAD_MAX_BYTES)
    expect(notice).not.toMatch(LONE_SURROGATE)
    expect(notice).toContain("[untrusted worker output]")
  })
})

describe("WakeOutboxStore", () => {
  it("enqueues idempotently, claims due rows atomically, and persists receipts on acknowledge", () => {
    const store = new WakeOutboxStore(":memory:")
    try {
      const payload = buildWakePayload({
        jobId: "job-1",
        peer: "worker-1",
        status: "completed",
        summary: "All checks passed",
      })
      const wakeId = wakeDedupeKey("job-1", "terminal")

      const first = store.enqueue({
        wakeId,
        jobId: "job-1",
        peer: "worker-1",
        trigger: "terminal",
        harness: "claude",
        targetSessionId: "sess-1",
        payload,
        nowMs: 1_000,
      })
      expect(first.enqueued).toBe(true)
      expect(first.row.status).toBe("pending")
      expect(first.row.attempts).toBe(0)

      const duplicate = store.enqueue({
        wakeId,
        jobId: "job-1",
        peer: "worker-1",
        trigger: "terminal",
        harness: "claude",
        payload,
        nowMs: 2_000,
      })
      expect(duplicate.enqueued).toBe(false)
      expect(duplicate.row.created_at_ms).toBe(1_000)

      expect(store.listPendingForHarness("claude")).toHaveLength(1)
      expect(store.listPendingForHarness("codex")).toHaveLength(0)

      const claimed = store.claimDue(1_000, 10)
      expect(claimed).toHaveLength(1)
      expect(claimed[0]!.status).toBe("sending")
      expect(claimed[0]!.attempts).toBe(1)
      expect(claimed[0]!.claim_token).toBeTruthy()
      const token = claimed[0]!.claim_token!

      // Second claim at same time returns nothing.
      expect(store.claimDue(1_000, 10)).toHaveLength(0)

      // Wrong token cannot acknowledge.
      expect(store.acknowledge(wakeId, "wrong-token", { ok: true }, 1_500)).toBe(false)

      // Correct token acknowledges permanently with receipt.
      expect(store.acknowledge(wakeId, token, { transport: "mcp", seq: 1 }, 1_500)).toBe(true)
      const delivered = store.get(wakeId)!
      expect(delivered.status).toBe("delivered")
      expect(delivered.delivered_at_ms).toBe(1_500)
      expect(JSON.parse(delivered.receipt_json!)).toEqual({ transport: "mcp", seq: 1 })
      expect(delivered.claim_token).toBeNull()

      // Duplicate ack returns false.
      expect(store.acknowledge(wakeId, token, { transport: "mcp" }, 1_600)).toBe(false)
    } finally {
      store.close()
    }
  })

  it("supports acknowledgeById for pending and sending rows only", () => {
    const store = new WakeOutboxStore(":memory:")
    try {
      const payload = buildWakePayload({ jobId: "job-ag", peer: "w1", status: "awaiting_approval" })
      const wakePending = wakeDedupeKey("job-ag", "awaiting_approval", 2)
      const wakeSending = wakeDedupeKey("job-ag", "awaiting_approval", 3)

      store.enqueue({
        wakeId: wakePending,
        jobId: "job-ag",
        peer: "w1",
        trigger: "awaiting_approval",
        harness: "antigravity",
        payload,
        nowMs: 100,
      })
      store.enqueue({
        wakeId: wakeSending,
        jobId: "job-ag",
        peer: "w1",
        trigger: "awaiting_approval",
        harness: "antigravity",
        payload,
        nowMs: 101,
      })

      expect(store.acknowledgeById(wakePending, { hook: "PreInvocation" }, 200)).toBe(true)
      expect(store.acknowledgeById(wakePending, { hook: "PreInvocation" }, 201)).toBe(false)

      const claimed = store.claimDue(150, 5)
      expect(claimed.map((r) => r.wake_id)).toEqual([wakeSending])
      expect(store.acknowledgeById(wakeSending, { hook: "PreInvocation" }, 202)).toBe(true)
      expect(store.get(wakeSending)?.status).toBe("delivered")
      expect(store.acknowledgeById("missing", { hook: "PreInvocation" }, 203)).toBe(false)
    } finally {
      store.close()
    }
  })

  it("backs off on retry, terminates on exhausted attempts or terminal option, and ignores wrong claimToken", () => {
    const store = new WakeOutboxStore(":memory:")
    try {
      const payload = buildWakePayload({ jobId: "job-retry", peer: "w1", status: "failed", error: "boom" })
      const wakeId = wakeDedupeKey("job-retry", "terminal")

      store.enqueue({
        wakeId,
        jobId: "job-retry",
        peer: "w1",
        trigger: "terminal",
        harness: "opencode",
        payload,
        nowMs: 1_000,
      })

      const [c1] = store.claimDue(1_000, 1)
      expect(store.fail(wakeId, "bad-token", "err", 1_100)).toBe("noop")
      expect(store.fail(wakeId, c1!.claim_token!, "http 502", 1_100, { policy: { maxAttempts: 3, backoffMs: [500, 2_000] } })).toBe("requeued")

      const r1 = store.get(wakeId)!
      expect(r1.status).toBe("pending")
      expect(r1.attempts).toBe(1)
      expect(r1.next_attempt_at_ms).toBe(1_600)
      expect(r1.last_error).toBe("http 502")
      expect(store.claimDue(1_599, 1)).toHaveLength(0)

      const [c2] = store.claimDue(1_600, 1)
      expect(c2!.attempts).toBe(2)
      expect(store.fail(wakeId, c2!.claim_token!, "http 503", 1_700, { policy: { maxAttempts: 3, backoffMs: [500, 2_000] } })).toBe("requeued")
      expect(store.get(wakeId)!.next_attempt_at_ms).toBe(3_700)

      const [c3] = store.claimDue(3_700, 1)
      expect(c3!.attempts).toBe(3)
      expect(store.fail(wakeId, c3!.claim_token!, "http 504", 3_800, { policy: { maxAttempts: 3, backoffMs: [500, 2_000] } })).toBe("terminal")
      const failed = store.get(wakeId)!
      expect(failed.status).toBe("failed")
      expect(failed.last_error).toBe("http 504")
      expect(failed.next_attempt_at_ms).toBeNull()

      // Explicit terminal option stops immediately on first attempt.
      const wakeTerm = wakeDedupeKey("job-term", "worker_lost")
      store.enqueue({
        wakeId: wakeTerm,
        jobId: "job-term",
        peer: "w1",
        trigger: "worker_lost",
        harness: "codex",
        payload,
        nowMs: 5_000,
      })
      const [ct] = store.claimDue(5_000, 1)
      expect(store.fail(wakeTerm, ct!.claim_token!, "session deleted", 5_100, { terminal: true })).toBe("terminal")
      expect(store.get(wakeTerm)?.status).toBe("failed")
      expect(store.get(wakeTerm)?.attempts).toBe(1)
    } finally {
      store.close()
    }
  })

  it("reclaims stale sending rows via recoverStale while preserving attempts", () => {
    const store = new WakeOutboxStore(":memory:")
    try {
      const payload = buildWakePayload({ jobId: "job-stale", peer: "w1", status: "completed" })
      const wakeId = wakeDedupeKey("job-stale", "terminal")

      store.enqueue({
        wakeId,
        jobId: "job-stale",
        peer: "w1",
        trigger: "terminal",
        harness: "claude",
        payload,
        nowMs: 1_000,
      })

      const [c1] = store.claimDue(1_000, 1)
      expect(c1!.attempts).toBe(1)

      expect(store.recoverStale(30_999, 30_000)).toBe(0)
      expect(store.recoverStale(31_000, 30_000)).toBe(1)

      const recovered = store.get(wakeId)!
      expect(recovered.status).toBe("pending")
      expect(recovered.attempts).toBe(1)
      expect(recovered.claim_token).toBeNull()
      expect(recovered.claimed_at_ms).toBeNull()

      const [c2] = store.claimDue(31_000, 1)
      expect(c2!.attempts).toBe(2)
    } finally {
      store.close()
    }
  })

  it("persists delivered receipts and pending rows across close and reopen", () => {
    const dbPath = makeTempDbPath()
    const deliveredId = wakeDedupeKey("job-delivered", "terminal")
    const pendingId = wakeDedupeKey("job-pending", "terminal")
    const payload = buildWakePayload({ jobId: "job-delivered", peer: "w1", status: "completed" })

    const store1 = new WakeOutboxStore(dbPath)
    store1.enqueue({
      wakeId: deliveredId,
      jobId: "job-delivered",
      peer: "w1",
      trigger: "terminal",
      harness: "claude",
      payload,
      nowMs: 1_000,
    })
    store1.enqueue({
      wakeId: pendingId,
      jobId: "job-pending",
      peer: "w1",
      trigger: "terminal",
      harness: "claude",
      payload: buildWakePayload({ jobId: "job-pending", peer: "w1", status: "completed" }),
      nowMs: 2_000,
    })

    const [claimed1] = store1.claimDue(1_000, 1)
    expect(claimed1!.wake_id).toBe(deliveredId)
    expect(store1.acknowledge(deliveredId, claimed1!.claim_token!, { delivered: true }, 1_100)).toBe(true)
    store1.close()

    const store2 = new WakeOutboxStore(dbPath)
    try {
      // Delivered row never re-enqueues or re-claims after restart.
      const reenqueue = store2.enqueue({
        wakeId: deliveredId,
        jobId: "job-delivered",
        peer: "w1",
        trigger: "terminal",
        harness: "claude",
        payload,
        nowMs: 3_000,
      })
      expect(reenqueue.enqueued).toBe(false)
      expect(reenqueue.row.status).toBe("delivered")

      // Pending row survives restart and delivers once.
      const claimed2 = store2.claimDue(3_000, 10)
      expect(claimed2.map((r) => r.wake_id)).toEqual([pendingId])
      expect(store2.acknowledge(pendingId, claimed2[0]!.claim_token!, { delivered: true, afterRestart: true }, 3_100)).toBe(true)
      expect(store2.claimDue(4_000, 10)).toHaveLength(0)
      expect(store2.list()).toHaveLength(2)
    } finally {
      store2.close()
    }
  })

  it("persists project_dir across restart and migrates legacy tables lacking project_dir", async () => {
    const dbPath = makeTempDbPath("project_dir.db")
    const store1 = new WakeOutboxStore(dbPath)
    store1.enqueue({
      wakeId: wakeDedupeKey("job-pd", "terminal"),
      jobId: "job-pd",
      peer: "w1",
      trigger: "terminal",
      harness: "claude",
      projectDir: "/srv/workspace/proj",
      payload: buildWakePayload({ jobId: "job-pd", peer: "w1", status: "completed" }),
      nowMs: 1_000,
    })
    store1.close()

    const store2 = new WakeOutboxStore(dbPath)
    try {
      expect(store2.get(wakeDedupeKey("job-pd", "terminal"))?.project_dir).toBe("/srv/workspace/proj")
    } finally {
      store2.close()
    }

    // Legacy table without project_dir column should migrate cleanly.
    const legacyDbPath = makeTempDbPath("legacy_no_project_dir.db")
    const { createSqliteDriver } = await import("../../../src/orchestration/event-store/sqlite-driver.js")
    const raw = createSqliteDriver({ path: legacyDbPath, create: true })
    raw.exec(`
      CREATE TABLE wake_outbox (
        wake_id            TEXT PRIMARY KEY,
        job_id             TEXT NOT NULL,
        peer               TEXT NOT NULL,
        trigger_kind       TEXT NOT NULL CHECK (trigger_kind IN ('awaiting_approval', 'terminal', 'worker_lost')),
        harness            TEXT NOT NULL CHECK (harness IN ('claude', 'antigravity', 'opencode', 'codex', 'unknown')),
        target_session_id  TEXT,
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
        updated_at_ms      INTEGER NOT NULL
      );
    `)
    raw.close()

    const migrated = new WakeOutboxStore(legacyDbPath)
    try {
      migrated.enqueue({
        wakeId: wakeDedupeKey("job-mig", "terminal"),
        jobId: "job-mig",
        peer: "w1",
        trigger: "terminal",
        harness: "claude",
        projectDir: "/srv/migrated",
        payload: buildWakePayload({ jobId: "job-mig", peer: "w1", status: "completed" }),
        nowMs: 2_000,
      })
      expect(migrated.get(wakeDedupeKey("job-mig", "terminal"))?.project_dir).toBe("/srv/migrated")
    } finally {
      migrated.close()
    }
  })
})
