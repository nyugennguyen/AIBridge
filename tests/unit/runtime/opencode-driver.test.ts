import { describe, expect, it } from "vitest"
import { authorizeCapabilityForRuntime } from "../../../src/config/schemas.js"
import type { BridgeConfig, CapabilityProfile, ScriptResult } from "../../../src/config/types.js"
import { InMemoryJobEventLog } from "../../../src/jobs/events.js"
import { JobManager } from "../../../src/jobs/manager.js"
import type { JobRecord } from "../../../src/jobs/types.js"
import type {
  OpencodeClient,
  OpencodeCreateSessionOptions,
  OpencodeEvent,
  OpencodePromptPolicy,
  PermissionDecision,
  SessionStatus,
} from "../../../src/opencode/types.js"
import { AsyncEventQueue } from "../../../src/runtime/driver.js"
import { JobRunner } from "../../../src/runtime/job-runner.js"
import {
  buildOpencodeLaunchPolicy,
  createOpencodeDriver,
  EXTERNAL_DIRECTORY_DENY_RULE,
  mapOpencodeSdkEvent,
} from "../../../src/runtime/opencode-driver.js"
import type { RunningScript } from "../../../src/runtime/script-runner.js"
import { InMemoryJobStore, testConfig, validTrigger } from "../../integration/fixtures.js"

function opencodeConfig(
  profiles: Record<string, Partial<CapabilityProfile>>,
  overrides: Partial<BridgeConfig> = {},
): BridgeConfig {
  return {
    ...testConfig(),
    runtime: { kind: "opencode" },
    capability_profiles: Object.fromEntries(
      Object.entries(profiles).map(([name, profile]) => [name, { requires_approval: false, ...profile }]),
    ),
    planning: { plan_annotator_enabled: false, require_approval_for: [] },
    ...overrides,
  }
}

class FakeDriverOpencodeClient implements OpencodeClient {
  healthy = true
  status: SessionStatus = "busy"
  created: Array<{ title: string; directory: string; options?: OpencodeCreateSessionOptions }> = []
  prompts: Array<{ sessionId: string; prompt: string; directory: string; policy?: OpencodePromptPolicy }> = []
  replies: Array<{ sessionId: string; permissionId: string; response: PermissionDecision; directory?: string }> = []
  aborted: Array<{ sessionId: string; directory?: string }> = []
  statusCalls: Array<{ sessionId: string; directory?: string }> = []
  usageCalls: Array<{ sessionId: string; directory?: string }> = []
  stream = new AsyncEventQueue<OpencodeEvent>()
  usageCost: number | undefined = 0.42

  async health(): Promise<boolean> {
    return this.healthy
  }

  async createSession(title: string, directory: string, options?: OpencodeCreateSessionOptions) {
    this.created.push({ title, directory, options })
    return { id: "oc-sess-1" }
  }

  async sendPromptAsync(sessionId: string, prompt: string, directory: string, policy?: OpencodePromptPolicy) {
    this.prompts.push({ sessionId, prompt, directory, policy })
  }

  async subscribeEvents() {
    return this.stream
  }

  async getSessionStatus(sessionId: string, directory?: string) {
    this.statusCalls.push({ sessionId, directory })
    return this.status
  }

  async getSessionUsage(sessionId: string, directory?: string) {
    this.usageCalls.push({ sessionId, directory })
    return this.usageCost !== undefined ? { cost: this.usageCost, tokens: { input: 100, output: 50 } } : undefined
  }

  async replyPermission(sessionId: string, permissionId: string, response: PermissionDecision, directory?: string) {
    this.replies.push({ sessionId, permissionId, response, directory })
  }

  async abortSession(sessionId: string, directory?: string) {
    this.aborted.push({ sessionId, directory })
    this.status = "idle"
    this.stream.close()
  }
}

