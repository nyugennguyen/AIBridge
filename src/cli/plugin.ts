/**
 * `aibr plugin install|uninstall|status <claude|antigravity|codex|opencode> [flags]`
 *
 * Drives the `claude plugin ...`, `agy plugin ...`, `codex mcp ...`, or
 * `opencode mcp ...` CLI through an injectable ProcessRunner. Never reads or
 * writes ~/.claude* or ~/.gemini* files itself; installs the single-source
 * dispatch SKILL.md for Codex and OpenCode.
 *
 * Registration in src/cli.ts (done by the coordinator):
 *   aibr plugin <install|uninstall|status> <claude|antigravity|codex|opencode> [flags]
 *     -> process.exitCode = await runPluginCommand(args)   // args after "plugin"
 */
import { existsSync } from "node:fs"
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { BunProcessRunner } from "../host/runtime.js"
import type { ProcessRunner } from "../host/types.js"
import { CLI_VERSION } from "../version.js"

export const PLUGIN_NAME = "aibridge"
export const MARKETPLACE_NAME = "aibridge"
export const PLUGIN_ID = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`
export const GITHUB_MARKETPLACE_SOURCE = "nyugennguyen/AIBridge"
export const ANTIGRAVITY_PLUGIN_REL_PATH = "plugins/antigravity/aibridge"
export const DISPATCH_SKILL_REL_PATH = "plugins/aibridge/skills/aibridge-dispatch/SKILL.md"

export type PluginTarget = "claude" | "antigravity" | "codex" | "opencode"

export const EXIT_OK = 0
export const EXIT_FAILURE = 1
export const EXIT_CLAUDE_MISSING = 2
export const EXIT_CLAUDE_TOO_OLD = 3
export const EXIT_USAGE = 64

export interface PluginCommandDeps {
  readonly runner: ProcessRunner
  readonly stdout: (text: string) => void
  readonly stderr: (text: string) => void
  /** Root of the installed package (the bundled marketplace directory). */
  readonly packageRoot: string
  readonly version: string
  /** Resolved absolute path to the `aibr` entrypoint (used by Codex/OpenCode MCP registration). */
  readonly aibrExecutable?: string
  /** Home directory for user-scope skill/config paths (injectable for tests). */
  readonly homeDir?: string
  /** Working directory for project-scope skill/config paths (injectable for tests). */
  readonly cwd?: string
  /** Interactive yes/no; only used by --deny-secrets. Absent means "no". */
  readonly confirm?: (message: string) => Promise<boolean>
}

export function resolveAibrExecutable(packageRoot: string): string {
  const argv1 = process.argv[1]
  if (typeof argv1 === "string" && isAbsolute(argv1) && existsSync(argv1)) return argv1
  return resolve(packageRoot, "dist/cli.js")
}

/** Package root: the first ancestor of this module that has a package.json. */
export function resolvePackageRoot(fromUrl: string = import.meta.url): string {
  let dir = dirname(fileURLToPath(fromUrl))
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(resolve(dir, "package.json"))) return dir
    dir = dirname(dir)
  }
  return resolve(dirname(fileURLToPath(fromUrl)), "../..")
}

export function defaultPluginDeps(): PluginCommandDeps {
  return {
    runner: new BunProcessRunner(),
    stdout: (text) => {
      process.stdout.write(text)
    },
    stderr: (text) => {
      process.stderr.write(text)
    },
    packageRoot: resolvePackageRoot(),
    version: CLI_VERSION,
    confirm: async (message) => {
      if (!process.stdin.isTTY) return false
      const { createInterface } = await import("node:readline/promises")
      const rl = createInterface({ input: process.stdin, output: process.stderr })
      try {
        return /^y(es)?$/i.test((await rl.question(`${message} [y/N] `)).trim())
      } finally {
        rl.close()
      }
    },
  }
}

type Scope = "user" | "project" | "local"
type MarketplaceKind = "bundled" | "github"

interface ParsedArgs {
  readonly action: "install" | "uninstall" | "status"
  readonly target: PluginTarget
  readonly scope: Scope
  readonly marketplace: MarketplaceKind
  readonly denySecrets: boolean
}

function parseArgs(args: readonly string[]): ParsedArgs | string {
  const [action, target, ...rest] = args
  if (action !== "install" && action !== "uninstall" && action !== "status") {
    return "Usage: aibr plugin <install|uninstall|status> <claude|antigravity|codex|opencode> [--scope user|project|local] [--marketplace bundled|github] [--deny-secrets]"
  }
  if (target !== "claude" && target !== "antigravity" && target !== "codex" && target !== "opencode") {
    return `Unsupported plugin target "${target ?? ""}". Supported targets: claude, antigravity, codex, opencode.`
  }
  let scope: Scope = "user"
  let scopeExplicit = false
  let marketplace: MarketplaceKind = "bundled"
  let marketplaceExplicit = false
  let denySecrets = false
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] as string
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined]
    const value = () => inline ?? rest[++i]
    if (flag === "--scope" || flag === "-s") {
      const v = value()
      if (v !== "user" && v !== "project" && v !== "local") return `Invalid --scope "${v ?? ""}": use user, project or local.`
      scope = v
      scopeExplicit = true
    } else if (flag === "--marketplace") {
      const v = value()
      if (v !== "bundled" && v !== "github") return `Invalid --marketplace "${v ?? ""}": use bundled or github.`
      marketplace = v
      marketplaceExplicit = true
    } else if (flag === "--deny-secrets") {
      denySecrets = true
    } else {
      return `Unknown option: ${arg}`
    }
  }
  if (target === "antigravity") {
    if (scopeExplicit && scope !== "user") {
      return "Antigravity plugin install only supports --scope user (`agy plugin` installs into ~/.gemini/config/plugins; for project scope, link plugins/antigravity/aibridge into .agents/plugins/aibridge)."
    }
    if (marketplaceExplicit && marketplace !== "bundled") {
      return "Antigravity plugin install only supports --marketplace bundled (installs from the bundled plugin directory)."
    }
    if (denySecrets) {
      return "--deny-secrets is only supported for the \"claude\" target."
    }
  }
  if (target === "codex" || target === "opencode") {
    if (scopeExplicit && scope === "local") {
      return `${target} plugin install supports --scope user or --scope project (not local).`
    }
    if (marketplaceExplicit && marketplace !== "bundled") {
      return `${target} plugin install only supports --marketplace bundled.`
    }
    if (denySecrets) {
      return "--deny-secrets is only supported for the \"claude\" target."
    }
  }
  return { action, target, scope, marketplace, denySecrets }
}

function claudeManualSteps(source: string, scope: Scope): string {
  return [
    "Your Claude Code is too old for the `claude plugin` command. Install the plugin manually from inside Claude Code:",
    `  /plugin marketplace add ${source}`,
    `  /plugin install ${PLUGIN_ID}`,
    `(scope: ${scope}; update Claude Code to automate this)`,
    "",
  ].join("\n")
}

function antigravityManualSteps(pluginDir: string): string {
  return [
    "Your Antigravity CLI is too old for the `agy plugin` command. Install the plugin manually by copying:",
    `  cp -r ${pluginDir} ~/.gemini/config/plugins/${PLUGIN_NAME}`,
    "(or update Antigravity CLI to automate this)",
    "",
  ].join("\n")
}

export interface PluginStatus {
  readonly installed: boolean
  readonly version?: string
  readonly scope?: string
  readonly status?: string
}

/** Parse the human `claude plugin list` output for the aibridge entry. */
export function parsePluginList(output: string): PluginStatus {
  const lines = output.split(/\r?\n/)
  const start = lines.findIndex((l) => l.includes(PLUGIN_ID))
  if (start < 0) return { installed: false }
  const block: string[] = [lines[start] as string]
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] as string
    if (line.trim() === "" || line.includes("❯") || /@[\w.-]+\s*$/.test(line.trim())) break
    block.push(line)
  }
  const text = block.join("\n")
  const pick = (label: string) => new RegExp(`${label}:\\s*([^\\n]+)`, "i").exec(text)?.[1]?.trim()
  const version = pick("Version") ?? /@[\w.-]+\s+v?(\d+\.\d+\.\d+[\w.-]*)/.exec(text)?.[1]
  return { installed: true, version, scope: pick("Scope"), status: pick("Status") }
}

/** Parse `agy plugin list --json` output for the aibridge entry. */
export function parseAntigravityPluginList(output: string): PluginStatus {
  let entries: unknown
  try {
    entries = JSON.parse(output)
  } catch {
    return { installed: false }
  }
  if (!Array.isArray(entries)) return { installed: false }
  const match = entries.find((item): item is Record<string, unknown> => {
    if (!item || typeof item !== "object") return false
    const record = item as Record<string, unknown>
    return record.name === PLUGIN_NAME || (typeof record.path === "string" && basename(record.path) === PLUGIN_NAME)
  })
  if (!match) return { installed: false }
  return {
    installed: true,
    version: typeof match.version === "string" ? match.version : undefined,
    scope: "user",
    status: match.enabled === false ? "disabled" : "enabled",
  }
}

interface PluginTargetAdapter {
  preflight(deps: PluginCommandDeps, parsed: ParsedArgs): Promise<number | null>
  install(deps: PluginCommandDeps, parsed: ParsedArgs): Promise<number>
  uninstall(deps: PluginCommandDeps, parsed: ParsedArgs): Promise<number>
  status(deps: PluginCommandDeps, parsed: ParsedArgs): Promise<number>
}

const claudeAdapter: PluginTargetAdapter = {
  async preflight(deps, parsed) {
    const source = parsed.marketplace === "bundled" ? deps.packageRoot : `${GITHUB_MARKETPLACE_SOURCE}#v${deps.version}`
    const claudeVersion = await deps.runner.exec(["claude", "--version"], { timeoutMs: 15_000 })
    if (claudeVersion.exitCode !== 0) {
      deps.stderr("Claude Code (`claude`) was not found on PATH. Install it first: https://docs.claude.com/en/docs/claude-code/setup\n")
      return EXIT_CLAUDE_MISSING
    }
    const pluginHelp = await deps.runner.exec(["claude", "plugin", "--help"], { timeoutMs: 15_000 })
    if (pluginHelp.exitCode !== 0 || /unknown command/i.test(pluginHelp.stderr)) {
      deps.stderr(claudeManualSteps(source, parsed.scope))
      return EXIT_CLAUDE_TOO_OLD
    }
    return null
  },

  async install(deps, parsed) {
    const source = parsed.marketplace === "bundled" ? deps.packageRoot : `${GITHUB_MARKETPLACE_SOURCE}#v${deps.version}`
    return installClaude(deps, parsed.scope, source, parsed.denySecrets)
  },

  uninstall(deps, parsed) {
    return uninstallClaude(deps, parsed.scope)
  },

  status(deps) {
    return statusClaude(deps)
  },
}

