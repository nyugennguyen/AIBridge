/**
 * `aibr mcp serve|summary|pre-invocation|post-tool-use` entry points.
 *
 * Registration in src/cli.ts:
 *   aibr mcp serve          [--profile <p>]                                -> runMcpServe(args)
 *   aibr mcp summary        [--profile <p>] [--format text|antigravity]    -> runMcpSummary(args)
 *   aibr mcp pre-invocation [--profile <p>]                                -> runMcpPreInvocation(args)
 *   aibr mcp post-tool-use  [--profile <p>]                                -> runMcpPostToolUse(args)
 * All resolve with a process exit code. `serve` never writes to stdout except
 * protocol frames; `summary`, `pre-invocation`, and `post-tool-use` resolve 0
 * and stay silent on any error (except usage exit 64 on invalid `--format`).
 */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { resolveProfilePaths } from "../host/paths.js"
import { BridgeTools, TERMINAL_STATUSES, defaultBridgeToolDeps, type BridgeToolDeps } from "../mcp/bridge-tools.js"
import { McpServer, formatChannelNotification, serveStdio } from "../mcp/server.js"
import { runAntigravityPostToolUse, runAntigravityPreInvocation } from "../wake/antigravity-hook.js"
import { startWakeIpcServer, type WakeIpcServerHandle } from "../wake/ipc.js"
import { WakeOutboxStore } from "../wake/outbox.js"
import { wakeDedupeKey } from "../wake/payload.js"

export interface McpCliDeps {
  readonly tools: BridgeToolDeps
  readonly input: AsyncIterable<string | Uint8Array>
  readonly stdout: (text: string) => void
  readonly stderr: (text: string) => void
  readonly startWakeIpc?: typeof startWakeIpcServer
}

function defaultDeps(): McpCliDeps {
  return {
    tools: defaultBridgeToolDeps(),
    input: process.stdin,
    stdout: (text) => {
      process.stdout.write(text)
    },
    stderr: (text) => {
      process.stderr.write(text)
    },
  }
}

/** Pull `--profile <v>` / `--profile=<v>` out of argv. Empty string means "unset". */
export function parseProfileArg(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string
    if (arg === "--profile") return (argv[i + 1] ?? "").trim() || undefined
    if (arg.startsWith("--profile=")) return arg.slice("--profile=".length).trim() || undefined
  }
  return undefined
}

export type SummaryFormat = "text" | "antigravity"

/** Pull `--format <v>` / `--format=<v>` out of argv. Defaults to "text". */
export function parseSummaryFormat(argv: readonly string[]): SummaryFormat | { readonly invalid: string } {
  let raw: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string
    if (arg === "--format") raw = argv[i + 1] ?? ""
    else if (arg.startsWith("--format=")) raw = arg.slice("--format=".length)
  }
  if (raw === undefined) return "text"
  const normalized = raw.trim()
  if (normalized === "text" || normalized === "antigravity") return normalized
  return { invalid: normalized }
}

async function resolveOptionalStateDir(
  bridgeTools: BridgeTools,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  try {
    const profileName = await bridgeTools.resolveProfileName()
    return resolveProfilePaths(profileName, env).stateDir
  } catch {
    return undefined
  }
}

function resolveEnvSessionId(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const raw =
    env.CLAUDE_SESSION_ID ??
    env.ANTIGRAVITY_CONVERSATION_ID ??
    env.CODEX_THREAD_ID ??
    env.OPENCODE_SESSION_ID
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined
}

async function readAllInput(input: AsyncIterable<string | Uint8Array>): Promise<string> {
  const decoder = new TextDecoder()
  let out = ""
  for await (const chunk of input) {
    out += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
  }
  out += decoder.decode()
  return out
}