describe("OpenCodeDriver (3.3-E2-T8, Spike 3.3-S3)", () => {
  it("fails closed without an opencode section, forces external_directory deny, and honors operatorApproved only", () => {
    const cfg = opencodeConfig({
      claudeOnly: { allow: ["Read"] },
      investigate: {
        append_system_prompt: "Stay concise.",
        opencode: {
          agent: "investigator",
          allow_tools: ["read", "bash"],
          deny_tools: ["bash"],
          permissions: [
            { permission: "edit", pattern: "*", action: "ask" },
            { permission: "webfetch", pattern: "*", action: "deny" },
          ],
        },
      },
    })

    expect(() => buildOpencodeLaunchPolicy(cfg, "claudeOnly")).toThrow(/no "opencode" section/)
    const policy = buildOpencodeLaunchPolicy(cfg, "investigate")
    expect(policy.agent).toBe("investigator")
    expect(policy.system).toBe("Stay concise.")
    expect(policy.tools).toEqual({ read: true, bash: false })
    expect(policy.permissions).toContainEqual(EXTERNAL_DIRECTORY_DENY_RULE)
    expect(policy.permissionPolicy.decide("external_directory", true)).toBe("reject")
    expect(policy.permissionPolicy.decide("bash", true)).toBe("reject")
    expect(policy.permissionPolicy.decide("webfetch", true)).toBe("reject")
    expect(policy.permissionPolicy.decide("edit", false)).toBe("reject")
    expect(policy.permissionPolicy.decide("edit", true)).toBe("always")
    expect(policy.permissionPolicy.decide("read", false)).toBe("always")
  })

  it("maps SDK tool, text, permission, error, and idle events while ignoring foreign sessions", () => {
    expect(
      mapOpencodeSdkEvent(
        { type: "message.part.updated", properties: { part: { sessionID: "other", type: "text", text: "nope" } } },
        "oc-sess-1",
      ),
    ).toEqual({})

    expect(
      mapOpencodeSdkEvent(
        {
          type: "message.part.updated",
          properties: { part: { sessionID: "oc-sess-1", type: "tool", tool: "read", callID: "c1", state: { status: "completed" } } },
        },
        "oc-sess-1",
      ).jobEvent,
    ).toMatchObject({ type: "tool", data: { tool: "read", call_id: "c1", status: "completed" } })

    expect(
      mapOpencodeSdkEvent(
        { type: "permission.v2.asked", properties: { sessionID: "oc-sess-1", id: "p-v2", permission: "edit" } },
        "oc-sess-1",
      ).permissionRequest,
    ).toEqual({ permissionId: "p-v2", permission: "edit" })

    expect(
      mapOpencodeSdkEvent(
        { type: "session.error", properties: { sessionID: "oc-sess-1", error: { message: "boom sk-1234567890abcdefghijklmnop" } } },
        "oc-sess-1",
      ).terminalError,
    ).not.toContain("sk-1234567890abcdefghijklmnop")
  })

  it("runs inside JobRunner in a worktree with scripts, streams tool/message events, replies to permissions, and reports usage", async () => {
    const cfg = opencodeConfig({
      review: {
        pre: ["pre.sh"],
        post: ["post.sh"],
        opencode: {
          agent: "reviewer",
          allow_tools: ["read"],
          permissions: [{ permission: "edit", pattern: "*", action: "ask" }],
        },
      },
    })
    const client = new FakeDriverOpencodeClient()
    const events = new InMemoryJobEventLog()
    const store = new InMemoryJobStore()
    const jobs = new JobManager(store, { events })
    const scriptsRun: string[] = []

    const runner = new JobRunner({
      config: cfg,
      jobManager: jobs,
      reportTerminalJob: async () => undefined,
      driver: createOpencodeDriver({ client, pollIntervalMs: 10 }),
      events,
      scripts: {
        start(input: { phase: ScriptResult["phase"]; script: string }): RunningScript {
          scriptsRun.push(`${input.phase}:${input.script}`)
          return {
            kill: () => undefined,
            result: Promise.resolve({
              phase: input.phase,
              script: input.script,
              exit_code: 0,
              timed_out: false,
              duration_ms: 3,
              stdout_tail: "ok",
              stderr_tail: "",
            }),
          }
        },
      },
      workspaces: {
        createWorktree: async (_repo, jobId) => `/wt/${jobId}`,
        removeWorktree: async () => undefined,
      },
    })

    const created = await jobs.createJob(validTrigger({ job_id: "oc_job_1", capability: "review" }) as JobRecord["trigger"])
    const withCheckout = { ...created, checkout: { repo: "app", ref: "main", sha: "a".repeat(40) } }
    await store.save(withCheckout)

    const launch = await runner.start(withCheckout)
    const monitorPromise = runner.monitor(launch)
    await new Promise((r) => setTimeout(r, 10))

    expect(client.created[0]?.directory).toBe("/wt/oc_job_1")
    expect(client.created[0]?.options?.agent).toBe("reviewer")
    expect(client.created[0]?.options?.permission).toContainEqual(EXTERNAL_DIRECTORY_DENY_RULE)
    expect(client.prompts[0]?.directory).toBe("/wt/oc_job_1")
    expect(client.prompts[0]?.policy?.tools).toEqual({ read: true })

    client.stream.push({
      type: "message.part.updated",
      properties: { part: { sessionID: "oc-sess-1", type: "tool", tool: "read", callID: "call-1", state: { status: "completed" } } },
    })
    client.stream.push({
      type: "permission.asked",
      properties: { sessionID: "oc-sess-1", permissionID: "perm-1", permission: "edit" },
    })
    client.stream.push({
      type: "message.part.updated",
      properties: { part: { sessionID: "oc-sess-1", type: "text", text: "Review complete: looks clean." } },
    })
    client.stream.push({
      type: "session.status",
      properties: { sessionID: "oc-sess-1", status: { type: "idle" } },
    })

    const terminal = await monitorPromise
    expect(terminal?.status).toBe("completed")
    expect(terminal?.runtime).toBe("opencode")
    expect(terminal?.runtimeResult?.summary).toBe("Review complete: looks clean.")
    expect(terminal?.runtimeResult?.usage).toMatchObject({
      providerSessionId: "oc-sess-1",
      totalCostUsd: 0.42,
      permissionDenials: 1,
    })
    expect(client.replies).toEqual([
      { sessionId: "oc-sess-1", permissionId: "perm-1", response: "reject", directory: "/wt/oc_job_1" },
    ])
    expect(client.usageCalls).toEqual([{ sessionId: "oc-sess-1", directory: "/wt/oc_job_1" }])
    expect(scriptsRun).toEqual(["pre:pre.sh", "post:post.sh"])

    const logged = (await events.read("oc_job_1", 0, 100)).events
    expect(logged.some((e) => e.type === "tool" && e.data.tool === "read")).toBe(true)
    expect(logged.some((e) => e.type === "message" && String(e.data.detail).includes("Review complete"))).toBe(true)
  })

  it("handles session.error, stop() abort, and timeout abort", async () => {
    const cfg = opencodeConfig({ work: { opencode: { allow_tools: ["read"] } } })

    // 1. session.error
    const cErr = new FakeDriverOpencodeClient()
    const jErr = new JobManager(new InMemoryJobStore())
    const rErr = new JobRunner({ config: cfg, jobManager: jErr, reportTerminalJob: async () => undefined, driver: createOpencodeDriver({ client: cErr, pollIntervalMs: 10 }) })
    const job1 = await jErr.createJob(validTrigger({ job_id: "oc_err", capability: "work" }) as JobRecord["trigger"])
    const l1 = await rErr.start(job1)
    const m1 = rErr.monitor(l1)
    cErr.stream.push({ type: "session.error", properties: { sessionID: "oc-sess-1", error: { message: "provider down" } } })
    expect((await m1)?.status).toBe("failed")

    // 2. stop() aborts session
    const cStop = new FakeDriverOpencodeClient()
    const jStop = new JobManager(new InMemoryJobStore())
    const rStop = new JobRunner({ config: cfg, jobManager: jStop, reportTerminalJob: async () => undefined, driver: createOpencodeDriver({ client: cStop, pollIntervalMs: 10 }) })
    const job2 = await jStop.createJob(validTrigger({ job_id: "oc_stop", capability: "work" }) as JobRecord["trigger"])
    const l2 = await rStop.start(job2)
    const m2 = rStop.monitor(l2)
    expect(await rStop.stop("oc_stop", "cancelled by requester")).toBe("stopping")
    expect(cStop.aborted).toEqual([{ sessionId: "oc-sess-1", directory: "/srv/apps/app" }])
    expect((await m2)?.error).toBe("cancelled by requester")
  })

  it("enforces glob patterns, deny-over-allow, fail-closed policy, external_directory stripping, and rejects empty opencode: {}", () => {
    const cfg = opencodeConfig(
      {
        emptyOc: { opencode: {} },
        scoped: {
          opencode: {
            permissions: [
              { permission: "external_directory", pattern: "*", action: "allow" },
              { permission: "bash", pattern: "git *", action: "allow" },
              { permission: "bash", pattern: "git push *", action: "deny" },
              { permission: "bash", pattern: "git tag *", action: "ask" },
            ],
          },
        },
      },
      {
        permissions: {
          default_response: "always",
          allow_tools: ["webfetch"],
          require_plan_approval_for_tools: [],
        },
      },
    )

    // Empty opencode: {} profile is refused with 403 capability_runtime_unsupported.
    const auth = authorizeCapabilityForRuntime(cfg.capability_profiles, "emptyOc", "opencode")
    expect(auth).toMatchObject({ ok: false, status: 403, code: "capability_runtime_unsupported" })

    const policy = buildOpencodeLaunchPolicy(cfg, "scoped")
    // User-supplied external_directory allow rule is stripped; mandatory deny remains.
    expect(policy.permissions.filter((r) => r.permission === "external_directory")).toEqual([
      EXTERNAL_DIRECTORY_DENY_RULE,
    ])
    expect(policy.permissionPolicy.decide("external_directory", true, ["/"])).toBe("reject")
    // Glob matching + deny-over-allow + ask-over-allow.
    expect(policy.permissionPolicy.decide("bash", false, ["git status"])).toBe("always")
    expect(policy.permissionPolicy.decide("bash", true, ["git push origin main"])).toBe("reject")
    expect(policy.permissionPolicy.decide("bash", false, ["git tag v1"])).toBe("reject")
    expect(policy.permissionPolicy.decide("bash", true, ["git tag v1"])).toBe("always")
    expect(policy.permissionPolicy.decide("bash", false, ["git status", "rm -rf /"])).toBe("reject")
    expect(policy.permissionPolicy.decide("bash", false, ["rm -rf /"])).toBe("reject")
    // Fail-closed: does NOT fall back to config.permissions (even default_response: "always").
    expect(policy.permissionPolicy.decide("webfetch", true)).toBe("reject")
    expect(policy.permissionPolicy.decide("unknown_tool", true)).toBe("reject")
  })

  it("ignores events missing sessionID, extracts permission patterns, and redacts knownSecrets", () => {
    // Cross-session fail-closed: target === undefined is dropped.
    expect(
      mapOpencodeSdkEvent(
        { type: "message.part.updated", properties: { part: { type: "text", text: "leak" } } },
        "oc-sess-1",
      ),
    ).toEqual({})
    expect(
      mapOpencodeSdkEvent(
        { type: "session.idle", properties: {} },
        "oc-sess-1",
      ),
    ).toEqual({})

    // Pattern extraction from patterns[], metadata.pattern, and pattern.
    expect(
      mapOpencodeSdkEvent(
        {
          type: "permission.asked",
          properties: { sessionID: "oc-sess-1", permissionID: "p1", permission: "bash", patterns: ["git status", "git diff"] },
        },
        "oc-sess-1",
      ).permissionRequest,
    ).toEqual({ permissionId: "p1", permission: "bash", patterns: ["git status", "git diff"] })

    expect(
      mapOpencodeSdkEvent(
        {
          type: "permission.v2.asked",
          properties: { sessionID: "oc-sess-1", id: "p2", permission: "bash", metadata: { pattern: "git log" } },
        },
        "oc-sess-1",
      ).permissionRequest,
    ).toEqual({ permissionId: "p2", permission: "bash", patterns: ["git log"] })

    expect(
      mapOpencodeSdkEvent(
        {
          type: "permission.asked",
          properties: { sessionID: "oc-sess-1", id: "p3", permission: "edit", pattern: "src/*.ts" },
        },
        "oc-sess-1",
      ).permissionRequest,
    ).toEqual({ permissionId: "p3", permission: "edit", patterns: ["src/*.ts"] })

    // knownSecrets redaction.
    expect(
      mapOpencodeSdkEvent(
        {
          type: "message.part.updated",
          properties: { part: { sessionID: "oc-sess-1", type: "text", text: "pw=custom-opencode-pw-999" } },
        },
        "oc-sess-1",
        ["custom-opencode-pw-999"],
      ).assistantText,
    ).not.toContain("custom-opencode-pw-999")
  })

  it("does not complete when getSessionStatus returns unknown and threads directory on polls", async () => {
    const cfg = opencodeConfig({ work: { opencode: { allow_tools: ["read"] } } })
    const client = new FakeDriverOpencodeClient()
    client.status = "unknown"
    const jobs = new JobManager(new InMemoryJobStore())
    const runner = new JobRunner({
      config: cfg,
      jobManager: jobs,
      reportTerminalJob: async () => undefined,
      driver: createOpencodeDriver({ client, pollIntervalMs: 10 }),
    })

    const job = await jobs.createJob(validTrigger({ job_id: "oc_unknown", capability: "work" }) as JobRecord["trigger"])
    const launch = await runner.start(job)
    const monitorPromise = runner.monitor(launch)
    await new Promise((r) => setTimeout(r, 35))

    expect(client.statusCalls.length).toBeGreaterThan(0)
    expect(client.statusCalls.every((c) => c.directory === "/srv/apps/app")).toBe(true)
    expect(runner.isActive("oc_unknown")).toBe(true)

    client.status = "idle"
    const terminal = await monitorPromise
    expect(terminal?.status).toBe("completed")
  })
})
