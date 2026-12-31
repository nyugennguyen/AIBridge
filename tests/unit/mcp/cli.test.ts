import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  parseProfileArg,
  parseSummaryFormat,
  runMcpPostToolUse,
  runMcpPreInvocation,
  runMcpServe,
  runMcpSummary,
  type McpCliDeps,
} from "../../../src/cli/mcp.js"
import { defaultBridgeToolDeps } from "../../../src/mcp/bridge-tools.js"
import { listWakeIpcRegistrations, sendWakeViaIpc } from "../../../src/wake/ipc.js"
import { WakeOutboxStore } from "../../../src/wake/outbox.js"
import { buildWakePayload, wakeDedupeKey } from "../../../src/wake/payload.js"

const HOME = "/home/test"
const config = JSON.stringify({
  agent_id: "dev-main",
  bridge: { host: "127.0.0.1", port: 8787, public_url: "http://dev-main.ts.net:8787" },
  opencode: { base_url: "http://127.0.0.1:4096", server_port: 4096 },
  security: { auth_mode: "bearer-token", allowed_sources: [] },
  permissions: { default_response: "reject", allow_tools: [], require_plan_approval_for_tools: [] },
  projects: [],
  agents: [{ id: "staging", url: "http://staging.ts.net:8787", capabilities: ["investigate"] }],
  timeouts: { default_job_seconds: 900, callback_retry_attempts: 3 },
  planning: { plan_annotator_enabled: false, require_approval_for: [] },
})

function deps(fetchImpl: (url: string) => Response, files: Record<string, string>, input: string[] = []) {
  const out: string[] = []
  const err: string[] = []
  const d: McpCliDeps = {
    tools: {
      fetch: async (url) => fetchImpl(url),
      env: { HOME },
      readFile: async (p) => {
        if (files[p] === undefined) throw new Error("ENOENT")
        return files[p]
      },
      listProfileDirs: async () => ["dev"],
      writeFile: async () => {},
      uuid: () => "u",
      now: () => 0,
      sleep: async () => {},
    },
    input: (async function* () {
      yield* input
    })(),
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
  }
  return { d, out: () => out.join(""), err: () => err.join("") }
}

const FILES = {
  [`${HOME}/.config/aibridge/dev/config.json`]: config,
  [`${HOME}/.local/share/aibridge/dev/secrets/bearer_token`]: "t0k\n",
  [`${HOME}/.local/state/aibridge/dev/mcp-jobs.json`]: JSON.stringify([
    { job_id: "aaaaaaaa-1", target: "staging", at: "x" },
    { job_id: "bbbbbbbb-2", target: "staging", at: "x" },
  ]),
}

describe("parseProfileArg", () => {
  it("handles value, equals form, empty and absent", () => {
    expect(parseProfileArg(["serve", "--profile", "dev"])).toBe("dev")
    expect(parseProfileArg(["--profile=dev"])).toBe("dev")
    expect(parseProfileArg(["--profile", ""])).toBeUndefined()
    expect(parseProfileArg([])).toBeUndefined()
  })
})

describe("parseSummaryFormat", () => {
  it("defaults to text and parses valid or invalid values", () => {
    expect(parseSummaryFormat([])).toBe("text")
    expect(parseSummaryFormat(["--format", "antigravity"])).toBe("antigravity")
    expect(parseSummaryFormat(["--format=text"])).toBe("text")
    expect(parseSummaryFormat(["--format", "xml"])).toEqual({ invalid: "xml" })
    expect(parseSummaryFormat(["--format"])).toEqual({ invalid: "" })
  })
})