const antigravityAdapter: PluginTargetAdapter = {
  async preflight(deps) {
    const pluginDir = resolve(deps.packageRoot, ANTIGRAVITY_PLUGIN_REL_PATH)
    const agyVersion = await deps.runner.exec(["agy", "--version"], { timeoutMs: 15_000 })
    if (agyVersion.exitCode !== 0) {
      deps.stderr("Antigravity CLI (`agy`) was not found on PATH. Install Antigravity CLI first.\n")
      return EXIT_CLAUDE_MISSING
    }
    const pluginHelp = await deps.runner.exec(["agy", "plugin", "help"], { timeoutMs: 15_000 })
    if (pluginHelp.exitCode !== 0 || /unknown command/i.test(pluginHelp.stderr)) {
      deps.stderr(antigravityManualSteps(pluginDir))
      return EXIT_CLAUDE_TOO_OLD
    }
    return null
  },

  async install(deps) {
    const pluginDir = resolve(deps.packageRoot, ANTIGRAVITY_PLUGIN_REL_PATH)
    const res = await deps.runner.exec(["agy", "plugin", "install", pluginDir], { timeoutMs: 120_000 })
    if (res.exitCode === 0) {
      deps.stdout(`Installed ${PLUGIN_NAME} for Antigravity (user scope). Start a new Antigravity session to load it.\n`)
      return EXIT_OK
    }
    if (/already/i.test(`${res.stderr}\n${res.stdout}`)) {
      deps.stdout(`${PLUGIN_NAME} is already installed; refreshing it.\n`)
      const removed = await deps.runner.exec(["agy", "plugin", "uninstall", PLUGIN_NAME], { timeoutMs: 120_000 })
      if (removed.exitCode !== 0) return failure(deps, "agy plugin uninstall", removed)
      const reinstalled = await deps.runner.exec(["agy", "plugin", "install", pluginDir], { timeoutMs: 120_000 })
      if (reinstalled.exitCode !== 0) return failure(deps, "agy plugin install", reinstalled)
      deps.stdout(`Updated ${PLUGIN_NAME} for Antigravity (user scope). Start a new Antigravity session to load it.\n`)
      return EXIT_OK
    }
    return failure(deps, "agy plugin install", res)
  },

  async uninstall(deps) {
    const res = await deps.runner.exec(["agy", "plugin", "uninstall", PLUGIN_NAME], { timeoutMs: 120_000 })
    if (res.exitCode === 0) {
      deps.stdout(`Uninstalled ${PLUGIN_NAME} from Antigravity (user scope).\n`)
      return EXIT_OK
    }
    if (/not (installed|found)/i.test(`${res.stderr}\n${res.stdout}`)) {
      deps.stdout(`${PLUGIN_NAME} is not installed in Antigravity; nothing to do.\n`)
      return EXIT_OK
    }
    return failure(deps, "agy plugin uninstall", res)
  },

  async status(deps) {
    const list = await deps.runner.exec(["agy", "plugin", "list", "--json"], { timeoutMs: 30_000 })
    if (list.exitCode !== 0) return failure(deps, "agy plugin list", list)
    const parsed = parseAntigravityPluginList(list.stdout)
    if (!parsed.installed) {
      deps.stdout(`${PLUGIN_NAME}: not installed\n`)
      return EXIT_OK
    }
    deps.stdout(
      `${PLUGIN_NAME}: installed` +
        `${parsed.version ? ` version ${parsed.version}` : ""}` +
        `${parsed.scope ? `, scope ${parsed.scope}` : ""}` +
        `${parsed.status ? `, ${parsed.status}` : ""}\n`,
    )
    return EXIT_OK
  },
}

