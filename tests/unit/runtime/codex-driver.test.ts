import { EventEmitter } from "node:events"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { describe, expect, it } from "vitest"
import type { BridgeConfig, CapabilityProfile } from "../../../src/config/types.js"
import { InMemoryJobEventLog } from "../../../src/jobs/events.js"
import { JobManager } from "../../../src/jobs/manager.js"
import type { JobRecord } from "../../../src/jobs/types.js"
import { CodexRuntimeAdapter, type ProcessHandle } from "../../../src/runtime/codex-adapter.js"
import {
  buildCodexLaunchProfile,
  buildCodexLaunchRequest,
  CODEX_INSTALLATION_ID,
  createCodexDriver,
} from "../../../src/runtime/codex-driver.js"
import { JobRunner } from "../../../src/runtime/job-runner.js"
import { InMemoryJobStore, testConfig, validTrigger } from "../../integration/fixtures.js"

const FIXTURE_NDJSON = readFileSync(
  join(process.cwd(), "tests/contracts/runtime/fixtures/codex-exec-events.ndjson"),
  "utf8",
)

class FakeCodexProcess extends EventEmitter implements ProcessHandle {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly pid = 55555
  stdinWrites = ""
  readonly signals: string[] = []

  constructor() {
    super()
    this.stdin.on("data", (chunk: Buffer) => {
      this.stdinWrites += chunk.toString("utf8")
    })
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    this.signals.push(String(signal))
    this.emit("exit", null, signal)
    return true
  }
}

function codexConfig(
  profiles: Record<string, Partial<CapabilityProfile>>,
  overrides: Partial<BridgeConfig> = {},
): BridgeConfig {
  const { opencode: _opencode, ...rest } = testConfig()
  return {
    ...rest,
    runtime: { kind: "codex" },
    capability_profiles: Object.fromEntries(
      Object.entries(profiles).map(([name, profile]) => [name, { requires_approval: false, ...profile }]),
    ),
    planning: { plan_annotator_enabled: false, require_approval_for: [] },
    ...overrides,
  }
}

