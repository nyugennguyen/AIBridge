import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { FileDispatchLedger } from "../../../src/jobs/dispatch-ledger.js"

const dirs: string[] = []

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aibr-ledger-"))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("FileDispatchLedger", () => {
  it("records, retrieves, filters, and persists dispatches across reloads", async () => {
    const dir = makeStateDir()
    const ledger = new FileDispatchLedger(dir)
    await ledger.recordDispatch({
      job_id: "job_1",
      peer: "worker-a",
      project: "proj",
      capability: "investigate",
      orchestrator_session_id: "sess-1",
      at: "2026-12-25T10:00:00.000Z",
    })
    await ledger.recordDispatch({
      job_id: "job_2",
      peer: "worker-b",
      orchestrator_session_id: "sess-2",
      at: "2026-12-25T11:00:00.000Z",
    })
    await ledger.markRead("job_1")

    const reloaded = new FileDispatchLedger(dir)
    expect((await reloaded.get("job_1"))?.read).toBe(true)
    expect((await reloaded.list()).map((e) => e.job_id)).toEqual(["job_2", "job_1"])
    expect((await reloaded.list({ unreadOnly: true })).map((e) => e.job_id)).toEqual(["job_2"])
    expect((await reloaded.list({ peer: "worker-a" })).map((e) => e.job_id)).toEqual(["job_1"])
    expect((await reloaded.list({ orchestratorSessionId: "sess-1" })).map((e) => e.job_id)).toEqual(["job_1"])
    expect((await reloaded.list({ limit: 1 })).map((e) => e.job_id)).toEqual(["job_2"])
  })

  it("applies events in order, rejects stale/duplicate seq, and marks attention states unread", async () => {
    const dir = makeStateDir()
    const ledger = new FileDispatchLedger(dir)
    await ledger.recordDispatch({ job_id: "job_1", peer: "w1", at: "2026-12-25T10:00:00.000Z" })
    await ledger.markRead("job_1")

    const first = await ledger.applyEvent({ job_id: "job_1", seq: 2, status: "running", occurred_at: "2026-12-25T10:01:00.000Z" })
    expect(first.applied).toBe(true)
    expect(first.entry?.last_event_seq).toBe(2)
    expect(first.entry?.read).toBe(true)

    const dup = await ledger.applyEvent({ job_id: "job_1", seq: 2, status: "failed", occurred_at: "2026-12-25T10:02:00.000Z" })
    expect(dup.applied).toBe(false)
    expect(dup.entry?.last_status).toBe("running")

    const stale = await ledger.applyEvent({ job_id: "job_1", seq: 1, status: "accepted", occurred_at: "2026-12-25T10:03:00.000Z" })
    expect(stale.applied).toBe(false)
    expect(stale.entry?.last_status).toBe("running")

    const approval = await ledger.applyEvent({ job_id: "job_1", seq: 3, status: "awaiting_approval", occurred_at: "2026-12-25T10:04:00.000Z" })
    expect(approval.applied).toBe(true)
    expect(approval.entry?.read).toBe(false)

    await ledger.markRead("job_1")
    const done = await ledger.applyEvent({ job_id: "job_1", seq: 4, status: "completed", occurred_at: "2026-12-25T10:05:00.000Z" })
    expect(done.applied).toBe(true)
    expect(done.entry?.read).toBe(false)

    expect((await ledger.applyEvent({ job_id: "missing", seq: 1, status: "running" })).applied).toBe(false)
  })

  it("applies reports (creating an entry if absent) and redacts secrets", async () => {
    const dir = makeStateDir()
    const ledger = new FileDispatchLedger(dir)
    const entry = await ledger.applyReport({
      job_id: "job_rep",
      peer: "w1",
      status: "completed",
      summary: "ok token=sk-1234567890abcdefghijklmnop",
      findings: [{ severity: "low", title: "t", details: "d", reproduction: "r" }],
      artifacts: [{ type: "log", path: "/tmp/a.log" }],
      started_at: "2026-12-25T10:00:00.000Z",
      completed_at: "2026-12-25T10:01:00.000Z",
      sha: "abc123",
    })
    expect(entry.last_status).toBe("completed")
    expect(entry.read).toBe(false)
    expect(entry.last_report?.summary).not.toContain("sk-1234567890abcdefghijklmnop")
    expect(entry.last_report?.sha).toBe("abc123")
  })

  it("marks non-terminal jobs worker_lost and ignores terminal jobs", async () => {
    const dir = makeStateDir()
    const ledger = new FileDispatchLedger(dir)
    await ledger.recordDispatch({ job_id: "live", peer: "w1", status: "running" })
    await ledger.markRead("live")
    await ledger.recordDispatch({ job_id: "done", peer: "w1", status: "completed" })
    await ledger.markRead("done")

    const lost = await ledger.markWorkerLost("live", "2026-12-25T12:00:00.000Z")
    expect(lost?.last_status).toBe("worker_lost")
    expect(lost?.read).toBe(false)

    const untouched = await ledger.markWorkerLost("done", "2026-12-25T12:00:00.000Z")
    expect(untouched?.last_status).toBe("completed")
    expect(untouched?.read).toBe(true)

    expect(await ledger.markWorkerLost("missing")).toBeUndefined()
  })

  it("writes atomically, preserves prior file on rename failure, and recovers from corrupt ledger", async () => {
    const dir = makeStateDir()
    const filePath = join(dir, "dispatch-ledger.json")
    const ledger = new FileDispatchLedger(dir)
    await ledger.recordDispatch({ job_id: "job_1", peer: "w1", at: "2026-12-25T10:00:00.000Z" })
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([])
    const before = readFileSync(filePath, "utf8")

    const failing = new FileDispatchLedger(dir, {
      fs: {
        rename: async () => {
          throw new Error("simulated rename failure")
        },
      },
    })
    await expect(failing.recordDispatch({ job_id: "job_2", peer: "w1" })).rejects.toThrow("simulated rename failure")
    expect(readFileSync(filePath, "utf8")).toBe(before)
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([])

    writeFileSync(filePath, "{not-json")
    const warnings: string[] = []
    const recovered = new FileDispatchLedger(dir, { onUnreadable: (f, r) => warnings.push(`${f}:${r}`) })
    expect(await recovered.list()).toEqual([])
    expect(warnings.length).toBe(1)
    expect(existsSync(`${filePath}.unreadable`)).toBe(true)
  })

  it("performs one-time legacy mcp-jobs.json import without overwriting existing entries", async () => {
    const dir = makeStateDir()
    const legacyPath = join(dir, "mcp-jobs.json")
    writeFileSync(
      join(dir, "dispatch-ledger.json"),
      JSON.stringify({
        version: 1,
        entries: [
          {
            job_id: "existing",
            peer: "new-peer",
            last_status: "running",
            last_event_seq: 3,
            read: false,
            dispatched_at: "2026-12-25T10:00:00.000Z",
            updated_at: "2026-12-25T10:01:00.000Z",
          },
        ],
      }),
    )
    writeFileSync(
      legacyPath,
      JSON.stringify([
        { job_id: "existing", target: "old-peer", at: "2026-12-24T10:00:00.000Z" },
        { job_id: "legacy_1", target: "worker-x", at: "2026-12-24T11:00:00.000Z" },
      ]),
    )

    const ledger = new FileDispatchLedger(dir)
    const existing = await ledger.get("existing")
    expect(existing?.peer).toBe("new-peer")
    expect(existing?.last_event_seq).toBe(3)
    const imported = await ledger.get("legacy_1")
    expect(imported).toMatchObject({ job_id: "legacy_1", peer: "worker-x", last_status: "unknown", last_event_seq: 0, read: true })
    expect(existsSync(legacyPath)).toBe(false)
    expect(existsSync(`${legacyPath}.imported`)).toBe(true)

    const corruptDir = makeStateDir()
    writeFileSync(join(corruptDir, "mcp-jobs.json"), "not json")
    const corruptWarnings: string[] = []
    const corruptLedger = new FileDispatchLedger(corruptDir, { onUnreadable: (f, r) => corruptWarnings.push(`${f}:${r}`) })
    expect(await corruptLedger.list()).toEqual([])
    expect(corruptWarnings.length).toBe(1)
  })

  it("refreshes from disk so separate instances (aibr mcp and aibr serve) stay in sync", async () => {
    const dir = makeStateDir()
    const mcpLedger = new FileDispatchLedger(dir)
    const serveLedger = new FileDispatchLedger(dir)

    await mcpLedger.recordDispatch({
      job_id: "j1",
      peer: "w1",
      project: "/app",
      capability: "testing",
      orchestrator_session_id: "s1",
      at: "2026-12-26T10:00:00.000Z",
    })
    await serveLedger.applyReport({
      job_id: "j1",
      peer: "w1",
      status: "completed",
      summary: "done",
      findings: [],
      artifacts: [],
      started_at: "2026-12-26T10:00:00.000Z",
      completed_at: "2026-12-26T10:01:00.000Z",
    })

    const observed = await mcpLedger.get("j1")
    expect(observed?.last_status).toBe("completed")
    expect(observed?.last_report?.summary).toBe("done")
    expect(observed?.project).toBe("/app")
    expect(observed?.orchestrator_session_id).toBe("s1")
    expect(observed?.read).toBe(false)

    expect(await mcpLedger.markRead("j1")).toBe(true)
    expect((await serveLedger.get("j1"))?.read).toBe(true)
  })
})
