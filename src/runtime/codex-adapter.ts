import { spawn as defaultSpawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, realpathSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import type { Readable, Writable } from "node:stream"
import { digestDispatchEnvelope, digestJson } from "../orchestration/digest.js"
import { contractErrorSchema, type ContractError, type Result } from "../orchestration/errors.js"
import { DEFAULT_RUNTIME_PROBE_TIMEOUT_MS, DEFAULT_TERMINATION_GRACE_PERIOD_MS } from "./constants.js"
import { CODEX_PROVIDER_ENV_KEYS, isPathContained, redactSecretsFromText, sanitizeChildProcessEnv } from "./sanitizer.js"
import {
  adapterCapabilityReportSchema,
  agentInstallationSchema,
  agentResultSchema,
  agentRuntimeEventSchema,
  launchAgentRequestSchema,
  nodeContextSchema,
  promptRequestSchema,
  runtimeCapabilitiesSchema,
  runtimeOperationContextSchema,
  runtimeSessionReferenceSchema,
  runtimeSessionSchema,
  type AdapterCapabilityReport,
  type AgentInstallation,
  type AgentResponse,
  type AgentResult,
  type AgentRuntimeEvent,
  type LaunchAgentRequest,
  type NodeContext,
  type PromptRequest,
  type RuntimeCapabilities,
  type RuntimeOperationContext,
  type RuntimeSession,
  type RuntimeSessionReference,
} from "./schemas.js"
import { RoleBinder } from "./binder.js"
import { LineStreamSplitter, safeParseJsonLine } from "./stream-parser.js"
import type { AgentRuntimeAdapter } from "./types.js"

export interface ProcessHandle {
  readonly pid?: number
  readonly stdin: Writable | null
  readonly stdout: Readable | null
  readonly stderr: Readable | null
  kill(signal?: NodeJS.Signals | number): boolean
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  on(event: "error", listener: (err: Error) => void): this
}

export type SpawnFunction = (
  command: string,
  args: string[],
  options: {
    cwd?: string
    env?: Record<string, string>
    stdio?: ("pipe" | "ignore" | "inherit")[]
    /** Leader of a new process group (and session) on POSIX. */
    detached?: boolean
  },
) => ProcessHandle

/** Launch-time sandbox, approval, and isolation settings for `codex exec` (0.180.0). */
export interface CodexLaunchProfile {
  readonly sandbox: "read-only" | "workspace-write" | "danger-full-access"
  readonly approvalsReviewer?: "user" | "auto-review"
  readonly approveForMe?: boolean
  readonly ignoreUserConfig?: boolean
  readonly ignoreRules?: boolean
}

/** Structured run data extracted from the Codex JSONL stream. */
export interface CodexRunUsage {
  readonly providerSessionId: string
  readonly model?: string
  readonly inputTokens?: number
  readonly cachedInputTokens?: number
  readonly outputTokens?: number
  readonly errors: readonly string[]
  readonly exitCode?: number | null
  readonly signal?: string | null
}

/** Credential env keys whose values are redacted from adapter output (excludes path-valued keys like CODEX_HOME). */
export const CODEX_SECRET_ENV_KEYS: readonly string[] = ["OPENAI_API_KEY", "CODEX_API_KEY"]

export interface CodexRuntimeAdapterOptions {
  executablePath?: string
  nodeId: string
  installationId: string
  displayName?: string
  probeTimeoutMs?: number
  env?: NodeJS.ProcessEnv
  projects: {
    resolve(scope: { projectId: string; projectPathId: string; nodeId: string }): Promise<Result<string>>
  }
  allowedProjectRoots?: readonly string[] | (() => readonly string[])
  knownSecrets?: readonly string[]
  knownSecretsFor?: (dispatchId: string) => readonly string[] | undefined
  launchProfile?: (request: LaunchAgentRequest) => CodexLaunchProfile
  trackProcess?: (info: { dispatchId: string; pid: number; processGroup: boolean }) => (() => void) | undefined
  spawn?: SpawnFunction
  now?: () => string
  nextId?: (kind: string) => string
}

interface CodexActiveSession {
  session: RuntimeSession
  reference: RuntimeSessionReference
  process: ProcessHandle
  directory: string
  providerSessionId: string
  model?: string
  lastAgentMessage?: string
  inputTokens?: number
  cachedInputTokens?: number
  outputTokens?: number
  errors: string[]
  stderrBuffer: Buffer
  spawnError?: string
  terminateRequested?: boolean
  knownSecrets: readonly string[]
  bufferedEvents: AgentRuntimeEvent[]
  collectedResult?: AgentResult
  isExited: boolean
  exitCode: number | null
  signal: string | null
  processGroupOwned: boolean
  untrack?: () => void
}

const MAX_STDERR_BYTES = 16_384
const MAX_STDERR_TAIL = 4_096

function canonicalizePath(targetPath: string): string {
  const resolved = resolve(targetPath)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function truncateText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

export class CodexRuntimeAdapter implements AgentRuntimeAdapter {
  readonly kind = "codex" as const
  readonly displayName: string
  readonly capabilities: RuntimeCapabilities = runtimeCapabilitiesSchema.parse({
    structuredPermissions: false,
    nativeSessionRestore: true,
    reliableCompletion: true,
    modelSelection: true,
    usageData: true,
    hooks: false,
    transcriptExport: false,
  })

  readonly capabilityReport: AdapterCapabilityReport = adapterCapabilityReportSchema.parse({
    structuredPermissions: {
      status: "unsupported",
      evidenceSource: "user_config",
      detail: "Interactive bidirectional permissions not supported in headless exec mode.",
    },
    nativeSessionRestore: {
      status: "supported",
      evidenceSource: "process_state",
      detail: "Resumed via codex exec resume <handle>.",
    },
    reliableCompletion: {
      status: "supported",
      evidenceSource: "hook",
      detail: "Emits structured JSONL event stream.",
    },
    modelSelection: {
      status: "supported",
      evidenceSource: "user_config",
      detail: "Configured via -m, --model <MODEL>.",
    },
    usageData: {
      status: "supported",
      evidenceSource: "hook",
      detail: "Emitted in execution event stream.",
    },
    hooks: {
      status: "unsupported",
      evidenceSource: "process_state",
      detail: "Uses stdout JSONL streaming rather than external hooks.",
    },
    transcriptExport: {
      status: "unsupported",
      evidenceSource: "terminal_manifest",
      detail: "Fallback to bounded terminal capture.",
    },
  })

  readonly #executablePath: string
  readonly #nodeId: string
  readonly #installationId: string
  readonly #probeTimeoutMs: number
  readonly #env: NodeJS.ProcessEnv
  readonly #projects: CodexRuntimeAdapterOptions["projects"]
  readonly #allowedProjectRoots?: CodexRuntimeAdapterOptions["allowedProjectRoots"]
  readonly #knownSecrets: readonly string[]
  readonly #knownSecretsFor?: CodexRuntimeAdapterOptions["knownSecretsFor"]
  readonly #launchProfile?: CodexRuntimeAdapterOptions["launchProfile"]
  readonly #trackProcess?: CodexRuntimeAdapterOptions["trackProcess"]
  readonly #ownsProcessGroups: boolean
  readonly #spawn: SpawnFunction
  readonly #now: () => string
  readonly #nextId: (kind: string) => string

  readonly #sessions = new Map<string, CodexActiveSession>()
  readonly #launches = new Map<string, { fingerprint: string; result: Promise<Result<RuntimeSession>> }>()
  readonly #prompts = new Map<string, { fingerprint: string; result: Promise<Result<void>> }>()
  readonly #dispatches = new Map<string, string>()

  constructor(options: CodexRuntimeAdapterOptions) {
    this.#executablePath = options.executablePath ?? "codex"
    this.#nodeId = options.nodeId
    this.#installationId = options.installationId
    this.displayName = options.displayName ?? "Codex CLI"
    this.#projects = options.projects
    this.#allowedProjectRoots = options.allowedProjectRoots
    this.#knownSecrets = options.knownSecrets ?? []
    this.#knownSecretsFor = options.knownSecretsFor
    this.#launchProfile = options.launchProfile
    this.#trackProcess = options.trackProcess
    this.#ownsProcessGroups = options.spawn === undefined && process.platform !== "win32"
    this.#now = options.now ?? (() => new Date().toISOString())
    this.#nextId = options.nextId ?? ((kind) => `${kind}-${randomUUID()}`)
    this.#spawn = options.spawn ?? ((cmd, args, opts) => defaultSpawn(cmd, args, opts) as unknown as ProcessHandle)
    this.#env = options.env ?? process.env
    this.#probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_RUNTIME_PROBE_TIMEOUT_MS
  }

  sessionReference(sessionId: string): RuntimeSessionReference | undefined {
    return this.#sessions.get(sessionId)?.reference
  }

  usageFor(sessionId: string): CodexRunUsage | undefined {
    const active = this.#sessions.get(sessionId)
    if (!active) return undefined
    return {
      providerSessionId: active.providerSessionId,
      ...(active.model !== undefined ? { model: active.model } : {}),
      ...(active.inputTokens !== undefined ? { inputTokens: active.inputTokens } : {}),
      ...(active.cachedInputTokens !== undefined ? { cachedInputTokens: active.cachedInputTokens } : {}),
      ...(active.outputTokens !== undefined ? { outputTokens: active.outputTokens } : {}),
      errors: [...active.errors],
      exitCode: active.exitCode,
      signal: active.signal,
    }
  }

  async detect(nodeContext: NodeContext): Promise<Result<AgentInstallation[]>> {
    const checked = nodeContextSchema.safeParse(nodeContext)
    if (!checked.success) {
      return failure("validation", "runtime.detect.invalid_node", "The node context is not valid.")
    }
    if (checked.data.nodeId !== this.#nodeId) {
      return failure("policy_denied", "runtime.detect.node_scope", "This runtime is not installed on the requested node.")
    }

    try {
      const probeResult = await this.#probeVersion()
      if (!probeResult.ok) {
        return success([])
      }
      return success([
        agentInstallationSchema.parse({
          schemaVersion: 1,
          installationId: this.#installationId,
          nodeId: this.#nodeId,
          runtimeKind: this.kind,
          displayName: this.displayName,
          version: probeResult.version,
          executable: this.#executablePath,
          capabilities: this.capabilities,
          capabilityReport: this.capabilityReport,
        }),
      ])
    } catch {
      return success([])
    }
  }

  async launch(request: LaunchAgentRequest): Promise<Result<RuntimeSession>> {
    const checked = launchAgentRequestSchema.safeParse(request)
    if (!checked.success) {
      return failure("validation", "runtime.launch.invalid_request", "The launch request is not valid.", request.operation?.correlationId)
    }

    const scopeFailure = await this.#validateLaunchScope(checked.data)
    if (scopeFailure) return scopeFailure

    const fingerprint = digestJson(checked.data)
    const existing = this.#launches.get(checked.data.operation.commandId)
    if (existing) {
      return existing.fingerprint === fingerprint
        ? await existing.result
        : failure("conflict", "runtime.launch.command_conflict", "A command ID cannot be reused with different launch content.", checked.data.operation.correlationId)
    }

    const dispatchKey = this.#dispatchKey(checked.data)
    if (this.#dispatches.has(dispatchKey)) {
      return failure("conflict", "runtime.launch.dispatch_already_bound", "This dispatch already has a recorded launch attempt.", checked.data.operation.correlationId)
    }

    const result = this.#launchOnce(checked.data)
    this.#launches.set(checked.data.operation.commandId, { fingerprint, result })
    this.#dispatches.set(dispatchKey, checked.data.operation.commandId)
    return await result
  }

  async restore(
    reference: RuntimeSessionReference,
    operation: RuntimeOperationContext,
  ): Promise<Result<RuntimeSession>> {
    const parsedRef = runtimeSessionReferenceSchema.safeParse(reference)
    const parsedOp = runtimeOperationContextSchema.safeParse(operation)
    if (!parsedRef.success || !parsedOp.success) {
      return failure("validation", "runtime.restore.invalid_reference", "Invalid session reference or operation context.", operation?.correlationId)
    }

    const active = this.#sessions.get(parsedRef.data.sessionId)
    if (!active) {
      return failure("policy_denied", "runtime.restore.unknown_session", "Session not known to this adapter.", parsedOp.data.correlationId)
    }

    if (digestJson(parsedRef.data) !== digestJson(active.reference)) {
      return failure("policy_denied", "runtime.restore.reference_mismatch", "Reference does not match recorded session.", parsedOp.data.correlationId)
    }

    if (parsedOp.data.projectId !== active.session.projectId || parsedOp.data.nodeId !== this.#nodeId) {
      return failure("policy_denied", "runtime.restore.project_scope", "Operation scope does not match session.", parsedOp.data.correlationId)
    }

    return success(active.session)
  }

  async prompt(session: RuntimeSession, request: PromptRequest): Promise<Result<void>> {
    const parsedSession = runtimeSessionSchema.safeParse(session)
    const parsedRequest = promptRequestSchema.safeParse(request)
    if (!parsedSession.success || !parsedRequest.success) {
      return failure("validation", "runtime.prompt.invalid_request", "Invalid prompt request.", request.operation?.correlationId)
    }

    const active = this.#sessions.get(parsedSession.data.sessionId)
    if (!active) {
      return failure("policy_denied", "runtime.prompt.unknown_session", "Session not known to this adapter.", parsedRequest.data.operation.correlationId)
    }

    if (parsedRequest.data.operation.projectId !== active.session.projectId) {
      return failure("policy_denied", "runtime.prompt.project_scope", "Project scope mismatch.", parsedRequest.data.operation.correlationId)
    }

    const fingerprint = digestJson(parsedRequest.data)
    const existing = this.#prompts.get(parsedRequest.data.operation.commandId)
    if (existing) {
      return existing.fingerprint === fingerprint
        ? await existing.result
        : failure("conflict", "runtime.prompt.command_conflict", "Command ID reused with different prompt content.", parsedRequest.data.operation.correlationId)
    }

    const result = this.#deliverPrompt(active, parsedRequest.data.prompt, parsedRequest.data.operation.correlationId)
    this.#prompts.set(parsedRequest.data.operation.commandId, { fingerprint, result })
    return await result
  }

  async *observe(
    session: RuntimeSession,
    operation: RuntimeOperationContext,
  ): AsyncIterable<Result<AgentRuntimeEvent>> {
    const parsedSession = runtimeSessionSchema.safeParse(session)
    const parsedOp = runtimeOperationContextSchema.safeParse(operation)
    if (!parsedSession.success || !parsedOp.success) {
      yield failure("validation", "runtime.observe.invalid_request", "Invalid observation request.", operation?.correlationId)
      return
    }

    const active = this.#sessions.get(parsedSession.data.sessionId)
    if (!active) {
      yield failure("policy_denied", "runtime.observe.unknown_session", "Session not known to this adapter.", parsedOp.data.correlationId)
      return
    }

    while (active.bufferedEvents.length > 0) {
      const event = active.bufferedEvents.shift()
      if (event) yield success(event)
    }

    if (active.isExited) {
      if (active.spawnError !== undefined) {
        yield success(this.#createLifecycleEvent(active, "failed", `Codex process failed: ${active.spawnError}`, "process_state", "observed"))
      } else if (active.exitCode === 0 && active.collectedResult) {
        yield success(this.#createLifecycleEvent(active, "completed", "Task completed cleanly", "hook", "authoritative"))
      } else if (active.exitCode === 0) {
        yield success(this.#createLifecycleEvent(active, "unknown", "Process exited zero without verified completion result", "process_state", "observed"))
      } else {
        const tail = this.#redactedStderrTail(active).trim()
        const detail = tail
          ? `Process exited with code ${active.exitCode}: ${truncateText(tail, 1_000)}`
          : `Process exited with code ${active.exitCode}`
        yield success(this.#createLifecycleEvent(active, "failed", detail, "process_state", "observed"))
      }
    } else {
      yield success(this.#createLifecycleEvent(active, "working", "Codex CLI executing", "hook", "authoritative"))
    }
  }

  async respond(_session: RuntimeSession, response: AgentResponse): Promise<Result<void>> {
    return failure(
      "unsupported_capability",
      "runtime.codex.permissions_unsupported",
      "Codex CLI exec mode does not support interactive permission responses.",
      response.operation?.correlationId,
    )
  }

  async interrupt(session: RuntimeSession, _operation: RuntimeOperationContext): Promise<Result<void>> {
    const active = this.#sessions.get(session.sessionId)
    if (!active) return success(undefined)
    this.#signalActive(active, "SIGINT")
    return success(undefined)
  }

  async terminate(session: RuntimeSession, _operation: RuntimeOperationContext): Promise<Result<void>> {
    const active = this.#sessions.get(session.sessionId)
    if (!active) return success(undefined)
    if (!active.isExited) active.terminateRequested = true
    this.#signalActive(active, "SIGTERM")
    const timer = setTimeout(() => {
      if (!active.isExited) {
        this.#signalActive(active, "SIGKILL")
      }
    }, DEFAULT_TERMINATION_GRACE_PERIOD_MS)
    if (typeof timer.unref === "function") timer.unref()
    return success(undefined)
  }

  #signalActive(active: CodexActiveSession, signal: NodeJS.Signals): void {
    try {
      const pid = active.process.pid
      if (active.processGroupOwned && pid !== undefined && pid > 1) {
        try {
          process.kill(-pid, signal)
          return
        } catch {
          // fall back to direct child signal
        }
      }
      active.process.kill(signal)
    } catch {
      /* ignore already exited */
    }
  }

  async collectResult(session: RuntimeSession, _operation: RuntimeOperationContext): Promise<Result<AgentResult>> {
    const active = this.#sessions.get(session.sessionId)
    if (!active) {
      return success({
        schemaVersion: 1,
        outcome: "unknown",
        summary: "Unknown session result",
      })
    }

    if (active.spawnError !== undefined) {
      const tail = this.#redactedStderrTail(active).trim()
      return success({
        schemaVersion: 1,
        outcome: "failed",
        summary: tail
          ? `Codex process failed: ${active.spawnError}: ${truncateText(tail, 1_000)}`
          : `Codex process failed: ${active.spawnError}`,
      })
    }

    if (active.collectedResult) {
      return success(active.collectedResult)
    }

    if (active.isExited && active.exitCode === 0) {
      return success({
        schemaVersion: 1,
        outcome: "unknown",
        summary: "Process exited zero without structured completion result",
      })
    }

    if (active.isExited && active.exitCode !== 0) {
      const tail = this.#redactedStderrTail(active).trim()
      return success({
        schemaVersion: 1,
        outcome: "failed",
        summary: tail
          ? `Process terminated with exit code ${active.exitCode}: ${truncateText(tail, 1_000)}`
          : `Process terminated with exit code ${active.exitCode}`,
      })
    }

    return success({
      schemaVersion: 1,
      outcome: "unknown",
      summary: "Task is still working or result is undetermined",
    })
  }

  async #probeVersion(): Promise<{ ok: boolean; version?: string }> {
    return new Promise((resolvePromise) => {
      let resolved = false
      const timeout = setTimeout(() => {
        if (!resolved) {
          resolved = true
          try {
            child.kill("SIGKILL")
          } catch {
            /* ignore */
          }
          resolvePromise({ ok: false })
        }
      }, this.#probeTimeoutMs)

      let stdout = ""
      const child = this.#spawn(this.#executablePath, ["-V"], {
        env: sanitizeChildProcessEnv(this.#env, []),
        stdio: ["ignore", "pipe", "pipe"],
      })

      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8")
      })

      child.on("exit", (code) => {
        if (!resolved) {
          resolved = true
          clearTimeout(timeout)
          if (code === 0 && stdout.trim().length > 0) {
            resolvePromise({ ok: true, version: stdout.trim() })
          } else {
            resolvePromise({ ok: false })
          }
        }
      })

      child.on("error", () => {
        if (!resolved) {
          resolved = true
          clearTimeout(timeout)
          resolvePromise({ ok: false })
        }
      })
    })
  }

  async #launchOnce(request: LaunchAgentRequest): Promise<Result<RuntimeSession>> {
    const dirResult = await this.#resolveDirectory(request)
    if (!dirResult.ok) return dirResult

    const directory = dirResult.value
    const providerSessionId = randomUUID()
    const session = runtimeSessionSchema.parse({
      schemaVersion: 1,
      sessionId: this.#nextId("session"),
      projectId: request.dispatchEnvelope.projectId,
      runId: request.dispatchEnvelope.runId,
      taskId: request.dispatchEnvelope.taskId,
      dispatchId: request.dispatchEnvelope.dispatchId,
      nodeId: this.#nodeId,
      installationId: this.#installationId,
      runtimeKind: this.kind,
      lifecycleState: "launching",
      observedState: "starting",
    })

    const reference = runtimeSessionReferenceSchema.parse({
      ...session,
      adapterMetadata: {
        handle: providerSessionId,
        projectPathId: request.dispatchEnvelope.projectPathId,
      },
    })

    const args = ["exec", "--json", "-C", directory]

    if (!existsSync(join(directory, ".git"))) {
      args.push("--skip-git-repo-check")
    }

    const compiled = RoleBinder.compileForCodex(request)
    if (this.#launchProfile !== undefined) {
      const profile = this.#launchProfile(request)
      args.push("-s", profile.sandbox)
      if (profile.approvalsReviewer !== undefined) {
        args.push("--approvals-reviewer", profile.approvalsReviewer)
      }
      // Never pass --approve-for-me on read-only profiles: codex-cli 0.180.0 forces workspace-write.
      if (profile.approveForMe === true && profile.sandbox !== "read-only") {
        args.push("--approve-for-me")
      }
      if (profile.ignoreUserConfig !== false) {
        args.push("--ignore-user-config")
      }
      if (profile.ignoreRules !== false) {
        args.push("--ignore-rules")
      }
    } else {
      args.push("-s", compiled.toolPolicy.sandbox)
    }

    if (request.dispatchEnvelope.model) {
      args.push("-m", request.dispatchEnvelope.model)
    }

    args.push(compiled.prompt)

    const sanitizedEnv = sanitizeChildProcessEnv(this.#env, CODEX_PROVIDER_ENV_KEYS)
    const knownSecrets = [...this.#knownSecrets, ...(this.#knownSecretsFor?.(request.dispatchEnvelope.dispatchId) ?? [])]

    let child: ProcessHandle
    try {
      child = this.#spawn(this.#executablePath, args, {
        cwd: directory,
        env: sanitizedEnv,
        stdio: ["pipe", "pipe", "pipe"],
        detached: this.#ownsProcessGroups,
      })
    } catch (err) {
      return failure("runtime_failure", "runtime.launch.spawn_failed", `Failed to spawn Codex CLI: ${this.#redact(String(err), knownSecrets)}`, request.operation.correlationId)
    }

    let untrack: (() => void) | undefined
    if (child.pid !== undefined && this.#trackProcess !== undefined) {
      try {
        untrack = this.#trackProcess({
          dispatchId: request.dispatchEnvelope.dispatchId,
          pid: child.pid,
          processGroup: this.#ownsProcessGroups,
        })
      } catch {
        untrack = undefined
      }
    }

    const active: CodexActiveSession = {
      session,
      reference,
      process: child,
      directory,
      providerSessionId,
      ...(request.dispatchEnvelope.model !== undefined ? { model: request.dispatchEnvelope.model } : {}),
      errors: [],
      stderrBuffer: Buffer.alloc(0),
      terminateRequested: false,
      knownSecrets,
      bufferedEvents: [],
      isExited: false,
      exitCode: null,
      signal: null,
      processGroupOwned: this.#ownsProcessGroups,
      untrack,
    }

    this.#sessions.set(session.sessionId, active)

    active.bufferedEvents.push(this.#createLifecycleEvent(active, "starting", "Codex CLI process spawned", "hook", "authoritative"))

    this.#wireProcessStreams(active, child, untrack)

    return success(session)
  }

  #wireProcessStreams(active: CodexActiveSession, child: ProcessHandle, childUntrack: (() => void) | undefined): void {
    const splitter = new LineStreamSplitter({ stripAnsi: true })
    let untracked = false
    const untrackChild = (): void => {
      if (untracked) return
      untracked = true
      childUntrack?.()
      if (active.process === child && active.untrack === untrackChild) {
        active.untrack = undefined
      }
    }
    active.untrack = untrackChild

    child.stdout?.on("data", (chunk: Buffer) => {
      if (active.process !== child) return
      const lines = splitter.push(chunk.toString("utf8"))
      for (const line of lines) {
        this.#handleOutputLine(active, line)
      }
    })

    child.stdout?.on("end", () => {
      if (active.process !== child) return
      const lines = splitter.flush()
      for (const line of lines) {
        this.#handleOutputLine(active, line)
      }
    })

    child.stderr?.on("data", (chunk: Buffer) => {
      if (active.process !== child) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8")
      const combined = active.stderrBuffer.length === 0 ? buf : Buffer.concat([active.stderrBuffer, buf])
      active.stderrBuffer =
        combined.length > MAX_STDERR_BYTES
          ? combined.subarray(combined.length - MAX_STDERR_BYTES)
          : combined
    })

    child.on("exit", (code, signal) => {
      if (active.process !== child) return
      if (active.terminateRequested && active.processGroupOwned && child.pid !== undefined && child.pid > 1) {
        try {
          process.kill(-child.pid, "SIGKILL")
        } catch {
          /* no member left */
        }
      }
      untrackChild()
      if (active.isExited) return
      for (const line of splitter.flush()) {
        this.#handleOutputLine(active, line)
      }
      active.isExited = true
      active.exitCode = code
      active.signal = signal
    })

    child.on("error", (err) => {
      if (active.process !== child) return
      active.spawnError = this.#redact(err instanceof Error ? err.message : String(err), active.knownSecrets)
      for (const line of splitter.flush()) {
        this.#handleOutputLine(active, line)
      }
      active.isExited = true
      active.exitCode = null
      untrackChild()
    })
  }

  #handleOutputLine(active: CodexActiveSession, line: string): void {
    const event = safeParseJsonLine<Record<string, unknown>>(line)
    if (!event) {
      return
    }

    const eventType = typeof event.type === "string" ? event.type : ""

    if (eventType === "thread.started" || eventType === "thread.created" || eventType === "session.created") {
      const handle = typeof event.thread_id === "string" ? event.thread_id : typeof event.session_id === "string" ? event.session_id : undefined
      if (handle) {
        active.providerSessionId = handle
        active.reference = runtimeSessionReferenceSchema.parse({
          ...active.reference,
          adapterMetadata: {
            ...active.reference.adapterMetadata,
            handle,
          },
        })
      }
      active.bufferedEvents.push(
        this.#createLifecycleEvent(active, "working", "Codex thread initialized", "hook", "authoritative"),
      )
      return
    }

    if (eventType === "item.started") {
      const item = event.item as Record<string, unknown> | undefined
      if (item?.type === "command_execution") {
        const command = this.#redact(String(item.command ?? ""), active.knownSecrets)
        active.bufferedEvents.push(
          this.#createLifecycleEvent(active, "working", `Tool call: command_execution (${truncateText(command, 200)})`, "hook", "authoritative"),
        )
        return
      }
    }

    if (eventType === "item.completed") {
      const item = event.item as Record<string, unknown> | undefined
      if (item?.type === "command_execution") {
        const exitCode = item.exit_code ?? "unknown"
        active.bufferedEvents.push(
          this.#createLifecycleEvent(active, "working", `Tool result: command_execution (exit ${String(exitCode)})`, "hook", "authoritative"),
        )
        return
      }
      if (item?.type === "agent_message" && typeof item.text === "string") {
        const cleaned = this.#redact(item.text, active.knownSecrets)
        active.lastAgentMessage = cleaned
        active.bufferedEvents.push(
          this.#createLifecycleEvent(active, "working", `Message: ${truncateText(cleaned, 500)}`, "hook", "authoritative"),
        )
        return
      }
      if (item?.type === "reasoning" && typeof item.text === "string") {
        const cleaned = this.#redact(item.text, active.knownSecrets)
        active.bufferedEvents.push(
          this.#createLifecycleEvent(active, "working", `Reasoning: ${truncateText(cleaned, 300)}`, "hook", "authoritative"),
        )
        return
      }
    }

    if (eventType === "turn.failed" || eventType === "error") {
      const nested = event.error as { message?: unknown } | undefined
      const rawMessage =
        typeof nested?.message === "string"
          ? nested.message
          : typeof event.message === "string"
            ? event.message
            : "Codex turn failed"
      const summary = this.#redact(rawMessage, active.knownSecrets)
      active.errors.push(summary)
      active.collectedResult = agentResultSchema.parse({
        schemaVersion: 1,
        outcome: "failed",
        summary,
      })
      active.bufferedEvents.push(
        agentRuntimeEventSchema.parse({
          ...this.#eventScope(active),
          type: "result_available",
          result: active.collectedResult,
        }),
      )
      return
    }

    if (eventType === "turn.completed" || eventType === "result") {
      const usage = event.usage as Record<string, unknown> | undefined
      if (usage !== undefined && typeof usage === "object") {
        if (typeof usage.input_tokens === "number") active.inputTokens = usage.input_tokens
        if (typeof usage.cached_input_tokens === "number") active.cachedInputTokens = usage.cached_input_tokens
        if (typeof usage.output_tokens === "number") active.outputTokens = usage.output_tokens
      }
      const isSuccess = event.status !== "failed" && event.outcome !== "failed"
      const outcome = isSuccess ? "succeeded" : "failed"
      const rawSummary =
        typeof event.summary === "string"
          ? event.summary
          : typeof event.message === "string"
            ? event.message
            : active.lastAgentMessage ?? "Task execution completed"
      const summary = this.#redact(rawSummary, active.knownSecrets)
      active.collectedResult = agentResultSchema.parse({
        schemaVersion: 1,
        outcome,
        summary,
        ...(outcome === "succeeded"
          ? { completionEvidence: { kind: "reliable_provider", mechanism: "codex_stream_result" } }
          : {}),
      })
      active.bufferedEvents.push(
        agentRuntimeEventSchema.parse({
          ...this.#eventScope(active),
          type: "result_available",
          result: active.collectedResult,
        }),
      )
      return
    }

    active.bufferedEvents.push(
      this.#createLifecycleEvent(active, "working", `Codex event: ${eventType || "processing"}`, "hook", "authoritative"),
    )
  }

  async #deliverPrompt(active: CodexActiveSession, promptText: string, correlationId?: string): Promise<Result<void>> {
    if (!active.isExited) {
      return failure(
        "conflict",
        "runtime.prompt.session_running",
        "Cannot resume a Codex session while the previous process is still running.",
        correlationId,
      )
    }

    // codex-cli 0.180.0 runs one prompt per `exec` process; follow-ups always
    // use `codex exec resume --json <thread_id> <prompt>` (never stdin writes).
    const args = ["exec", "resume", "--json"]
    if (this.#launchProfile !== undefined) {
      args.push("--ignore-user-config", "--ignore-rules")
    }
    if (!existsSync(join(active.directory, ".git"))) {
      args.push("--skip-git-repo-check")
    }
    args.push(active.reference.adapterMetadata.handle, promptText)

    try {
      const resumedChild = this.#spawn(this.#executablePath, args, {
        cwd: active.directory,
        env: sanitizeChildProcessEnv(this.#env, CODEX_PROVIDER_ENV_KEYS),
        stdio: ["pipe", "pipe", "pipe"],
        detached: this.#ownsProcessGroups,
      })
      active.untrack?.()
      let childUntrack: (() => void) | undefined
      if (resumedChild.pid !== undefined && this.#trackProcess !== undefined) {
        try {
          childUntrack = this.#trackProcess({
            dispatchId: active.session.dispatchId,
            pid: resumedChild.pid,
            processGroup: this.#ownsProcessGroups,
          })
        } catch {
          childUntrack = undefined
        }
      }
      active.process = resumedChild
      active.isExited = false
      active.exitCode = null
      active.signal = null
      active.spawnError = undefined
      active.terminateRequested = false
      active.stderrBuffer = Buffer.alloc(0)
      active.processGroupOwned = this.#ownsProcessGroups
      this.#wireProcessStreams(active, resumedChild, childUntrack)
      return success(undefined)
    } catch (err) {
      return failure("runtime_failure", "runtime.prompt.resume_failed", `Failed to resume Codex session: ${this.#redact(String(err), active.knownSecrets)}`, correlationId)
    }
  }

  #redact(text: string, extraKnownSecrets: readonly string[] = []): string {
    const envSecrets = CODEX_SECRET_ENV_KEYS.map((key) => this.#env[key]).filter(
      (value): value is string => typeof value === "string",
    )
    return redactSecretsFromText(text, [...this.#knownSecrets, ...extraKnownSecrets, ...envSecrets])
  }

  #redactedStderrTail(active: CodexActiveSession): string {
    if (active.stderrBuffer.length === 0) return ""
    const redacted = this.#redact(active.stderrBuffer.toString("utf8"), active.knownSecrets)
    return redacted.length > MAX_STDERR_TAIL ? redacted.slice(-MAX_STDERR_TAIL) : redacted
  }

  async #validateLaunchScope(request: LaunchAgentRequest): Promise<Result<never> | undefined> {
    if (request.operation.nodeId !== this.#nodeId) {
      return failure("policy_denied", "runtime.launch.foreign_node", `Launch request target node does not match adapter node ${this.#nodeId}.`, request.operation.correlationId)
    }

    if (request.dispatchEnvelope.targetNodeId !== this.#nodeId) {
      return failure("policy_denied", "runtime.launch.foreign_node", `Dispatch envelope target node does not match adapter node ${this.#nodeId}.`, request.operation.correlationId)
    }

    if (request.dispatchEnvelope.installationId !== this.#installationId || request.dispatchEnvelope.runtimeKind !== this.kind) {
      return failure("unsupported_capability", "runtime.launch.installation", "The requested installation is not available.", request.operation.correlationId)
    }

    if (request.operation.projectId !== request.dispatchEnvelope.projectId) {
      return failure("policy_denied", "runtime.launch.project_scope", "Operation projectId does not match dispatch envelope projectId.", request.operation.correlationId)
    }

    const computedDigest = digestDispatchEnvelope(request.dispatchEnvelope)
    if (request.dispatchEnvelopeDigest !== computedDigest) {
      return failure("validation", "runtime.launch.invalid_digest", "Dispatch envelope digest does not match the actual envelope content.", request.operation.correlationId)
    }

    return undefined
  }

  async #resolveDirectory(request: LaunchAgentRequest): Promise<Result<string>> {
    try {
      const resolved = await this.#projects.resolve({
        projectId: request.dispatchEnvelope.projectId,
        projectPathId: request.dispatchEnvelope.projectPathId,
        nodeId: request.operation.nodeId,
      })
      if (!resolved.ok) return resolved

      if (!isAbsolute(resolved.value)) {
        return failure("policy_denied", "runtime.launch.project_directory", "The project directory failed containment verification.", request.operation.correlationId)
      }

      const canonicalTarget = canonicalizePath(resolved.value)
      const roots = typeof this.#allowedProjectRoots === "function" ? this.#allowedProjectRoots() : this.#allowedProjectRoots
      if (roots !== undefined && roots.length > 0) {
        const contained = roots.some((root) => isPathContained(canonicalTarget, canonicalizePath(root)))
        if (!contained) {
          return failure("policy_denied", "runtime.launch.project_directory", "The project directory failed containment verification.", request.operation.correlationId)
        }
      }

      return success(canonicalTarget)
    } catch {
      return failure("transient_transport", "runtime.launch.project_resolution", "Project path could not be resolved.", request.operation.correlationId)
    }
  }

  #createLifecycleEvent(
    active: CodexActiveSession,
    state: "starting" | "working" | "blocked" | "result_available" | "completed" | "failed" | "unknown",
    detail?: string,
    source: "hook" | "process_state" | "user_config" = "hook",
    confidence: "authoritative" | "observed" | "inferred" = "authoritative",
  ): AgentRuntimeEvent {
    return agentRuntimeEventSchema.parse({
      ...this.#eventScope(active),
      type: "lifecycle",
      state,
      source,
      confidence,
      ...(detail ? { detail } : {}),
    })
  }

  #eventScope(active: CodexActiveSession) {
    return {
      schemaVersion: 1 as const,
      eventId: this.#nextId("event"),
      projectId: active.session.projectId,
      runId: active.session.runId,
      taskId: active.session.taskId,
      dispatchId: active.session.dispatchId,
      sessionId: active.session.sessionId,
      nodeId: active.session.nodeId,
      occurredAt: this.#now(),
    }
  }

  #dispatchKey(request: LaunchAgentRequest): string {
    const { projectId, runId, dispatchId } = request.dispatchEnvelope
    return digestJson({ projectId, runId, dispatchId })
  }
}

function failure(category: ContractError["category"], code: string, message: string, correlationId?: string): Result<never> {
  return {
    ok: false,
    error: contractErrorSchema.parse({
      schemaVersion: 1,
      category,
      code,
      message,
      retryable: category === "transient_transport" || category === "timeout" || category === "runtime_failure" || category === "internal_failure",
      ...(correlationId ? { correlationId } : {}),
    }),
  }
}

function success<T>(value: T): Result<T> {
  return { ok: true, value }
}
