/**
 * `aibr mcp serve|summary` entry points.
 *
 * Registration in src/cli.ts (done by the coordinator):
 *   aibr mcp serve   [--profile <p>]                                -> runMcpServe(args)
 *   aibr mcp summary [--profile <p>] [--format text|antigravity]    -> runMcpSummary(args)
 * Both resolve with a process exit code. `serve` never writes to stdout except
 * protocol frames; `summary` always resolves 0 and stays silent on any error
 * (except usage exit 64 on invalid `--format`).
 */
import { BridgeTools, TERMINAL_STATUSES, defaultBridgeToolDeps, type BridgeToolDeps } from "../mcp/bridge-tools.js"
import { McpServer, serveStdio } from "../mcp/server.js"

export interface McpCliDeps {
  readonly tools: BridgeToolDeps
  readonly input: AsyncIterable<string | Uint8Array>
  readonly stdout: (text: string) => void
  readonly stderr: (text: string) => void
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

export async function runMcpServe(argv: readonly string[], deps: McpCliDeps = defaultDeps()): Promise<number> {
  const server = new McpServer(new BridgeTools(deps.tools, parseProfileArg(argv)))
  try {
    await serveStdio(server, { input: deps.input, write: (line) => deps.stdout(line) })
    return 0
  } catch (error) {
    deps.stderr(`aibridge mcp: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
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
