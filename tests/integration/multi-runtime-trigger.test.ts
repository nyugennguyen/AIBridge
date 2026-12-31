import { describe, expect, it } from "vitest"
import { bridgeConfigSchema } from "../../src/config/schemas.js"
import type { BridgeConfig } from "../../src/config/types.js"
import { InMemoryJobEventLog } from "../../src/jobs/events.js"
import { JobManager } from "../../src/jobs/manager.js"
import { AsyncEventQueue, type DriverRunHandle, type RuntimeDriver, type WorkerRuntimeKind } from "../../src/runtime/driver.js"
import { JobRunner } from "../../src/runtime/job-runner.js"
import { buildTestApp, FakeOpencodeClient, InMemoryJobStore, testConfig, validTrigger } from "./fixtures.js"

const OPERATOR = "operator-secret-multi-rt"

function fakeDriver(kind: WorkerRuntimeKind, launched: string[]): RuntimeDriver {
  return {
    kind,
    async launch(input): Promise<DriverRunHandle> {
      launched.push(`${kind}:${input.job.id}`)
      const q = new AsyncEventQueue<{ type: "result"; data: { summary: string } }>()
      q.push({ type: "result", data: { summary: `${kind} ok` } })
      q.close()
      return {
        runtimeSessionId: `${kind}-sess-${input.job.id}`,
        events: () => q,
        interrupt: async () => undefined,
        terminate: async () => undefined,
        result: async () => ({ state: "completed", summary: `${kind} ok`, findings: [] }),
      }
    },
  }
}

class CountingOpencodeClient extends FakeOpencodeClient {
  healthCalls = 0
  override async health(): Promise<boolean> {
    this.healthCalls += 1
    return true
  }
}

function multiRuntimeConfig(): BridgeConfig {
  return {
    ...testConfig(),
    runtime: { kind: "claude" },
    projects: [
      { id: "proj-claude", path: "/srv/apps/claude", capabilities: ["shared", "claude-only", "gated"], runtime: { kind: "claude" } },
      { id: "proj-codex", path: "/srv/apps/codex", capabilities: ["shared", "claude-only", "gated"], runtime: { kind: "codex" } },
      { id: "proj-opencode", path: "/srv/apps/opencode", capabilities: ["shared", "claude-only"], runtime: { kind: "opencode" } },
    ],
    capability_profiles: {
      shared: {
        requires_approval: false,
        claude: { allow: ["Read"] },
        codex: { sandbox: "read-only" },
        opencode: { allow_tools: ["read"] },
      },
      "claude-only": {
        requires_approval: false,
        allow: ["Read"],
      },
      gated: {
        requires_approval: true,
        codex: { sandbox: "workspace-write" },
      },
    },
    security: {
      auth_mode: "bearer-token",
      allowed_sources: [
        { source_agent_id: "dev-main", capabilities: ["shared", "claude-only", "gated"], requires_plan_approval: [] },
      ],
    },
    planning: { plan_annotator_enabled: false, require_approval_for: [] },
  }
}

