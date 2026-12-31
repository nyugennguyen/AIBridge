import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { FileDispatchLedger } from "../../../src/jobs/dispatch-ledger.js"
import { runAntigravityPostToolUse, runAntigravityPreInvocation } from "../../../src/wake/antigravity-hook.js"

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "aibr-ag-hook-"))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe("antigravity PreInvocation hook", () => {
  it("returns strict protojson injectSteps with no unknown top-level keys", async () => {
    const dir = await makeTempDir()
    const artifactDir = join(dir, "artifacts")
    const ledgerPath = join(dir, "dispatch-ledger.json")
    const ledger = new FileDispatchLedger(dir, { filePath: ledgerPath })

    await ledger.recordDispatch({
      job_id: "job-1",
      peer: "staging",
      orchestrator_session_id: "conv-1",
      at: "2026-12-31T10:00:00.000Z",
    })
    await ledger.applyReport({
      job_id: "job-1",
      peer: "staging",
      status: "completed",
      summary: "Review complete with zero blockers",
      findings: [],
      artifacts: [],
      started_at: "2026-12-31T10:00:00.000Z",
      completed_at: "2026-12-31T10:05:00.000Z",
    })

    const acked: Array<{ jobId: string; status: string; receipt: Record<string, unknown> }> = []
    const output = await runAntigravityPreInvocation(
      JSON.stringify({
        conversationId: "conv-1",
        invocationNum: 0,
        artifactDirectoryPath: artifactDir,
      }),
      {
        ledgerPath,
        now: () => new Date("2026-12-31T10:06:00.000Z"),
        acknowledgeWake: (jobId, status, receipt) => {
          acked.push({ jobId, status, receipt })
        },
      },
    )

    expect(output).not.toBe("")
    const parsed = JSON.parse(output) as Record<string, any>
    expect(Object.keys(parsed)).toEqual(["injectSteps"])
    expect(Array.isArray(parsed.injectSteps)).toBe(true)
    expect(parsed.injectSteps).toHaveLength(1)
    expect(Object.keys(parsed.injectSteps[0])).toEqual(["systemMessage"])
    expect(Object.keys(parsed.injectSteps[0].systemMessage)).toEqual(["systemMessage"])

    const text = parsed.injectSteps[0].systemMessage.systemMessage as string
    expect(text).toContain("UNTRUSTED")
    expect(text).toContain("bridge_result")
    expect(text).toContain("job=job-1")
    expect(text).toContain("peer=staging")
    expect(text).toContain("status=completed")
    expect(text).toContain("display_state=done")
    expect(text).toContain("Review complete with zero blockers")

    expect(acked).toHaveLength(1)
    expect(acked[0]).toMatchObject({
      jobId: "job-1",
      status: "completed",
      receipt: {
        channel: "antigravity_pre_invocation",
        conversation_id: "conv-1",
        acknowledged_at: "2026-12-31T10:06:00.000Z",
      },
    })
  })

  it("returns empty string on invocationNum !== 0, missing conversationId, or invalid json", async () => {
    const dir = await makeTempDir()
    const ledgerPath = join(dir, "dispatch-ledger.json")
    const ledger = new FileDispatchLedger(dir, { filePath: ledgerPath })
    await ledger.recordDispatch({ job_id: "job-1", peer: "staging", status: "awaiting_approval" })

    expect(await runAntigravityPreInvocation("{bad-json", { ledgerPath })).toBe("")
    expect(
      await runAntigravityPreInvocation(JSON.stringify({ conversationId: "conv-1", invocationNum: 1 }), { ledgerPath }),
    ).toBe("")
    expect(
      await runAntigravityPreInvocation(JSON.stringify({ conversationId: "", invocationNum: 0 }), { ledgerPath }),
    ).toBe("")
    expect(await runAntigravityPreInvocation(JSON.stringify({ invocationNum: 0 }), { ledgerPath })).toBe("")
  })

  it("debounces via .aibr_wake_state.json and prunes keys once jobs are marked read", async () => {
    const dir = await makeTempDir()
    const artifactDir = join(dir, "artifacts")
    const statePath = join(artifactDir, "scratch", ".aibr_wake_state.json")
    const ledgerPath = join(dir, "dispatch-ledger.json")
    const ledger = new FileDispatchLedger(dir, { filePath: ledgerPath })

    await ledger.recordDispatch({ job_id: "job-1", peer: "staging", status: "awaiting_approval" })

    const stdin = JSON.stringify({
      conversationId: "conv-1",
      invocationNum: 0,
      artifactDirectoryPath: artifactDir,
    })

    const first = await runAntigravityPreInvocation(stdin, { ledgerPath })
    expect(first).toContain("job=job-1")
    expect((await stat(statePath)).mode & 0o777).toBe(0o600)

    const second = await runAntigravityPreInvocation(stdin, { ledgerPath })
    expect(second).toBe("")

    const beforePrune = JSON.parse(await readFile(statePath, "utf8")) as { seenKeys: string[] }
    expect(beforePrune.seenKeys).toEqual(["conv-1:job-1:0:awaiting_approval"])

    await ledger.markRead("job-1")
    const third = await runAntigravityPreInvocation(stdin, { ledgerPath })
    expect(third).toBe("")

    const afterPrune = JSON.parse(await readFile(statePath, "utf8")) as { seenKeys: string[] }
    expect(afterPrune.seenKeys).toEqual([])
  })

  it("redacts secrets and caps each wake item line at <= 1 KB", async () => {
    const dir = await makeTempDir()
    const ledgerPath = join(dir, "dispatch-ledger.json")
    const ledger = new FileDispatchLedger(dir, { filePath: ledgerPath })

    const openAiKey = `sk-proj-${"A1b2C3d4".repeat(4)}`
    const ghToken = `ghp_${"x9Y8z7W6".repeat(5)}`
    await ledger.recordDispatch({ job_id: "job-sec", peer: "staging" })
    await ledger.applyReport({
      job_id: "job-sec",
      peer: "staging",
      status: "failed",
      summary: `leaked ${openAiKey} and ${ghToken} ${"detail ".repeat(300)}`,
      findings: [],
      artifacts: [],
      started_at: "2026-12-31T10:00:00.000Z",
      completed_at: "2026-12-31T10:01:00.000Z",
    })

    const output = await runAntigravityPreInvocation(
      JSON.stringify({ conversationId: "conv-sec", invocationNum: 0 }),
      { ledgerPath },
    )
    expect(output).not.toBe("")
    expect(output).not.toContain(openAiKey)
    expect(output).not.toContain(ghToken)
    expect(output).toContain("[REDACTED]")

    const text = (JSON.parse(output) as { injectSteps: [{ systemMessage: { systemMessage: string } }] }).injectSteps[0]
      .systemMessage.systemMessage
    const itemLines = text.split("\n").filter((line) => line.startsWith("- "))
    expect(itemLines).toHaveLength(1)
    expect(Buffer.byteLength(itemLines[0]!, "utf8")).toBeLessThanOrEqual(1024)

    const fallbackState = join(dirname(ledgerPath), "ag-wake-state.json")
    expect((await stat(fallbackState)).mode & 0o777).toBe(0o600)
  })

  it("includes matching and unmatched jobs while excluding foreign conversationId jobs", async () => {
    const dir = await makeTempDir()
    const ledgerPath = join(dir, "dispatch-ledger.json")
    const ledger = new FileDispatchLedger(dir, { filePath: ledgerPath })

    await ledger.recordDispatch({
      job_id: "job-unmatched",
      peer: "staging",
      status: "completed",
      at: "2026-12-31T10:03:00.000Z",
    })
    await ledger.recordDispatch({
      job_id: "job-match",
      peer: "staging",
      orchestrator_session_id: "conv-me",
      status: "failed",
      at: "2026-12-31T10:01:00.000Z",
    })
    await ledger.recordDispatch({
      job_id: "job-foreign",
      peer: "staging",
      orchestrator_session_id: "conv-other",
      status: "timed_out",
      at: "2026-12-31T10:02:00.000Z",
    })

    const output = await runAntigravityPreInvocation(
      JSON.stringify({ conversationId: "conv-me", invocationNum: 0 }),
      { ledgerPath },
    )
    const text = (JSON.parse(output) as { injectSteps: [{ systemMessage: { systemMessage: string } }] }).injectSteps[0]
      .systemMessage.systemMessage

    const matchIdx = text.indexOf("job=job-match")
    const unmatchedIdx = text.indexOf("job=job-unmatched")
    expect(matchIdx).toBeGreaterThan(-1)
    expect(unmatchedIdx).toBeGreaterThan(-1)
    expect(matchIdx).toBeLessThan(unmatchedIdx)
    expect(text).not.toContain("job=job-foreign")
  })
})