describe("CodexDriver (3.3-E2-T5, codex-cli 0.180.0)", () => {
  it("fails closed when capability lacks a codex section and disables --approve-for-me on read-only", () => {
    const cfg = codexConfig({
      legacy: { allow: ["Read"] },
      ro: { codex: { sandbox: "read-only", approve_for_me: true, approvals_reviewer: "user" } },
      rw: { codex: { sandbox: "workspace-write", approve_for_me: true, approvals_reviewer: "auto-review" } },
    })

    expect(() => buildCodexLaunchProfile(cfg, "legacy")).toThrow(/no "codex" section/)
    expect(buildCodexLaunchProfile(cfg, "ro")).toEqual({
      sandbox: "read-only",
      approvalsReviewer: "user",
      approveForMe: false,
      ignoreUserConfig: true,
      ignoreRules: true,
    })
    expect(buildCodexLaunchProfile(cfg, "rw")).toEqual({
      sandbox: "workspace-write",
      approvalsReviewer: "auto-review",
      approveForMe: true,
      ignoreUserConfig: true,
      ignoreRules: true,
    })
  })

  it("replays codex-exec-events.ndjson fixture inside JobRunner with isolation, tool/message events, usage, and env sanitization", async () => {
    const cfg = codexConfig({
      inspect: { codex: { sandbox: "read-only" } },
      edit: { codex: { sandbox: "workspace-write", approvals_reviewer: "auto-review", approve_for_me: true } },
    })
    const spawns: Array<{ cmd: string; args: string[]; env?: Record<string, string>; cwd?: string; proc: FakeCodexProcess }> = []
    const events = new InMemoryJobEventLog()
    const jobs = new JobManager(new InMemoryJobStore(), { events })
    const reports: JobRecord[] = []

    const driver = createCodexDriver({
      config: cfg,
      nodeId: "test-vps",
      pollIntervalMs: 1,
      adapterOptions: {
        env: {
          PATH: "/usr/bin",
          HOME: "/home/worker",
          OPENAI_API_KEY: "sk-openai-test-key",
          CODEX_API_KEY: "sk-codex-test-key",
          CODEX_HOME: "/home/worker/.codex",
          AIBRIDGE_BEARER_TOKEN: "secret-bearer",
          AIBRIDGE_OPERATOR_TOKEN: "secret-operator",
        },
        spawn: (cmd, args, opts) => {
          const proc = new FakeCodexProcess()
          spawns.push({ cmd, args, env: opts.env, cwd: opts.cwd, proc })
          setTimeout(() => {
            proc.stdout.write(FIXTURE_NDJSON)
            proc.stdout.end()
            proc.emit("exit", 0, null)
          }, 5)
          return proc
        },
      },
    })

    const runner = new JobRunner({
      config: cfg,
      jobManager: jobs,
      reportTerminalJob: async (job) => void reports.push(job),
      driver,
      events,
      workspaces: {
        createWorktree: async (_repo, jobId) => `/wt/${jobId}`,
        removeWorktree: async () => undefined,
      },
    })

    const store = (jobs as unknown as { store: InMemoryJobStore }).store
    const created = await jobs.createJob(validTrigger({ job_id: "codex_ro", capability: "inspect" }) as JobRecord["trigger"])
    const withCheckout = { ...created, checkout: { repo: "app", ref: "main", sha: "a".repeat(40) } }
    await store.save(withCheckout)

    const launch = await runner.start(withCheckout)
    const terminal = await runner.monitor(launch)

    expect(spawns).toHaveLength(1)
    const s1 = spawns[0]!
    expect(s1.cwd).toBe("/wt/codex_ro")
    expect(s1.args).toContain("exec")
    expect(s1.args).toContain("--json")
    expect(s1.args).toContain("-C")
    expect(s1.args).toContain("/wt/codex_ro")
    expect(s1.args).toContain("-s")
    expect(s1.args).toContain("read-only")
    expect(s1.args).toContain("--ignore-user-config")
    expect(s1.args).toContain("--ignore-rules")
    expect(s1.args).not.toContain("--approve-for-me")

    expect(s1.env?.OPENAI_API_KEY).toBe("sk-openai-test-key")
    expect(s1.env?.CODEX_API_KEY).toBe("sk-codex-test-key")
    expect(s1.env?.CODEX_HOME).toBe("/home/worker/.codex")
    expect(s1.env?.AIBRIDGE_BEARER_TOKEN).toBeUndefined()
    expect(s1.env?.AIBRIDGE_OPERATOR_TOKEN).toBeUndefined()

    expect(terminal?.status).toBe("completed")
    expect(terminal?.runtime).toBe("codex")
    expect(terminal?.runtimeResult?.summary).toContain("All 16 displayState tests passed with zero failures.")
    expect(terminal?.runtimeResult?.summary).toContain("session=0199a213-81c0-7800-8aa1-bbab2a035a53")
    expect(terminal?.runtimeResult?.summary).toContain("input_tokens=12480")
    expect(terminal?.runtimeResult?.summary).toContain("cached_input_tokens=9216")
    expect(terminal?.runtimeResult?.summary).toContain("output_tokens=142")

    const page = (await events.read("codex_ro", 0, 100)).events
    expect(page.some((e) => e.type === "tool" && String(e.data.detail).includes("command_execution"))).toBe(true)
    expect(page.some((e) => e.type === "message" && String(e.data.detail).includes("All 16 displayState tests passed"))).toBe(true)

    // Verify workspace-write emits --approvals-reviewer auto-review and --approve-for-me.
    const j2 = await jobs.createJob(validTrigger({ job_id: "codex_rw", capability: "edit" }) as JobRecord["trigger"])
    const l2 = await runner.start(j2)
    await runner.monitor(l2)
    expect(spawns[1]!.args).toContain("workspace-write")
    expect(spawns[1]!.args).toContain("--approvals-reviewer")
    expect(spawns[1]!.args).toContain("auto-review")
    expect(spawns[1]!.args).toContain("--approve-for-me")
  })

  it("handles turn.failed events and redacts secrets in error summaries", async () => {
    const cfg = codexConfig({ inspect: { codex: { sandbox: "read-only" } } })
    const jobs = new JobManager(new InMemoryJobStore())
    const driver = createCodexDriver({
      config: cfg,
      nodeId: "test-vps",
      pollIntervalMs: 1,
      adapterOptions: {
        spawn: () => {
          const proc = new FakeCodexProcess()
          setTimeout(() => {
            proc.stdout.write(JSON.stringify({ type: "turn.failed", error: { message: "bad key sk-1234567890abcdefghijklmnop" } }) + "\n")
            proc.stdout.end()
            proc.emit("exit", 1, null)
          }, 5)
          return proc
        },
      },
    })
    const runner = new JobRunner({
      config: cfg,
      jobManager: jobs,
      reportTerminalJob: async () => undefined,
      driver,
    })

    const j = await jobs.createJob(validTrigger({ job_id: "codex_fail", capability: "inspect" }) as JobRecord["trigger"])
    const terminal = await runner.monitor(await runner.start(j))
    expect(terminal?.status).toBe("failed")
    expect(terminal?.runtimeResult?.summary).not.toContain("sk-1234567890abcdefghijklmnop")
  })

  it("uses codex exec resume for follow-up prompts instead of writing to stdin", async () => {
    const cfg = codexConfig({ inspect: { codex: { sandbox: "read-only" } } })
    const spawns: Array<{ args: string[]; proc: FakeCodexProcess }> = []
    const adapter = new CodexRuntimeAdapter({
      nodeId: "test-vps",
      installationId: CODEX_INSTALLATION_ID,
      projects: {
        async resolve() {
          return { ok: true, value: "/srv/apps/app" }
        },
      },
      launchProfile: () => buildCodexLaunchProfile(cfg, "inspect"),
      spawn: (_cmd, args) => {
        const proc = new FakeCodexProcess()
        spawns.push({ args, proc })
        if (!args.includes("resume")) {
          proc.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr-resume-1" }) + "\n")
        }
        return proc
      },
    })

    const job = await new JobManager(new InMemoryJobStore()).createJob(
      validTrigger({ job_id: "j_resume", capability: "inspect" }) as JobRecord["trigger"],
    )
    const req = buildCodexLaunchRequest({
      config: cfg,
      job,
      nodeId: "test-vps",
      installationId: CODEX_INSTALLATION_ID,
      now: "2026-12-26T00:00:00.000Z",
    })
    const launched = await adapter.launch(req)
    expect(launched.ok).toBe(true)
    if (!launched.ok) return
    await new Promise((r) => setTimeout(r, 10))

    const firstProc = spawns[0]!.proc
    firstProc.emit("exit", 0, null)

    const prompted = await adapter.prompt(launched.value, {
      schemaVersion: 1,
      operation: { ...req.operation, commandId: "prompt-1" as typeof req.operation.commandId },
      prompt: "Follow up question",
    })
    expect(prompted.ok).toBe(true)
    expect(spawns[0]!.proc.stdinWrites).toBe("")
    expect(spawns).toHaveLength(2)
    expect(spawns[1]!.args).toEqual(expect.arrayContaining(["exec", "resume", "--json", "--ignore-user-config", "--ignore-rules", "thr-resume-1", "Follow up question"]))
  })

  it("excludes CODEX_HOME from providerSecrets and redacts input.knownSecrets without redacting CODEX_HOME", async () => {
    const codexHome = "/home/worker/.codex-profile"
    const apiKey = "sk-openai-driver-secret-123456"
    const jobSecret = "job-scoped-secret-value-987654"
    const cfg = codexConfig({ inspect: { codex: { sandbox: "read-only" } } })
    const jobs = new JobManager(new InMemoryJobStore())
    const driver = createCodexDriver({
      config: cfg,
      nodeId: "test-vps",
      pollIntervalMs: 1,
      adapterOptions: {
        env: {
          PATH: "/usr/bin",
          CODEX_HOME: codexHome,
          OPENAI_API_KEY: apiKey,
          CODEX_API_KEY: "sk-codex-driver-secret-123456",
        },
        spawn: () => {
          const proc = new FakeCodexProcess()
          setTimeout(() => {
            proc.stderr.write(`home=${codexHome} key=${apiKey} job=${jobSecret.slice(0, 10)}`)
            proc.stderr.write(`${jobSecret.slice(10)}`)
            proc.emit("exit", 1, null)
          }, 5)
          return proc
        },
      },
    })

    expect(driver.providerSecrets).toContain(apiKey)
    expect(driver.providerSecrets).toContain("sk-codex-driver-secret-123456")
    expect(driver.providerSecrets).not.toContain(codexHome)

    const runner = new JobRunner({
      config: cfg,
      jobManager: jobs,
      reportTerminalJob: async () => undefined,
      knownSecrets: [jobSecret],
      driver,
    })

    const j = await jobs.createJob(validTrigger({ job_id: "codex_home_keep", capability: "inspect" }) as JobRecord["trigger"])
    const terminal = await runner.monitor(await runner.start(j))
    expect(terminal?.status).toBe("failed")
    expect(terminal?.runtimeResult?.summary).toContain(codexHome)
    expect(terminal?.runtimeResult?.summary).not.toContain(apiKey)
    expect(terminal?.runtimeResult?.summary).not.toContain(jobSecret)
  })
})