export async function runMcpServe(argv: readonly string[], deps: McpCliDeps = defaultDeps()): Promise<number> {
  const bridgeTools = new BridgeTools(deps.tools, parseProfileArg(argv))
  const server = new McpServer(bridgeTools)
  const io = { input: deps.input, write: (line: string) => deps.stdout(line) }
  let wakeServer: WakeIpcServerHandle | undefined
  try {
    const stateDir = await resolveOptionalStateDir(bridgeTools, deps.tools.env)
    if (stateDir !== undefined) {
      const startWake = deps.startWakeIpc ?? startWakeIpcServer
      try {
        wakeServer = await startWake({
          stateDir,
          sessionId: resolveEnvSessionId(deps.tools.env),
          cwd: process.cwd(),
          onWake: async (envelope) => {
            io.write(formatChannelNotification(envelope))
          },
        })
      } catch (error) {
        deps.stderr(`aibridge mcp: wake IPC disabled: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    }
    await serveStdio(server, io)
    return 0
  } catch (error) {
    deps.stderr(`aibridge mcp: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  } finally {
    await wakeServer?.close().catch((error) => {
      deps.stderr(`aibridge mcp: wake IPC close failed: ${error instanceof Error ? error.message : String(error)}\n`)
    })
  }
}

/** Antigravity PreInvocation hook: emit unseen wake notices as protojson and acknowledge outbox rows. */
export async function runMcpPreInvocation(argv: readonly string[], deps: McpCliDeps = defaultDeps()): Promise<number> {
  try {
    const bridgeTools = new BridgeTools(deps.tools, parseProfileArg(argv))
    const stateDir = await resolveOptionalStateDir(bridgeTools, deps.tools.env)
    if (stateDir === undefined) return 0

    const rawStdin = await readAllInput(deps.input)
    const ledgerPath = join(stateDir, "dispatch-ledger.json")
    const outboxPath = join(stateDir, "wake_outbox.db")

    const acknowledgeWake = async (jobId: string, status: string, receipt: Record<string, unknown>): Promise<void> => {
      if (!existsSync(outboxPath)) return
      const outbox = new WakeOutboxStore(outboxPath)
      try {
        const nowMs = Date.now()
        if (status === "worker_lost") {
          outbox.acknowledgeById(wakeDedupeKey(jobId, "worker_lost"), receipt, nowMs)
          return
        }
        if (status === "awaiting_approval") {
          const seq = typeof receipt.event_seq === "number" ? receipt.event_seq : undefined
          if (seq !== undefined && outbox.acknowledgeById(wakeDedupeKey(jobId, "awaiting_approval", seq), receipt, nowMs)) {
            return
          }
          for (const row of outbox.list()) {
            if (
              row.job_id === jobId &&
              row.trigger_kind === "awaiting_approval" &&
              (row.status === "pending" || row.status === "sending")
            ) {
              outbox.acknowledgeById(row.wake_id, receipt, nowMs)
            }
          }
          return
        }
        if (TERMINAL_STATUSES.has(status)) {
          outbox.acknowledgeById(wakeDedupeKey(jobId, "terminal"), receipt, nowMs)
        }
      } finally {
        outbox.close()
      }
    }

    const out = await runAntigravityPreInvocation(rawStdin, { ledgerPath, acknowledgeWake })
    if (out !== "") {
      deps.stdout(out.endsWith("\n") ? out : `${out}\n`)
    }
  } catch {
    // silent by design
  }
  return 0
}

/** Antigravity PostToolUse hook: bind orchestrator_session_id for newly dispatched jobs. */
export async function runMcpPostToolUse(argv: readonly string[], deps: McpCliDeps = defaultDeps()): Promise<number> {
  try {
    const bridgeTools = new BridgeTools(deps.tools, parseProfileArg(argv))
    const stateDir = await resolveOptionalStateDir(bridgeTools, deps.tools.env)
    if (stateDir === undefined) return 0

    const rawStdin = await readAllInput(deps.input)
    const ledgerPath = join(stateDir, "dispatch-ledger.json")
    await runAntigravityPostToolUse(rawStdin, { ledgerPath })
  } catch {
    // silent by design
  }
  return 0
}

/** SessionStart summary: at most 5 lines; any runtime failure yields no output and exit 0. */
export async function runMcpSummary(argv: readonly string[], deps: McpCliDeps = defaultDeps()): Promise<number> {
  const format = parseSummaryFormat(argv)
  if (typeof format !== "string") {
    deps.stderr(`Error: invalid --format "${format.invalid}" (expected text or antigravity)\n`)
    return 64
  }
  try {
    const tools = new BridgeTools(deps.tools, parseProfileArg(argv))
    const profile = await tools.loadProfile()
    const peers = profile.config.agents
    if (peers.length === 0) return 0
    const reach = await Promise.all(peers.map(async (peer) => ({ peer, up: await tools.peerReachable(peer) })))
    const lines: string[] = [
      `AIBridge (${profile.name}): ` +
        reach.map(({ peer, up }) => `${peer.id} ${up ? "up" : "unreachable"} [${peer.capabilities.join(", ")}]`).join("; "),
    ]
    const ledger = (await tools.readDispatchLedger(profile)).slice(0, 10)
    const resolved = await Promise.all(
      ledger.map(async (entry) => {
        if (entry.last_status !== "unknown") return { entry, status: entry.last_status as string }
        const fetched = await tools.fetchJobStatus(profile, { job_id: entry.job_id, target: entry.peer, at: entry.dispatched_at })
        return { entry, status: fetched ?? "unknown" }
      }),
    )
    const unreadResults = resolved
      .filter(({ entry, status }) => !entry.read && (TERMINAL_STATUSES.has(status) || status === "worker_lost"))
      .map(({ entry, status }) => `${entry.job_id.slice(0, 8)}@${entry.peer}:${status}`)
    const awaiting = resolved
      .filter(({ status }) => status === "awaiting_approval")
      .map(({ entry }) => `${entry.job_id.slice(0, 8)}@${entry.peer}`)
    const running = resolved
      .filter(({ status }) => status !== "unknown" && status !== "awaiting_approval" && !TERMINAL_STATUSES.has(status) && status !== "worker_lost")
      .map(({ entry, status }) => `${entry.job_id.slice(0, 8)}@${entry.peer}:${status}`)
    if (unreadResults.length > 0) lines.push(`Unread results: ${unreadResults.join(", ")}`)
    if (awaiting.length > 0) lines.push(`Awaiting approval: ${awaiting.join(", ")}`)
    if (running.length > 0) lines.push(`Running jobs: ${running.join(", ")}`)
    const footer =
      format === "antigravity"
        ? "Use the aibridge-dispatch skill to hand work to a peer."
        : "Use the aibridge-dispatch skill or /aibridge:bridge-send to hand work to a peer."
    const text = [...lines.slice(0, 4), footer].slice(0, 5).join("\n")
    if (format === "antigravity") {
      deps.stdout(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] }) + "\n")
    } else {
      deps.stdout(text + "\n")
    }
  } catch {
    // silent by design
  }
  return 0
}
