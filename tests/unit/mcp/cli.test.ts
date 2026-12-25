import { describe, expect, it } from "vitest"
import { parseProfileArg, parseSummaryFormat, runMcpServe, runMcpSummary, type McpCliDeps } from "../../../src/cli/mcp.js"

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