async function installDispatchSkill(deps: PluginCommandDeps, targetDir: string): Promise<void> {
  const src = resolve(deps.packageRoot, DISPATCH_SKILL_REL_PATH)
  if (!existsSync(src)) return
  await mkdir(targetDir, { recursive: true })
  await copyFile(src, resolve(targetDir, "SKILL.md"))
}

function codexSkillDir(deps: PluginCommandDeps, scope: Scope): string {
  const base = scope === "project" ? (deps.cwd ?? process.cwd()) : (deps.homeDir ?? homedir())
  return resolve(base, ".agents/skills/aibridge-dispatch")
}

function opencodeSkillDir(deps: PluginCommandDeps, scope: Scope): string {
  const base = scope === "project" ? (deps.cwd ?? process.cwd()) : (deps.homeDir ?? homedir())
  return scope === "project"
    ? resolve(base, ".opencode/skills/aibridge-dispatch")
    : resolve(base, ".config/opencode/skills/aibridge-dispatch")
}

function opencodeConfigPath(deps: PluginCommandDeps, scope: Scope): string {
  return scope === "project"
    ? resolve(deps.cwd ?? process.cwd(), "opencode.json")
    : resolve(deps.homeDir ?? homedir(), ".config/opencode/opencode.json")
}

const codexAdapter: PluginTargetAdapter = {
  async preflight(deps) {
    const version = await deps.runner.exec(["codex", "--version"], { timeoutMs: 15_000 })
    if (version.exitCode !== 0) {
      deps.stderr("Codex CLI (`codex`) was not found on PATH. Install it first: https://github.com/openai/codex\n")
      return EXIT_CLAUDE_MISSING
    }
    return null
  },

  async install(deps, parsed) {
    const aibrBin = deps.aibrExecutable ?? resolveAibrExecutable(deps.packageRoot)
    const addArgs = ["codex", "mcp", "add", PLUGIN_NAME, "--", aibrBin, "mcp", "serve"]
    let res = await deps.runner.exec(addArgs, { timeoutMs: 60_000 })
    if (res.exitCode !== 0 && /already|exists/i.test(`${res.stderr}\n${res.stdout}`)) {
      deps.stdout(`${PLUGIN_NAME} MCP server is already configured in Codex; refreshing it.\n`)
      const removed = await deps.runner.exec(["codex", "mcp", "remove", PLUGIN_NAME], { timeoutMs: 60_000 })
      if (removed.exitCode !== 0) return failure(deps, "codex mcp remove", removed)
      res = await deps.runner.exec(addArgs, { timeoutMs: 60_000 })
    }
    if (res.exitCode !== 0) return failure(deps, "codex mcp add", res)
    await installDispatchSkill(deps, codexSkillDir(deps, parsed.scope))
    deps.stdout(`Installed ${PLUGIN_NAME} MCP server and dispatch skill for Codex (${parsed.scope} scope).\n`)
    return EXIT_OK
  },

  async uninstall(deps, parsed) {
    const res = await deps.runner.exec(["codex", "mcp", "remove", PLUGIN_NAME], { timeoutMs: 60_000 })
    if (res.exitCode !== 0 && !/not found|does not exist|no mcp server/i.test(`${res.stderr}\n${res.stdout}`)) {
      return failure(deps, "codex mcp remove", res)
    }
    await rm(codexSkillDir(deps, parsed.scope), { recursive: true, force: true })
    deps.stdout(`Uninstalled ${PLUGIN_NAME} from Codex (${parsed.scope} scope).\n`)
    return EXIT_OK
  },

  async status(deps, parsed) {
    const res = await deps.runner.exec(["codex", "mcp", "get", PLUGIN_NAME], { timeoutMs: 30_000 })
    const mcpInstalled = res.exitCode === 0
    const skillInstalled = existsSync(resolve(codexSkillDir(deps, parsed.scope), "SKILL.md"))
    if (!mcpInstalled && !skillInstalled) {
      deps.stdout(`${PLUGIN_NAME}: not installed\n`)
      return EXIT_OK
    }
    deps.stdout(
      `${PLUGIN_NAME}: ${mcpInstalled ? "installed" : "mcp missing"}, skill ${skillInstalled ? "installed" : "missing"} (${parsed.scope} scope)\n`,
    )
    return EXIT_OK
  },
}

