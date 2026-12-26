import { describe, expect, it } from "vitest"
import {
  authorizeCapabilityForRuntime,
  capabilityProfileSchema,
  projectConfigSchema,
} from "../../../src/config/schemas.js"

describe("projects[].orchestrator (3.3-E3-T1)", () => {
  it("accepts claude, antigravity, codex, and opencode", () => {
    for (const kind of ["claude", "antigravity", "codex", "opencode"] as const) {
      const parsed = projectConfigSchema.parse({
        id: "proj",
        path: "/srv/proj",
        capabilities: ["investigate"],
        orchestrator: { kind },
      })
      expect(parsed.orchestrator).toEqual({ kind })
    }
  })

  it("rejects unknown orchestrator kinds", () => {
    expect(
      projectConfigSchema.safeParse({
        id: "proj",
        path: "/srv/proj",
        capabilities: ["investigate"],
        orchestrator: { kind: "unknown" },
      }).success,
    ).toBe(false)
  })
})

describe("per-runtime capability profiles (3.3-E2-T3, ADR 0020)", () => {
  it("validates explicit claude, codex, and opencode sections and rejects invalid enums", () => {
    const parsed = capabilityProfileSchema.parse({
      timeout_s: 300,
      claude: { allow: ["Read"], deny: ["Bash(rm *)"], max_turns: 10, permission_mode: "dontAsk" },
      codex: { sandbox: "read-only", approvals_reviewer: "auto-review", approve_for_me: false },
      opencode: {
        agent: "investigator",
        allow_tools: ["read"],
        deny_tools: ["bash"],
        permissions: [{ permission: "external_directory", pattern: "*", action: "deny" }],
      },
    })
    expect(parsed.codex?.sandbox).toBe("read-only")
    expect(parsed.claude?.permission_mode).toBe("dontAsk")
    expect(parsed.opencode?.permissions?.[0]?.action).toBe("deny")

    expect(capabilityProfileSchema.safeParse({ codex: { sandbox: "yolo" } }).success).toBe(false)
    expect(capabilityProfileSchema.safeParse({ claude: { permission_mode: "bypassPermissions" } }).success).toBe(false)
    expect(
      capabilityProfileSchema.safeParse({
        opencode: { permissions: [{ permission: "bash", pattern: "*", action: "always" }] },
      }).success,
    ).toBe(false)
  })

  it("fails closed when capability or runtime section is missing and never applies legacy claude rules to codex/opencode", () => {
    const profiles = {
      legacyClaudeOnly: capabilityProfileSchema.parse({ allow: ["Read"], deny: ["Write"] }),
      codexOnly: capabilityProfileSchema.parse({ codex: { sandbox: "workspace-write" } }),
      opencodeOnly: capabilityProfileSchema.parse({ opencode: { allow_tools: ["read"] } }),
      scriptOnly: capabilityProfileSchema.parse({ script: "scripts/test.sh" }),
      empty: capabilityProfileSchema.parse({ timeout_s: 60 }),
    }

    expect(authorizeCapabilityForRuntime(profiles, "missing", "claude")).toMatchObject({
      ok: false,
      status: 403,
      code: "capability_profile_missing",
    })
    expect(authorizeCapabilityForRuntime(profiles, "legacyClaudeOnly", "claude").ok).toBe(true)
    expect(authorizeCapabilityForRuntime(profiles, "legacyClaudeOnly", "codex")).toMatchObject({
      ok: false,
      status: 403,
      code: "capability_runtime_unsupported",
    })
    expect(authorizeCapabilityForRuntime(profiles, "legacyClaudeOnly", "opencode")).toMatchObject({
      ok: false,
      status: 403,
      code: "capability_runtime_unsupported",
    })
    expect(authorizeCapabilityForRuntime(profiles, "codexOnly", "codex").ok).toBe(true)
    expect(authorizeCapabilityForRuntime(profiles, "opencodeOnly", "opencode").ok).toBe(true)
    expect(authorizeCapabilityForRuntime(profiles, "empty", "claude")).toMatchObject({
      ok: false,
      status: 403,
      code: "capability_runtime_unsupported",
    })
    for (const runtime of ["claude", "codex", "opencode"] as const) {
      expect(authorizeCapabilityForRuntime(profiles, "scriptOnly", runtime).ok).toBe(true)
    }
  })
})
