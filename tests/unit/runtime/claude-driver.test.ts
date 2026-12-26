import { describe, expect, it } from "vitest"
import type { BridgeConfig, CapabilityProfile } from "../../../src/config/types.js"
import { InMemoryJobEventLog } from "../../../src/jobs/events.js"
import { JobManager } from "../../../src/jobs/manager.js"
import type { JobRecord } from "../../../src/jobs/types.js"
import {
  buildClaudeLaunchProfile,
  CLAUDE_SAFETY_FLOOR_DENY,
  createClaudeDriver,
  type ClaudeRuntimeAdapterPort,
} from "../../../src/runtime/claude-driver.js"
import { JobRunner } from "../../../src/runtime/job-runner.js"
import { InMemoryJobStore, testConfig, validTrigger } from "../../integration/fixtures.js"

function claudeConfig(
  profiles: Record<string, Partial<CapabilityProfile>>,
  overrides: Partial<BridgeConfig> = {},
): BridgeConfig {
  const { opencode: _opencode, ...rest } = testConfig()
  return {
    ...rest,
    runtime: { kind: "claude" },
    capability_profiles: Object.fromEntries(
      Object.entries(profiles).map(([name, profile]) => [name, { requires_approval: false, ...profile }]),
    ),
    planning: { plan_annotator_enabled: false, require_approval_for: [] },
    ...overrides,
  }
}

describe("ClaudeDriver (3.3-E2-T2)", () => {
  it("honors explicit profile.claude sections with safety floor and falls back to legacy top-level fields", () => {
    const cfg = claudeConfig({
      explicit: {
        allow: ["Write"],
        deny: ["Edit"],
        max_turns: 99,
        claude: {
          allow: ["Read", "Bash(curl *)", "Bash(git status)"],
          deny: ["Bash(rm *)"],
          max_turns: 7,
          permission_mode: "plan",
        },
      },
      legacy: {
        allow: ["Read", "Read(./.env*)"],
        deny: ["Edit"],
        max_turns: 4,
      },
    })

    const explicit = buildClaudeLaunchProfile(cfg, "explicit")
    expect(explicit.permissionMode).toBe("plan")
    expect(explicit.allowedTools).toEqual(["Read", "Bash(git status)"])
    expect(explicit.disallowedTools).toEqual([...CLAUDE_SAFETY_FLOOR_DENY, "Bash(rm *)"])
    expect(explicit.maxTurns).toBe(7)

    const legacy = buildClaudeLaunchProfile(cfg, "legacy")
    expect(legacy.permissionMode).toBe("dontAsk")
    expect(legacy.allowedTools).toEqual(["Read"])
    expect(legacy.disallowedTools).toEqual([...CLAUDE_SAFETY_FLOOR_DENY, "Edit"])
    expect(legacy.maxTurns).toBe(4)
  })

  it("runs directly inside JobRunner: streams events, records usage/denials, and terminates on stop()", async () => {
    const cfg = claudeConfig({
      work: { claude: { allow: ["Read"], permission_mode: "dontAsk" } },
    })
    const events = new InMemoryJobEventLog()
    const jobs = new JobManager(new InMemoryJobStore(), { events })
    const reports: JobRecord[] = []
    let terminated = 0
    let complete = false

    const adapter: ClaudeRuntimeAdapterPort = {
      async launch() {
        return { ok: true, value: { sessionId: "ses-1" } } as any
      },
      async *observe() {
        if (complete) {
          yield { ok: true, value: { type: "lifecycle", state: "working", detail: "Tool call: Read" } } as any
          yield { ok: true, value: { type: "result_available", result: { outcome: "succeeded", summary: "done" } } } as any
          yield { ok: true, value: { type: "lifecycle", state: "completed", detail: "Claude Code executing" } } as any
        } else {
          yield { ok: true, value: { type: "lifecycle", state: "working", detail: "Claude Code executing" } } as any
        }
      },
      async terminate() {
        terminated += 1
        return { ok: true, value: undefined } as any
      },
      async collectResult() {
        return { ok: true, value: { summary: "claude finished" } } as any
      },
      usageFor() {
        return {
          providerSessionId: "prov-1",
          initialized: true,
          numTurns: 2,
          totalCostUsd: 0.12,
          durationMs: 340,
          resultSubtype: "success",
          errors: [],
          permissionDenials: [{ toolName: "Edit", reason: "denied", source: "result" }],
        }
      },
    }

    const driver = createClaudeDriver({
      config: cfg,
      nodeId: "node-1",
      adapter,
      pollIntervalMs: 1,
      launchProfileFor: () => buildClaudeLaunchProfile(cfg, "work"),
    })
    const runner = new JobRunner({
      config: cfg,
      jobManager: jobs,
      reportTerminalJob: async (job) => void reports.push(job),
      driver,
      events,
    })

    const j1 = await jobs.createJob(validTrigger({ job_id: "j1", capability: "work" }) as JobRecord["trigger"])
    const l1 = await runner.start(j1)
    complete = true
    const t1 = await runner.monitor(l1)
    expect(t1?.status).toBe("completed")
    expect(t1?.runtime).toBe("claude")
    expect(t1?.runtimeSessionId).toBe("prov-1")
    expect(t1?.runtimeResult?.findings[0]?.title).toBe("Tool denied: Edit")
    expect(t1?.runtimeResult?.usage?.permissionDenials).toBe(1)

    complete = false
    const j2 = await jobs.createJob(validTrigger({ job_id: "j2", capability: "work" }) as JobRecord["trigger"])
    const l2 = await runner.start(j2)
    const m2 = runner.monitor(l2)
    expect(await runner.stop("j2", "cancelled by requester")).toBe("stopping")
    const t2 = await m2
    expect(terminated).toBeGreaterThanOrEqual(1)
    expect(t2?.status).toBe("failed")
    expect(t2?.error).toBe("cancelled by requester")
    expect(reports.map((r) => r.id)).toEqual(["j1", "j2"])
  })
})