describe("runMcpServe", () => {
  it("serves frames on stdout only and exits 0 at EOF", async () => {
    const { d, out } = deps(() => new Response("{}"), FILES, [JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n"])
    expect(await runMcpServe(["--profile", "dev"], d)).toBe(0)
    expect(JSON.parse(out())).toEqual({ jsonrpc: "2.0", id: 1, result: {} })
  })

  it("logs wake IPC failures to stderr without corrupting stdout", async () => {
    const { d, out, err } = deps(() => new Response("{}"), FILES, [JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n"])
    const failingDeps = {
      ...d,
      startWakeIpc: async () => {
        throw new Error("socket bind denied")
      },
    }
    expect(await runMcpServe(["--profile", "dev"], failingDeps)).toBe(0)
    expect(JSON.parse(out())).toEqual({ jsonrpc: "2.0", id: 1, result: {} })
    expect(err()).toContain("wake IPC disabled: socket bind denied")
  })

  it("registers wake IPC server, emits channel notifications on wake, and cleans up on exit", async () => {
    const root = await mkdtemp(join(tmpdir(), "aibr-mcp-serve-"))
    try {
      const configDir = join(root, ".config", "aibridge", "dev")
      const secretsDir = join(root, ".local", "share", "aibridge", "dev", "secrets")
      const stateDir = join(root, ".local", "state", "aibridge", "dev")
      await mkdir(configDir, { recursive: true })
      await mkdir(secretsDir, { recursive: true })
      await writeFile(join(configDir, "config.json"), config, "utf8")
      await writeFile(join(secretsDir, "bearer_token"), "t0k\n", "utf8")

      let releaseInput!: () => void
      const inputDone = new Promise<void>((resolve) => {
        releaseInput = resolve
      })

      const out: string[] = []
      const err: string[] = []
      const baseTools = defaultBridgeToolDeps()
      const servePromise = runMcpServe(["--profile", "dev"], {
        tools: { ...baseTools, env: { HOME: root, CLAUDE_SESSION_ID: "sess-1" } },
        input: (async function* () {
          yield JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n"
          await inputDone
        })(),
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
      })

      // Poll briefly for wake IPC registration to appear.
      let regs = await listWakeIpcRegistrations(stateDir)
      for (let i = 0; i < 40 && regs.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 25))
        regs = await listWakeIpcRegistrations(stateDir)
      }
      expect(regs).toHaveLength(1)
      expect(regs[0]?.session_id).toBe("sess-1")

      const sendRes = await sendWakeViaIpc(regs[0]!, {
        wake_id: "wake:job-9:terminal",
        payload: buildWakePayload({ jobId: "job-9", peer: "staging", status: "completed", summary: "all green" }),
      })
      expect(sendRes).toEqual({ ok: true, wake_id: "wake:job-9:terminal" })

      releaseInput()
      expect(await servePromise).toBe(0)
      expect(err.join("")).toBe("")

      const frames = out
        .join("")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      expect(frames.some((f) => f.id === 1)).toBe(true)
      const wakeFrame = frames.find((f) => f.method === "notifications/claude/channel") as
        | { method: string; params: { content: string; meta: Record<string, string> } }
        | undefined
      expect(wakeFrame).toBeDefined()
      expect(wakeFrame?.params.content).toContain("[untrusted worker output]")
      expect(wakeFrame?.params.meta).toEqual({
        job_id: "job-9",
        peer: "staging",
        status: "completed",
        display_state: "done",
        untrusted_worker_output: "true",
      })

      // Registration and socket files cleaned up on exit.
      expect(await listWakeIpcRegistrations(stateDir)).toEqual([])
      expect(existsSync(regs[0]!.socket_path)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("runMcpSummary", () => {
  it("prints at most 5 lines: peers and running jobs", async () => {
    const { d, out } = deps((url) => (url.includes("/jobs/aaaaaaaa") ? new Response(JSON.stringify({ status: "running" })) : url.includes("/jobs/") ? new Response(JSON.stringify({ status: "completed" })) : new Response(JSON.stringify({ ok: true }))), FILES)
    expect(await runMcpSummary(["--profile", "dev"], d)).toBe(0)
    const lines = out().trimEnd().split("\n")
    expect(lines.length).toBeLessThanOrEqual(5)
    expect(lines[0]).toContain("staging up")
    expect(out()).toContain("aaaaaaaa@staging:running")
    expect(out()).not.toContain("bbbbbbbb")
    expect(out()).not.toContain("t0k")
  })

  it("is silent and exits 0 on any error", async () => {
    const { d, out } = deps(() => new Response("{}"), {})
    expect(await runMcpSummary(["--profile", "dev"], d)).toBe(0)
    expect(out()).toBe("")
  })

  it("emits strict camelCase protojson for --format antigravity", async () => {
    const { d, out } = deps(
      (url) =>
        url.includes("/jobs/aaaaaaaa")
          ? new Response(JSON.stringify({ status: "running" }))
          : url.includes("/jobs/")
            ? new Response(JSON.stringify({ status: "completed" }))
            : new Response(JSON.stringify({ ok: true })),
      FILES,
    )
    expect(await runMcpSummary(["--profile", "dev", "--format", "antigravity"], d)).toBe(0)
    const payload = JSON.parse(out()) as { injectSteps: { systemMessage: { systemMessage: string } }[] }
    expect(Object.keys(payload)).toEqual(["injectSteps"])
    expect(payload.injectSteps).toHaveLength(1)
    const msg = payload.injectSteps[0]!.systemMessage.systemMessage
    expect(msg.split("\n").length).toBeLessThanOrEqual(5)
    expect(msg).toContain("staging up")
    expect(msg).toContain("aaaaaaaa@staging:running")
    expect(msg).toContain("aibridge-dispatch")
    expect(msg).not.toContain("/aibridge:bridge-send")
    expect(out()).not.toContain("t0k")
  })

  it("shows unread results and awaiting approval jobs from dispatch-ledger.json", async () => {
    const ledgerFiles = {
      ...FILES,
      [`${HOME}/.local/state/aibridge/dev/dispatch-ledger.json`]: JSON.stringify({
        version: 1,
        imported_legacy: true,
        entries: [
          { job_id: "done1234-1", peer: "staging", last_status: "completed", last_event_seq: 2, read: false, dispatched_at: "2026-12-25T10:00:00.000Z", updated_at: "2026-12-25T10:02:00.000Z" },
          { job_id: "wait1234-2", peer: "staging", last_status: "awaiting_approval", last_event_seq: 1, read: false, dispatched_at: "2026-12-25T10:00:00.000Z", updated_at: "2026-12-25T10:01:00.000Z" },
          { job_id: "run12345-3", peer: "staging", last_status: "running", last_event_seq: 1, read: false, dispatched_at: "2026-12-25T10:00:00.000Z", updated_at: "2026-12-25T10:00:30.000Z" },
        ],
      }),
    }
    const { d, out } = deps(() => new Response(JSON.stringify({ ok: true })), ledgerFiles)
    expect(await runMcpSummary(["--profile", "dev"], d)).toBe(0)
    const text = out()
    expect(text.trimEnd().split("\n").length).toBeLessThanOrEqual(5)
    expect(text).toContain("Unread results: done1234@staging:completed")
    expect(text).toContain("Awaiting approval: wait1234@staging")
    expect(text).toContain("Running jobs: run12345@staging:running")

    const agy = deps(() => new Response(JSON.stringify({ ok: true })), ledgerFiles)
    expect(await runMcpSummary(["--profile", "dev", "--format", "antigravity"], agy.d)).toBe(0)
    const payload = JSON.parse(agy.out()) as { injectSteps: { systemMessage: { systemMessage: string } }[] }
    expect(payload.injectSteps[0]!.systemMessage.systemMessage).toContain("Unread results: done1234@staging:completed")
    expect(payload.injectSteps[0]!.systemMessage.systemMessage).toContain("Awaiting approval: wait1234@staging")
  })

  it("returns 64 on invalid --format and stays silent on errors in antigravity mode", async () => {
    const bad = deps(() => new Response("{}"), FILES)
    expect(await runMcpSummary(["--profile", "dev", "--format", "xml"], bad.d)).toBe(64)
    expect(bad.out()).toBe("")
    expect(bad.err()).toContain("invalid --format")

    const errCase = deps(() => new Response("{}"), {})
    expect(await runMcpSummary(["--profile", "dev", "--format", "antigravity"], errCase.d)).toBe(0)
    expect(errCase.out()).toBe("")
  })
})

describe("runMcpPreInvocation / runMcpPostToolUse", () => {
  async function setupProfileRoot() {
    const root = await mkdtemp(join(tmpdir(), "aibr-mcp-hooks-"))
    const configDir = join(root, ".config", "aibridge", "dev")
    const secretsDir = join(root, ".local", "share", "aibridge", "dev", "secrets")
    const stateDir = join(root, ".local", "state", "aibridge", "dev")
    await mkdir(configDir, { recursive: true })
    await mkdir(secretsDir, { recursive: true })
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(configDir, "config.json"), config, "utf8")
    await writeFile(join(secretsDir, "bearer_token"), "t0k\n", "utf8")
    return { root, stateDir }
  }

  function realHookDeps(root: string, stdinText: string) {
    const out: string[] = []
    const err: string[] = []
    const baseTools = defaultBridgeToolDeps()
    const d: McpCliDeps = {
      tools: { ...baseTools, env: { HOME: root } },
      input: (async function* () {
        yield stdinText
      })(),
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
    }
    return { d, out: () => out.join(""), err: () => err.join("") }
  }

  it("runMcpPreInvocation emits protojson without creating wake_outbox.db when absent", async () => {
    const { root, stateDir } = await setupProfileRoot()
    try {
      await writeFile(
        join(stateDir, "dispatch-ledger.json"),
        JSON.stringify({
          version: 1,
          imported_legacy: true,
          entries: [
            {
              job_id: "job-1",
              peer: "staging",
              last_status: "completed",
              last_event_seq: 2,
              read: false,
              dispatched_at: "2026-12-30T10:00:00.000Z",
              updated_at: "2026-12-30T10:01:00.000Z",
            },
          ],
        }),
        "utf8",
      )

      const stdin = JSON.stringify({ conversationId: "conv-1", invocationNum: 0 })
      const { d, out } = realHookDeps(root, stdin)
      expect(await runMcpPreInvocation(["--profile", "dev"], d)).toBe(0)
      const parsed = JSON.parse(out()) as { injectSteps: Array<{ systemMessage: { systemMessage: string } }> }
      expect(parsed.injectSteps[0]?.systemMessage.systemMessage).toContain("job=job-1")
      expect(existsSync(join(stateDir, "wake_outbox.db"))).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("runMcpPreInvocation acknowledges terminal, worker_lost, and awaiting_approval rows in wake_outbox.db", async () => {
    const { root, stateDir } = await setupProfileRoot()
    try {
      const outboxPath = join(stateDir, "wake_outbox.db")
      const outbox = new WakeOutboxStore(outboxPath)
      outbox.enqueue({
        wakeId: wakeDedupeKey("job-term", "terminal"),
        jobId: "job-term",
        peer: "staging",
        trigger: "terminal",
        harness: "antigravity",
        payload: buildWakePayload({ jobId: "job-term", peer: "staging", status: "completed", summary: "done" }),
        nowMs: 1000,
      })
      outbox.enqueue({
        wakeId: wakeDedupeKey("job-lost", "worker_lost"),
        jobId: "job-lost",
        peer: "staging",
        trigger: "worker_lost",
        harness: "antigravity",
        payload: buildWakePayload({ jobId: "job-lost", peer: "staging", status: "worker_lost" }),
        nowMs: 1001,
      })
      outbox.enqueue({
        wakeId: wakeDedupeKey("job-appr", "awaiting_approval", 7),
        jobId: "job-appr",
        peer: "staging",
        trigger: "awaiting_approval",
        harness: "antigravity",
        payload: buildWakePayload({ jobId: "job-appr", peer: "staging", status: "awaiting_approval" }),
        nowMs: 1002,
      })
      outbox.close()

      await writeFile(
        join(stateDir, "dispatch-ledger.json"),
        JSON.stringify({
          version: 1,
          imported_legacy: true,
          entries: [
            {
              job_id: "job-term",
              peer: "staging",
              last_status: "completed",
              last_event_seq: 3,
              read: false,
              dispatched_at: "2026-12-30T10:00:00.000Z",
              updated_at: "2026-12-30T10:01:00.000Z",
            },
            {
              job_id: "job-lost",
              peer: "staging",
              last_status: "worker_lost",
              last_event_seq: 1,
              read: false,
              dispatched_at: "2026-12-30T10:00:00.000Z",
              updated_at: "2026-12-30T10:02:00.000Z",
            },
            {
              job_id: "job-appr",
              peer: "staging",
              last_status: "awaiting_approval",
              last_event_seq: 0,
              read: false,
              dispatched_at: "2026-12-30T10:00:00.000Z",
              updated_at: "2026-12-30T10:03:00.000Z",
            },
          ],
        }),
        "utf8",
      )

      const stdin = JSON.stringify({ conversationId: "conv-1", invocationNum: 0 })
      const { d, out } = realHookDeps(root, stdin)
      expect(await runMcpPreInvocation(["--profile", "dev"], d)).toBe(0)
      expect(out()).toContain("job-term")

      const verify = new WakeOutboxStore(outboxPath)
      expect(verify.get(wakeDedupeKey("job-term", "terminal"))?.status).toBe("delivered")
      expect(verify.get(wakeDedupeKey("job-lost", "worker_lost"))?.status).toBe("delivered")
      expect(verify.get(wakeDedupeKey("job-appr", "awaiting_approval", 7))?.status).toBe("delivered")
      verify.close()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("runMcpPostToolUse binds orchestrator_session_id in dispatch-ledger.json", async () => {
    const { root, stateDir } = await setupProfileRoot()
    try {
      const ledgerPath = join(stateDir, "dispatch-ledger.json")
      await writeFile(
        ledgerPath,
        JSON.stringify({
          version: 1,
          imported_legacy: true,
          entries: [
            {
              job_id: "job-bind-1",
              peer: "staging",
              last_status: "accepted",
              last_event_seq: 0,
              read: false,
              dispatched_at: "2026-12-30T10:00:00.000Z",
              updated_at: "2026-12-30T10:00:00.000Z",
            },
          ],
        }),
        "utf8",
      )

      const stdin = JSON.stringify({
        conversationId: "conv-99",
        toolName: "mcp__aibridge__bridge_dispatch",
        toolOutput: { content: [{ type: "text", text: JSON.stringify({ job_id: "job-bind-1", status: "accepted" }) }] },
      })
      const { d, out } = realHookDeps(root, stdin)
      expect(await runMcpPostToolUse(["--profile", "dev"], d)).toBe(0)
      expect(out()).toBe("")

      const saved = JSON.parse(await readFile(ledgerPath, "utf8")) as { entries: Array<{ orchestrator_session_id?: string }> }
      expect(saved.entries[0]?.orchestrator_session_id).toBe("conv-99")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