const opencodeAdapter: PluginTargetAdapter = {
  async preflight(deps) {
    const version = await deps.runner.exec(["opencode", "--version"], { timeoutMs: 15_000 })
    if (version.exitCode !== 0) {
      deps.stderr("OpenCode CLI (`opencode`) was not found on PATH. Install it first: https://opencode.ai\n")
      return EXIT_CLAUDE_MISSING
    }
    return null
  },

  async install(deps, parsed) {
    const aibrBin = deps.aibrExecutable ?? resolveAibrExecutable(deps.packageRoot)
    const addArgs = [
      "opencode",
      "mcp",
      "add",
      ...(parsed.scope === "user" ? ["--global"] : []),
      PLUGIN_NAME,
      "--",
      aibrBin,
      "mcp",
      "serve",
    ]
    const res = await deps.runner.exec(addArgs, { timeoutMs: 60_000 })
    if (res.exitCode !== 0 && !/already|exists/i.test(`${res.stderr}\n${res.stdout}`)) {
      return failure(deps, "opencode mcp add", res)
    }
    await installDispatchSkill(deps, opencodeSkillDir(deps, parsed.scope))
    deps.stdout(`Installed ${PLUGIN_NAME} MCP server and dispatch skill for OpenCode (${parsed.scope} scope).\n`)
    return EXIT_OK
  },

  async uninstall(deps, parsed) {
    const cfgPath = opencodeConfigPath(deps, parsed.scope)
    if (existsSync(cfgPath)) {
      try {
        const parsedJson = JSON.parse(await readFile(cfgPath, "utf8")) as Record<string, unknown>
        const mcp = parsedJson.mcp
        if (mcp && typeof mcp === "object" && !Array.isArray(mcp) && Object.hasOwn(mcp, PLUGIN_NAME)) {
          delete (mcp as Record<string, unknown>)[PLUGIN_NAME]
          await writeFile(cfgPath, `${JSON.stringify(parsedJson, null, 2)}\n`, "utf8")
        }
      } catch (error) {
        deps.stderr(`Failed to update ${cfgPath}: ${error instanceof Error ? error.message : String(error)}\n`)
        return EXIT_FAILURE
      }
    }
    await rm(opencodeSkillDir(deps, parsed.scope), { recursive: true, force: true })
    deps.stdout(`Uninstalled ${PLUGIN_NAME} from OpenCode (${parsed.scope} scope).\n`)
    return EXIT_OK
  },

  async status(deps, parsed) {
    const list = await deps.runner.exec(["opencode", "mcp", "list"], { timeoutMs: 30_000 })
    if (list.exitCode !== 0) return failure(deps, "opencode mcp list", list)
    const mcpInstalled = new RegExp(`\\b${PLUGIN_NAME}\\b`).test(list.stdout)
    const skillInstalled = existsSync(resolve(opencodeSkillDir(deps, parsed.scope), "SKILL.md"))
    if (!mcpInstalled && !skillInstalled) {
      deps.stdout(`${PLUGIN_NAME}: not installed\n`)
      return EXIT_OK
    }
    deps.stdout(
      `${PLUGIN_NAME}: ${mcpInstalled ? "installed" : "mcp missing"}, skill ${skillInstalled ? "installed" : "missing"} (${parsed.scope} scope)\n`,
    )
    return EXIT_OK
  },
}