describe("multi-runtime config & routing (3.3-E2-T4)", () => {
  it("validates runtime.kind codex, rejects router mode with codex or projects[].runtime, and requires opencode when a project overrides to opencode", () => {
    const { opencode: _opencode, ...withoutOpencode } = testConfig()
    const codexOk = bridgeConfigSchema.safeParse({
      ...withoutOpencode,
      runtime: { kind: "codex" },
    })
    expect(codexOk.success).toBe(true)

    const codexRouter = bridgeConfigSchema.safeParse({
      ...withoutOpencode,
      runtime: { kind: "codex" },
      bridge: { ...withoutOpencode.bridge, ingress_mode: "router" },
    })
    expect(codexRouter.success).toBe(false)

    const overrideRouter = bridgeConfigSchema.safeParse({
      ...testConfig(),
      bridge: { ...testConfig().bridge, ingress_mode: "router" },
      projects: [{ id: "app", path: "/srv/apps/app", capabilities: ["testing"], runtime: { kind: "codex" } }],
    })
    expect(overrideRouter.success).toBe(false)

    const codexWithOpencodeOverride = bridgeConfigSchema.safeParse({
      ...withoutOpencode,
      runtime: { kind: "codex" },
      projects: [{ id: "app", path: "/srv/apps/app", capabilities: ["testing"], runtime: { kind: "opencode" } }],
    })
    expect(codexWithOpencodeOverride.success).toBe(false)
  })

  it("reports runtime codex from /health without probing OpenCode", async () => {
    const { opencode: _opencode, ...rest } = testConfig()
    const opencode = new CountingOpencodeClient()
    const built = await buildTestApp({
      config: { ...rest, runtime: { kind: "codex" } },
      opencodeClient: opencode,
    })
    const res = await built.app.inject({ method: "GET", url: "/health" })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ ok: true, accept_jobs: true, runtime: "codex" })
    expect(opencode.healthCalls).toBe(0)
  })

  it("routes /trigger and /approve across claude, codex, and opencode drivers, and fails closed on missing section or driver", async () => {
    const config = multiRuntimeConfig()
    const launched: string[] = []
    const events = new InMemoryJobEventLog()
    const jobManager = new JobManager(new InMemoryJobStore(), { events })
    const jobRunner = new JobRunner({
      config,
      jobManager,
      reportTerminalJob: async () => undefined,
      events,
      drivers: {
        claude: fakeDriver("claude", launched),
        codex: fakeDriver("codex", launched),
        opencode: fakeDriver("opencode", launched),
      },
      resolveRuntime: (job) => {
        const proj = config.projects.find((p) => p.path === job.trigger.project_dir)
        return proj?.runtime?.kind ?? "claude"
      },
    })
    const built = await buildTestApp({ config, jobManager, jobRunner, operatorToken: OPERATOR })

    for (const [jobId, projectDir, expectedRuntime] of [
      ["j_claude", "/srv/apps/claude", "claude"],
      ["j_codex", "/srv/apps/codex", "codex"],
      ["j_opencode", "/srv/apps/opencode", "opencode"],
    ] as const) {
      const res = await built.app.inject({
        method: "POST",
        url: "/trigger",
        headers: { authorization: "Bearer secret" },
        payload: validTrigger({ job_id: jobId, capability: "shared", project_dir: projectDir }),
      })
      expect(res.statusCode).toBe(202)
      expect(res.json().runtime_session_id).toBe(`${expectedRuntime}-sess-${jobId}`)
    }
    expect(launched).toEqual(["claude:j_claude", "codex:j_codex", "opencode:j_opencode"])

    // Legacy claude-only capability refused on codex and opencode (ADR 0020).
    for (const projectDir of ["/srv/apps/codex", "/srv/apps/opencode"]) {
      const refused = await built.app.inject({
        method: "POST",
        url: "/trigger",
        headers: { authorization: "Bearer secret" },
        payload: validTrigger({ job_id: `ref_${projectDir.split("/").at(-1)}`, capability: "claude-only", project_dir: projectDir }),
      })
      expect(refused.statusCode).toBe(403)
      expect(refused.json().code).toBe("capability_runtime_unsupported")
    }

    // Approval-gated codex job routes through /approve to the codex driver.
    const held = await built.app.inject({
      method: "POST",
      url: "/trigger",
      headers: { authorization: "Bearer secret" },
      payload: validTrigger({ job_id: "j_gated_codex", capability: "gated", project_dir: "/srv/apps/codex" }),
    })
    expect(held.statusCode).toBe(202)
    expect(held.json().status).toBe("awaiting_approval")

    const approved = await built.app.inject({
      method: "POST",
      url: "/jobs/j_gated_codex/approve",
      headers: { authorization: `Bearer ${OPERATOR}` },
    })
    expect(approved.statusCode).toBe(200)
    expect(approved.json().runtime_session_id).toBe("codex-sess-j_gated_codex")

    // Missing driver for effective runtime answers 503 runtime_unavailable.
    const claudeOnlyRunner = new JobRunner({
      config,
      jobManager: new JobManager(new InMemoryJobStore()),
      reportTerminalJob: async () => undefined,
      drivers: { claude: fakeDriver("claude", []) },
    })
    const missingDriverApp = await buildTestApp({ config, jobRunner: claudeOnlyRunner })
    const unavailable = await missingDriverApp.app.inject({
      method: "POST",
      url: "/trigger",
      headers: { authorization: "Bearer secret" },
      payload: validTrigger({ job_id: "j_no_codex", capability: "shared", project_dir: "/srv/apps/codex" }),
    })
    expect(unavailable.statusCode).toBe(503)
    expect(unavailable.json().code).toBe("runtime_unavailable")
  })
})
