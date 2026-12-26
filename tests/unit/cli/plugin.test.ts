import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parseAntigravityPluginList, parsePluginList, runPluginCommand, type PluginCommandDeps } from "../../../src/cli/plugin.js"
import type { ProcessResult, ProcessRunner } from "../../../src/host/types.js"

type Responder = (argv: readonly string[]) => Partial<ProcessResult> | undefined

function harness(responder: Responder, confirm?: (m: string) => Promise<boolean>) {
  const argvs: string[][] = []
  const out: string[] = []
  const err: string[] = []
  const runner: ProcessRunner = {
    exec: async (argv) => {
      argvs.push([...argv])
      const r = responder(argv) ?? {}
      return { exitCode: "exitCode" in r ? (r.exitCode as number) : 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
    },
  }
  const deps: PluginCommandDeps = {
    runner,
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    packageRoot: "/pkg/root",
    version: "3.0.0",
    confirm,
  }
  return { deps, argvs, out: () => out.join(""), err: () => err.join("") }
}

const joined = (argvs: string[][]) => argvs.map((a) => a.join(" "))

describe("aibr plugin install claude", () => {
  it("fresh install adds the bundled marketplace then installs", async () => {
    const h = harness(() => ({}))
    const code = await runPluginCommand(["install", "claude", "--scope", "project"], h.deps)
    expect(code).toBe(0)
    expect(joined(h.argvs)).toEqual([
      "claude --version",
      "claude plugin --help",
      "claude plugin marketplace add /pkg/root --scope project",
      "claude plugin install aibridge@aibridge --scope project -y",
    ])
  })

  it("is idempotent: an already-added marketplace is refreshed, not an error", async () => {
    const h = harness((argv) => {
      if (argv.includes("add")) return { exitCode: 1, stderr: "Marketplace 'aibridge' is already added" }
      if (argv.includes("install")) return { exitCode: 1, stderr: "Plugin already installed" }
      return undefined
    })
    const code = await runPluginCommand(["install", "claude"], h.deps)
    expect(code).toBe(0)
    const cmds = joined(h.argvs)
    expect(cmds).toContain("claude plugin marketplace update aibridge")
    expect(cmds).toContain("claude plugin update aibridge@aibridge --scope user")
  })

  it("uses the github marketplace pinned to the CLI version", async () => {
    const h = harness(() => ({}))
    await runPluginCommand(["install", "claude", "--marketplace", "github"], h.deps)
    expect(joined(h.argvs)).toContain("claude plugin marketplace add nyugennguyen/AIBridge#v3.0.0 --scope user")
  })

  it("surfaces a real marketplace-add failure with exit 1", async () => {
    const h = harness((argv) => (argv.includes("add") ? { exitCode: 1, stderr: "disk full" } : undefined))
    expect(await runPluginCommand(["install", "claude"], h.deps)).toBe(1)
    expect(h.err()).toContain("disk full")
  })

  it("missing claude exits 2 with an install hint", async () => {
    const h = harness(() => ({ exitCode: null as unknown as number, stderr: "ENOENT" }))
    expect(await runPluginCommand(["install", "claude"], h.deps)).toBe(2)
    expect(h.err()).toMatch(/Install it first/)
  })

  it("too-old claude exits 3 and prints the manual steps", async () => {
    const h = harness((argv) => (argv[1] === "plugin" ? { exitCode: 1, stderr: "error: unknown command 'plugin'" } : undefined))
    expect(await runPluginCommand(["install", "claude", "--scope", "user"], h.deps)).toBe(3)
    expect(h.err()).toContain("/plugin marketplace add /pkg/root")
    expect(h.err()).toContain("/plugin install aibridge@aibridge")
    expect(joined(h.argvs).some((c) => c.includes("install aibridge"))).toBe(false)
  })

  it("rejects bad scope and unknown targets with a usage exit", async () => {
    const h = harness(() => ({}))
    expect(await runPluginCommand(["install", "claude", "--scope", "galaxy"], h.deps)).toBe(64)
    expect(await runPluginCommand(["install", "unknown-harness"], h.deps)).toBe(64)
    expect(h.argvs).toHaveLength(0)
  })

  it("--deny-secrets prints rules only after confirmation and never writes", async () => {
    const yes = harness(() => ({}), async () => true)
    await runPluginCommand(["install", "claude", "--deny-secrets"], yes.deps)
    expect(yes.out()).toContain('"deny"')
    expect(yes.out()).toContain("secrets")

    const no = harness(() => ({}), async () => false)
    await runPluginCommand(["install", "claude", "--deny-secrets"], no.deps)
    expect(no.out()).not.toContain('"deny"')
    // only claude CLI invocations; nothing touches settings files
    expect(joined(yes.argvs).every((c) => c.startsWith("claude "))).toBe(true)
  })
})

describe("aibr plugin status/uninstall claude", () => {
  const LIST = [
    "Installed plugins:",
    "",
    "  ❯ other@somewhere",
    "    Version: 1.0.0",
    "    Scope: user",
    "    Status: ✔ enabled",
    "",
    "  ❯ aibridge@aibridge",
    "    Version: 3.0.0",
    "    Scope: project",
    "    Status: ✔ enabled",
    "",
  ].join("\n")

  it("parses the aibridge block, not its neighbours", () => {
    expect(parsePluginList(LIST)).toEqual({ installed: true, version: "3.0.0", scope: "project", status: "✔ enabled" })
    expect(parsePluginList("Built-in plugins:\n  ❯ x@builtin\n    Status: ✔ enabled")).toEqual({ installed: false })
  })

  it("status prints version, scope and state", async () => {
    const h = harness((argv) => (argv.includes("list") ? { stdout: LIST } : undefined))
    expect(await runPluginCommand(["status", "claude"], h.deps)).toBe(0)
    expect(h.out()).toContain("version 3.0.0")
    expect(h.out()).toContain("scope project")
  })

  it("status reports not installed", async () => {
    const h = harness((argv) => (argv.includes("list") ? { stdout: "nothing" } : undefined))
    expect(await runPluginCommand(["status", "claude"], h.deps)).toBe(0)
    expect(h.out()).toContain("not installed")
  })

  it("uninstall runs the CLI with the scope", async () => {
    const h = harness(() => ({}))
    expect(await runPluginCommand(["uninstall", "claude", "-s", "local"], h.deps)).toBe(0)
    expect(joined(h.argvs)).toContain("claude plugin uninstall aibridge@aibridge --scope local -y")
  })

  it("uninstall of a missing plugin is a no-op success", async () => {
    const h = harness((argv) => (argv.includes("uninstall") ? { exitCode: 1, stderr: "Plugin not installed" } : undefined))
    expect(await runPluginCommand(["uninstall", "claude"], h.deps)).toBe(0)
  })
})

describe("aibr plugin install/status/uninstall antigravity", () => {
  const AGY_LIST = JSON.stringify([
    { name: "demolab", enabled: true, version: "1.1.0", path: "/home/t/.gemini/config/plugins/demolab" },
    { name: "aibridge", enabled: true, version: "3.2.2", path: "/home/t/.gemini/config/plugins/aibridge" },
  ])

  it("fresh install checks agy and installs from the bundled plugin directory", async () => {
    const h = harness(() => ({}))
    const code = await runPluginCommand(["install", "antigravity"], h.deps)
    expect(code).toBe(0)
    expect(joined(h.argvs)).toEqual([
      "agy --version",
      "agy plugin help",
      "agy plugin install /pkg/root/plugins/antigravity/aibridge",
    ])
    expect(h.out()).toContain("Installed aibridge for Antigravity")
  })

  it("is idempotent: already-installed plugin is uninstalled then reinstalled", async () => {
    let calls = 0
    const h = harness((argv) => {
      if (argv[2] === "install") {
        calls += 1
        if (calls === 1) return { exitCode: 1, stderr: "Plugin aibridge is already installed" }
      }
      return undefined
    })
    const code = await runPluginCommand(["install", "antigravity"], h.deps)
    expect(code).toBe(0)
    expect(joined(h.argvs)).toEqual([
      "agy --version",
      "agy plugin help",
      "agy plugin install /pkg/root/plugins/antigravity/aibridge",
      "agy plugin uninstall aibridge",
      "agy plugin install /pkg/root/plugins/antigravity/aibridge",
    ])
  })

  it("surfaces real install failure with exit 1", async () => {
    const h = harness((argv) => (argv[2] === "install" ? { exitCode: 1, stderr: "permission denied" } : undefined))
    expect(await runPluginCommand(["install", "antigravity"], h.deps)).toBe(1)
    expect(h.err()).toContain("permission denied")
  })

  it("missing agy exits 2 with an install hint", async () => {
    const h = harness(() => ({ exitCode: null as unknown as number, stderr: "ENOENT" }))
    expect(await runPluginCommand(["install", "antigravity"], h.deps)).toBe(2)
    expect(h.err()).toContain("agy")
  })

  it("too-old agy exits 3 and prints manual copy steps", async () => {
    const h = harness((argv) => (argv[1] === "plugin" ? { exitCode: 1, stderr: "error: unknown command 'plugin'" } : undefined))
    expect(await runPluginCommand(["install", "antigravity"], h.deps)).toBe(3)
    expect(h.err()).toContain("/pkg/root/plugins/antigravity/aibridge")
    expect(h.err()).toContain("~/.gemini/config/plugins/aibridge")
  })

  it("rejects unsupported flags for antigravity with usage exit 64", async () => {
    const h = harness(() => ({}))
    expect(await runPluginCommand(["install", "antigravity", "--scope", "project"], h.deps)).toBe(64)
    expect(await runPluginCommand(["install", "antigravity", "--marketplace", "github"], h.deps)).toBe(64)
    expect(await runPluginCommand(["install", "antigravity", "--deny-secrets"], h.deps)).toBe(64)
    expect(h.argvs).toHaveLength(0)
  })

  it("parses agy plugin list --json cleanly", () => {
    expect(parseAntigravityPluginList(AGY_LIST)).toEqual({
      installed: true,
      version: "3.2.2",
      scope: "user",
      status: "enabled",
    })
    expect(
      parseAntigravityPluginList(JSON.stringify([{ name: "other", enabled: false, path: "/x/aibridge" }])),
    ).toEqual({
      installed: true,
      version: undefined,
      scope: "user",
      status: "disabled",
    })
    expect(parseAntigravityPluginList("[]")).toEqual({ installed: false })
    expect(parseAntigravityPluginList("not json")).toEqual({ installed: false })
  })

  it("status reports installed version/scope/state and not installed", async () => {
    const installed = harness((argv) => (argv.includes("list") ? { stdout: AGY_LIST } : undefined))
    expect(await runPluginCommand(["status", "antigravity"], installed.deps)).toBe(0)
    expect(installed.out()).toContain("version 3.2.2")
    expect(installed.out()).toContain("scope user")
    expect(installed.out()).toContain("enabled")

    const missing = harness((argv) => (argv.includes("list") ? { stdout: "[]" } : undefined))
    expect(await runPluginCommand(["status", "antigravity"], missing.deps)).toBe(0)
    expect(missing.out()).toContain("not installed")
  })

  it("uninstall runs agy plugin uninstall and treats missing as no-op success", async () => {
    const ok = harness(() => ({}))
    expect(await runPluginCommand(["uninstall", "antigravity"], ok.deps)).toBe(0)
    expect(joined(ok.argvs)).toContain("agy plugin uninstall aibridge")

    const missing = harness((argv) => (argv.includes("uninstall") ? { exitCode: 1, stderr: "Plugin not found" } : undefined))
    expect(await runPluginCommand(["uninstall", "antigravity"], missing.deps)).toBe(0)
  })
})

describe("aibr plugin codex & opencode (3.3-E3-T2)", () => {
  function tempDeps(responder: Responder) {
    const root = mkdtempSync(join(tmpdir(), "aibr-plugin-rt-"))
    const homeDir = join(root, "home")
    const cwd = join(root, "proj")
    const h = harness(responder)
    const deps: PluginCommandDeps = {
      ...h.deps,
      packageRoot: process.cwd(),
      aibrExecutable: "/opt/bin/aibr",
      homeDir,
      cwd,
    }
    return { ...h, deps, root, homeDir, cwd }
  }

  it("installs, checks status, and uninstalls codex MCP + SKILL.md (user & project scope)", async () => {
    const h = tempDeps((argv) => (argv[0] === "codex" && argv[2] === "get" ? { exitCode: 0, stdout: "aibridge" } : {}))
    expect(await runPluginCommand(["install", "codex"], h.deps)).toBe(0)
    expect(joined(h.argvs)).toContain("codex mcp add aibridge -- /opt/bin/aibr mcp serve")
    const userSkill = join(h.homeDir, ".agents/skills/aibridge-dispatch/SKILL.md")
    expect(existsSync(userSkill)).toBe(true)

    expect(await runPluginCommand(["status", "codex"], h.deps)).toBe(0)
    expect(h.out()).toContain("installed, skill installed")

    expect(await runPluginCommand(["uninstall", "codex"], h.deps)).toBe(0)
    expect(joined(h.argvs)).toContain("codex mcp remove aibridge")
    expect(existsSync(userSkill)).toBe(false)

    // Project scope installs under cwd/.agents/skills.
    expect(await runPluginCommand(["install", "codex", "--scope", "project"], h.deps)).toBe(0)
    expect(existsSync(join(h.cwd, ".agents/skills/aibridge-dispatch/SKILL.md"))).toBe(true)

    // Invalid flags & missing CLI.
    expect(await runPluginCommand(["install", "codex", "--scope", "local"], h.deps)).toBe(64)
    expect(await runPluginCommand(["install", "codex", "--deny-secrets"], h.deps)).toBe(64)
    const missing = tempDeps(() => ({ exitCode: 127, stderr: "not found" }))
    expect(await runPluginCommand(["install", "codex"], missing.deps)).toBe(2)
  })

  it("installs, checks status, and cleanly uninstalls opencode MCP + SKILL.md without clobbering other keys", async () => {
    const h = tempDeps((argv) => (argv[0] === "opencode" && argv[2] === "list" ? { stdout: "aibridge  local  enabled" } : {}))
    expect(await runPluginCommand(["install", "opencode"], h.deps)).toBe(0)
    expect(joined(h.argvs)).toContain("opencode mcp add --global aibridge -- /opt/bin/aibr mcp serve")
    const userSkill = join(h.homeDir, ".config/opencode/skills/aibridge-dispatch/SKILL.md")
    expect(existsSync(userSkill)).toBe(true)

    expect(await runPluginCommand(["status", "opencode"], h.deps)).toBe(0)
    expect(h.out()).toContain("installed, skill installed")

    // Seed opencode.json with another MCP server and verify uninstall keeps it.
    const cfgPath = join(h.homeDir, ".config/opencode/opencode.json")
    writeFileSync(cfgPath, JSON.stringify({ theme: "dark", mcp: { aibridge: { type: "local" }, other: { type: "local" } } }, null, 2))
    expect(await runPluginCommand(["uninstall", "opencode"], h.deps)).toBe(0)
    expect(existsSync(userSkill)).toBe(false)
    expect(JSON.parse(readFileSync(cfgPath, "utf8"))).toEqual({ theme: "dark", mcp: { other: { type: "local" } } })

    // Project scope omits --global.
    const proj = tempDeps(() => ({}))
    expect(await runPluginCommand(["install", "opencode", "--scope", "project"], proj.deps)).toBe(0)
    expect(joined(proj.argvs)).toContain("opencode mcp add aibridge -- /opt/bin/aibr mcp serve")
    expect(existsSync(join(proj.cwd, ".opencode/skills/aibridge-dispatch/SKILL.md"))).toBe(true)

    const missing = tempDeps(() => ({ exitCode: 127, stderr: "not found" }))
    expect(await runPluginCommand(["install", "opencode"], missing.deps)).toBe(2)
  })
})