const ADAPTERS: Record<PluginTarget, PluginTargetAdapter> = {
  claude: claudeAdapter,
  antigravity: antigravityAdapter,
  codex: codexAdapter,
  opencode: opencodeAdapter,
}

export async function runPluginCommand(args: readonly string[], deps: PluginCommandDeps = defaultPluginDeps()): Promise<number> {
  const parsed = parseArgs(args)
  if (typeof parsed === "string") {
    deps.stderr(parsed + "\n")
    return EXIT_USAGE
  }
  const adapter = ADAPTERS[parsed.target]
  const preflightError = await adapter.preflight(deps, parsed)
  if (preflightError !== null) return preflightError

  if (parsed.action === "status") return adapter.status(deps, parsed)
  if (parsed.action === "uninstall") return adapter.uninstall(deps, parsed)
  return adapter.install(deps, parsed)
}

function failure(deps: PluginCommandDeps, what: string, result: { stdout: string; stderr: string }): number {
  deps.stderr(`${what} failed:\n${(result.stderr || result.stdout).trim()}\n`)
  return EXIT_FAILURE
}

async function installClaude(deps: PluginCommandDeps, scope: Scope, source: string, denySecrets: boolean): Promise<number> {
  const add = await deps.runner.exec(["claude", "plugin", "marketplace", "add", source, "--scope", scope], { timeoutMs: 120_000 })
  if (add.exitCode === 0) {
    deps.stdout(`Marketplace "${MARKETPLACE_NAME}" added (${scope} scope).\n`)
  } else if (/already/i.test(`${add.stderr}\n${add.stdout}`)) {
    deps.stdout(`Marketplace "${MARKETPLACE_NAME}" already added; refreshing it.\n`)
    const update = await deps.runner.exec(["claude", "plugin", "marketplace", "update", MARKETPLACE_NAME], { timeoutMs: 120_000 })
    if (update.exitCode !== 0) return failure(deps, "claude plugin marketplace update", update)
  } else {
    return failure(deps, "claude plugin marketplace add", add)
  }

  const installed = await deps.runner.exec(["claude", "plugin", "install", PLUGIN_ID, "--scope", scope, "-y"], { timeoutMs: 120_000 })
  if (installed.exitCode === 0) {
    deps.stdout(`Installed ${PLUGIN_ID} (${scope} scope). Restart Claude Code or run /reload-plugins.\n`)
  } else if (/already/i.test(`${installed.stderr}\n${installed.stdout}`)) {
    deps.stdout(`${PLUGIN_ID} is already installed; checking for an update.\n`)
    const update = await deps.runner.exec(["claude", "plugin", "update", PLUGIN_ID, "--scope", scope], { timeoutMs: 120_000 })
    if (update.exitCode !== 0) deps.stdout("No update applied (already current or update unavailable).\n")
  } else {
    return failure(deps, "claude plugin install", installed)
  }

  if (denySecrets) await printDenyRules(deps)
  return EXIT_OK
}