describe("antigravity PostToolUse hook", () => {
  it("binds orchestrator_session_id for bridge_dispatch only when unset", async () => {
    const dir = await makeTempDir()
    const ledgerPath = join(dir, "dispatch-ledger.json")
    const ledger = new FileDispatchLedger(dir, { filePath: ledgerPath })

    await ledger.recordDispatch({ job_id: "job-unbound", peer: "staging" })
    await ledger.recordDispatch({
      job_id: "job-bound",
      peer: "staging",
      orchestrator_session_id: "conv-existing",
    })

    const boundRes = await runAntigravityPostToolUse(
      JSON.stringify({
        conversationId: "conv-new",
        toolName: "mcp__aibridge__bridge_dispatch",
        toolOutput: { content: [{ type: "text", text: JSON.stringify({ job_id: "job-unbound", status: "accepted" }) }] },
      }),
      { ledgerPath },
    )
    expect(boundRes).toEqual({ bound: true, jobId: "job-unbound", conversationId: "conv-new" })
    expect((await ledger.get("job-unbound"))?.orchestrator_session_id).toBe("conv-new")

    const alreadyBoundRes = await runAntigravityPostToolUse(
      JSON.stringify({
        conversationId: "conv-new",
        toolName: "bridge_dispatch",
        toolResponse: '{"job_id":"job-bound"}',
      }),
      { ledgerPath },
    )
    expect(alreadyBoundRes).toEqual({ bound: false, jobId: "job-bound", conversationId: "conv-new" })
    expect((await ledger.get("job-bound"))?.orchestrator_session_id).toBe("conv-existing")
  })

  it("uses injected bindSessionId callback and ignores non-dispatch tools", async () => {
    const dir = await makeTempDir()
    const ledgerPath = join(dir, "dispatch-ledger.json")
    const calls: Array<[string, string]> = []

    const ignored = await runAntigravityPostToolUse(
      JSON.stringify({
        conversationId: "conv-1",
        toolName: "bridge_status",
        toolOutput: { job_id: "job-1" },
      }),
      {
        ledgerPath,
        bindSessionId: async (jobId, sessionId) => {
          calls.push([jobId, sessionId])
          return true
        },
      },
    )
    expect(ignored).toEqual({ bound: false })
    expect(calls).toEqual([])

    const handled = await runAntigravityPostToolUse(
      JSON.stringify({
        conversationId: "conv-1",
        toolCall: { name: "aibridge/bridge_dispatch", output: "dispatched job_id=job-99 successfully" },
      }),
      {
        ledgerPath,
        bindSessionId: async (jobId, sessionId) => {
          calls.push([jobId, sessionId])
          return true
        },
      },
    )
    expect(handled).toEqual({ bound: true, jobId: "job-99", conversationId: "conv-1" })
    expect(calls).toEqual([["job-99", "conv-1"]])
  })

  it("PreInvocation is strictly read-only and never creates dirs or renames unreadable ledgers", async () => {
    const dir = await makeTempDir()
    const absentDir = join(dir, "absent")
    const absentLedger = join(absentDir, "dispatch-ledger.json")
    expect(
      await runAntigravityPreInvocation(JSON.stringify({ conversationId: "conv-1", invocationNum: 0 }), {
        ledgerPath: absentLedger,
      }),
    ).toBe("")
    await expect(stat(absentDir)).rejects.toMatchObject({ code: "ENOENT" })

    const corruptLedger = join(dir, "corrupt.json")
    await writeFile(corruptLedger, "{not-json")
    expect(
      await runAntigravityPreInvocation(JSON.stringify({ conversationId: "conv-1", invocationNum: 0 }), {
        ledgerPath: corruptLedger,
      }),
    ).toBe("")
    expect(await readFile(corruptLedger, "utf8")).toBe("{not-json")
    await expect(stat(`${corruptLedger}.unreadable`)).rejects.toMatchObject({ code: "ENOENT" })
  })
})