async function uninstallClaude(deps: PluginCommandDeps, scope: Scope): Promise<number> {
  const result = await deps.runner.exec(["claude", "plugin", "uninstall", PLUGIN_ID, "--scope", scope, "-y"], { timeoutMs: 120_000 })
  if (result.exitCode === 0) {
    deps.stdout(`Uninstalled ${PLUGIN_ID} (${scope} scope).\n`)
    return EXIT_OK
  }
  if (/not (installed|found)/i.test(`${result.stderr}\n${result.stdout}`)) {
    deps.stdout(`${PLUGIN_ID} is not installed in ${scope} scope; nothing to do.\n`)
    return EXIT_OK
  }
  return failure(deps, "claude plugin uninstall", result)
}

async function statusClaude(deps: PluginCommandDeps): Promise<number> {
  const list = await deps.runner.exec(["claude", "plugin", "list"], { timeoutMs: 30_000 })
  if (list.exitCode !== 0) return failure(deps, "claude plugin list", list)
  const parsed = parsePluginList(list.stdout)
  if (!parsed.installed) {
    deps.stdout(`${PLUGIN_ID}: not installed\n`)
    return EXIT_OK
  }
  deps.stdout(
    `${PLUGIN_ID}: installed` +
      `${parsed.version ? ` version ${parsed.version}` : ""}` +
      `${parsed.scope ? `, scope ${parsed.scope}` : ""}` +
      `${parsed.status ? `, ${parsed.status}` : ""}\n`,
  )
  return EXIT_OK
}

/** Print (never write) deny rules, only after explicit confirmation. */
async function printDenyRules(deps: PluginCommandDeps): Promise<void> {
  const ok = (await deps.confirm?.("Print suggested deny rules that keep Claude's file tools away from AIBridge secrets?")) ?? false
  if (!ok) {
    deps.stdout("Skipped deny rules (not confirmed).\n")
    return
  }
  const rules = {
    permissions: {
      deny: ["Read(~/.local/share/aibridge/**/secrets/**)", "Read(~/.config/aibridge/**/node.key)", "Read(~/.config/aibridge/**/operator*)"],
    },
  }
  deps.stdout(
    "Add this to ~/.claude/settings.json yourself (AIBridge does not edit it). The MCP server reads the bearer token as its own process, so these rules do not break it:\n" +
      JSON.stringify(rules, null, 2) +
      "\n",
  )
}
