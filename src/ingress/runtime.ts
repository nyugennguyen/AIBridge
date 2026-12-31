/**
 * The Tier 2 runtime: every dependency the engine needs to decide whether an
 * admitted request is allowed, and to carry an allowed one out.
 *
 * ## Why this is one factory and not two
 *
 * `aibr serve` (ingress owner, pre-M7.14) and `aibr worker` (Tier 2 drain loop)
 * reach the same decisions through the same objects: the same `JobManager` over
 * the same job store, the same `CallbackReporter` with the same origin binding,
 * the same session monitor. Building that graph twice — once per command — is how
 * a plan review, a source allowlist, or a callback policy ends up enforced in the
 * process that admits work and quietly absent from the process that executes it.
 * ADR 0008 §2.2 makes the worker the SOLE authority for authorization, so there
 * must be exactly one construction of that authority.
 *
 * What differs between the two commands is only whether an HTTP listener is
 * attached: `createApp` in [`src/server/app.ts`](../server/app.ts) for `serve`,
 * nothing at all for `worker`. Neither difference touches a decision.
 */

import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { loadConfig } from "../config/loader.js"
import { effectiveRuntimeKind, resolveAcceptJobs } from "../config/schemas.js"
import type { BridgeConfig } from "../config/types.js"
import type { JobRecord } from "../jobs/types.js"
import { JobManager } from "../jobs/manager.js"
import { JsonFileJobStore } from "../jobs/store.js"
import { SqliteJobEventLog } from "../jobs/sqlite-event-log.js"
import { SqliteEventStore } from "../orchestration/event-store/index.js"
import { finishEndedJob } from "../jobs/dependents.js"
import { SdkOpencodeClientAdapter } from "../opencode/client.js"
import type { OpencodeClient } from "../opencode/types.js"
import { StaticPermissionPolicy } from "../opencode/permissions.js"
import { waitForIdle } from "../opencode/monitor.js"
import { startOpencodeSession } from "../opencode/launch.js"
import { CallbackReporter } from "../callback/reporter.js"
import { EgressOutboxStore } from "../callback/egress-outbox.js"
import { StatusEventPusher } from "../callback/status-event-pusher.js"
import { FileTaskGraphSyncer } from "../tasks/syncer.js"
import { createTerminalJobReporter } from "../jobs/report.js"
import { createProfileRequestSigner } from "../pairing/signer.js"
import { ClaudeJobRunner, type ClaudeJobRunnerOptions } from "../runtime/claude-job-runner.js"
import { buildClaudeLaunchProfile, createClaudeDriver } from "../runtime/claude-driver.js"
import { createCodexDriver } from "../runtime/codex-driver.js"
import { createOpencodeDriver } from "../runtime/opencode-driver.js"
import { discoverInstalledRuntimes, type InstalledRuntimeSummary } from "../runtime/discovery.js"
import { launchRunnerJob } from "../server/routes/claude-dispatch.js"
import type { CodexRuntimeAdapterOptions } from "../runtime/codex-adapter.js"
import type { RuntimeDriver, WorkerRuntimeKind } from "../runtime/driver.js"
import { JobRunner, toOpaqueId } from "../runtime/job-runner.js"
import { RepoWorkspaceManager } from "../runtime/repo-workspace.js"
import { FileRuntimeProcessRegistry, RUNTIME_PROCESSES_DIR } from "../runtime/process-registry.js"
import { terminateOrphanedRuntimeProcesses, type OrphanOutcome } from "../runtime/orphan-processes.js"
import { redactSecretsFromText } from "../runtime/sanitizer.js"

/**
 * The OpenCode client of a node whose runtime is not OpenCode. Health is
 * `false` and every session operation throws, so a path that still reaches
 * for OpenCode (the router drain loop, `/report` unblocking) fails loudly
 * instead of contacting a server that was never configured.
 */
class UnconfiguredOpencodeClient implements OpencodeClient {
  async health(): Promise<boolean> {
    return false
  }
  async createSession(): Promise<never> {
    throw new Error("OpenCode is not configured on this node (runtime.kind is not \"opencode\")")
  }
  async sendPromptAsync(): Promise<never> {
    return this.createSession()
  }
  async subscribeEvents(): Promise<never> {
    return this.createSession()
  }
  async getSessionStatus(): Promise<never> {
    return this.createSession()
  }
  async replyPermission(): Promise<never> {
    return this.createSession()
  }
  async abortSession(): Promise<never> {
    return this.createSession()
  }
}

export interface RuntimeOptions {
  readonly configPath: string
  readonly stateDir: string
  /**
   * The shared bearer secret, or `null` for a profile in `none` mode. The callback
   * reporter omits the `Authorization` header entirely when this is null, rather
   * than sending a malformed one -- a peer that requires a token answers 401
   * either way, but only one of those looks like a bug in the log.
   */
  readonly bearerToken: string | null
  /**
   * The operator credential, or `null` when none is configured. Unlike the
   * shared bearer secret (which admits peers and carries no per-caller identity),
   * this secret is the sole basis for user-kind `actor` claims — charter approval
   * and direct revision authority (ADR 0008 §4). `null` fail-closes that
   * authority: no caller may claim `kind: "user"`.
   */
  readonly operatorToken?: string | null
  readonly environment: Record<string, string>
  /** The profile being served; included in `approve_hint` on status pushes. */
  readonly profileName?: string
  /** Where startup actions are logged (the orphaned-process pass). Default: stderr. */
  readonly log?: (level: "info" | "warn" | "error", message: string) => void
  readonly deps?: {
    readonly opencodeClient?: OpencodeClient
    readonly monitorSession?: (job: JobRecord) => Promise<void>
    readonly egressOutboxStore?: EgressOutboxStore
    /** Adapter overrides for the Claude runner (tests inject a fake `spawn`). */
    readonly claudeAdapterOptions?: ClaudeJobRunnerOptions["adapterOptions"]
    /** Adapter overrides for the Codex driver (tests inject a fake `spawn`). */
    readonly codexAdapterOptions?: Omit<CodexRuntimeAdapterOptions, "nodeId" | "installationId" | "projects" | "launchProfile">
    /** Worktree manager override (tests inject one over a fake git runner). */
    readonly repoWorkspaces?: RepoWorkspaceManager
    /** Cached local runtime CLI summaries override (avoids spawning probes in tests). */
    readonly installedRuntimes?: InstalledRuntimeSummary[]
    /** Runtime discovery probe override (tests inject a stub). */
    readonly discoverRuntimes?: () => Promise<InstalledRuntimeSummary[]>
  }
}

export interface Runtime {
  readonly config: BridgeConfig
  readonly opencodeClient: OpencodeClient
  readonly jobManager: JobManager
  readonly taskGraphSyncer: FileTaskGraphSyncer
  readonly callbackReporter: CallbackReporter
  readonly eventStore?: SqliteEventStore
  readonly egressOutboxStore?: EgressOutboxStore
  /** Present when `runtime.kind` is `claude`: executes `/trigger` jobs on Claude Code. */
  readonly claudeJobRunner?: ClaudeJobRunner
  /** Present when `codex` is configured on the node or any project (3.3.0, ADR 0020). */
  readonly jobRunner?: JobRunner
  /** Present when `runtime.kind` is `claude` or `codex`: resolves and checks out `repo`@`ref` for jobs. */
  readonly repoWorkspaces?: RepoWorkspaceManager
  /** Drives one job to a terminal state and delivers its report. */
  readonly monitorSession: (job: JobRecord) => Promise<void>
  /** Re-delivers the report of a job already known to be terminal. */
  readonly reportTerminalJob: (job: JobRecord) => Promise<void>
  /**
   * Whether a monitor in THIS process is driving the job (an OpenCode session
   * monitor or the Claude runner). The periodic sweep leaves such jobs to
   * their monitor, which enforces the deadline and stops the process.
   */
  readonly isJobActive: (jobId: string) => boolean
  /** Runtime processes (Claude Code, scripts) spawned for jobs, recorded until they exit. */
  readonly processRegistry: FileRuntimeProcessRegistry
  /** What startup did with the runtime processes a previous bridge left running. */
  readonly orphanedProcesses: readonly OrphanOutcome[]
  /** Local runtime CLI summaries probed once during `createRuntime`. */
  readonly installedRuntimes: InstalledRuntimeSummary[]
}

export async function createRuntime(options: RuntimeOptions): Promise<Runtime> {
  const config = await loadConfig(options.configPath)
  const acceptsJobs = resolveAcceptJobs(config)

  // Orchestrator nodes (`accept_jobs: false`) construct no runtime drivers,
  // OpenCode client, or worktree manager. A Claude or Codex node never
  // constructs (or contacts) an OpenCode client unless at least one project
  // overrides runtime.kind to "opencode".
  const usesOpencode =
    acceptsJobs &&
    (config.runtime.kind === "opencode" || config.projects.some((project) => project.runtime?.kind === "opencode"))
  const usesClaude =
    acceptsJobs &&
    (config.runtime.kind === "claude" || config.projects.some((project) => project.runtime?.kind === "claude"))
  const usesCodex =
    acceptsJobs &&
    (config.runtime.kind === "codex" || config.projects.some((project) => project.runtime?.kind === "codex"))
  const needsWorkspaces = usesClaude || usesCodex || usesOpencode
  const opencodeConfig = usesOpencode ? config.opencode : undefined
  const installedRuntimes =
    options.deps?.installedRuntimes ??
    (await (options.deps?.discoverRuntimes ??
      (() => discoverInstalledRuntimes({ nodeId: config.agent_id, env: options.environment })))())
  const opencodeClient: OpencodeClient =
    options.deps?.opencodeClient ??
    (opencodeConfig
      ? new SdkOpencodeClientAdapter({
          baseUrl: opencodeConfig.base_url,
          username: opencodeConfig.username,
          password: options.environment[opencodeConfig.password_env],
        })
      : new UnconfiguredOpencodeClient())

  await mkdir(options.stateDir, { recursive: true })
  const eventStore = SqliteEventStore.open({ path: join(options.stateDir, "events.sqlite") })
  const ownsEgressOutbox = options.deps?.egressOutboxStore === undefined
  let egressOutboxStore: EgressOutboxStore | undefined
  try {
    // Every error stored on a job is served by `GET /jobs/:id` and, for jobs
    // without a runtime result (OpenCode), is the `/report` summary. Text from
    // OpenCode or its client library is scrubbed of this node's secrets first.
    const knownSecrets = [
      options.bearerToken,
      options.operatorToken,
      opencodeConfig !== undefined ? options.environment[opencodeConfig.password_env] : undefined,
    ].filter((value): value is string => typeof value === "string" && value.length > 0)
    // `GET /jobs/:id/events`: SQLite v3 event store (`<state>/events.sqlite`),
    // redacted like job results (block R) before anything is written. Existing
    // `*.events.jsonl` files in `<state>/jobs` are imported once on startup.
    const jobEvents = new SqliteJobEventLog(eventStore, {
      legacyJobsDir: join(options.stateDir, "jobs"),
      redact: (text) => redactSecretsFromText(text, knownSecrets),
    })
    await jobEvents.importAllLegacyFiles()
    const resolvedEgressOutbox =
      options.deps?.egressOutboxStore ??
      new EgressOutboxStore(join(options.stateDir, "egress_outbox.db"))
    egressOutboxStore = resolvedEgressOutbox
    const signer = createProfileRequestSigner({ stateDir: options.stateDir, agentId: config.agent_id })
    const statusEventPusher = new StatusEventPusher({
      agentId: config.agent_id,
      agents: config.agents,
      outboxStore: resolvedEgressOutbox,
      bearerToken: options.bearerToken,
      signer,
      ...(options.profileName !== undefined ? { profileName: options.profileName } : {}),
    })
    const jobManager = new JobManager(new JsonFileJobStore(join(options.stateDir, "jobs")), {
      redactError: (text) => redactSecretsFromText(text, knownSecrets),
      events: jobEvents,
      onStatusEvent: (job, event) => {
        const { delivered } = statusEventPusher.enqueueAndDeliver(job, event)
        void delivered.catch(() => undefined)
      },
    })
    const taskGraphSyncer = new FileTaskGraphSyncer(join(options.stateDir, "tasks.md"))
    const callbackReporter = new CallbackReporter({
      attempts: config.timeouts.callback_retry_attempts,
      baseDelayMs: 250,
      agents: config.agents,
      outboxStore: resolvedEgressOutbox,
      // Phase 3: reports are signed with this node's key when it has one.
      signer,
    })
    const reportTerminalJob = createTerminalJobReporter({
      jobManager,
      callbackReporter,
      agentId: config.agent_id,
      bearerToken: options.bearerToken,
    })

    // Runtime processes a previous bridge spawned and could not stop (it was
    // SIGKILLed or crashed): stopped first, before their worktrees are swept,
    // jobs are reconciled or relaunched, or anything is served. Only a verified
    // process is signalled (`terminateOrphanedRuntimeProcesses`). The caller
    // holds the profile's state lock, so no live process owns these records.
    const processRegistry = new FileRuntimeProcessRegistry(join(options.stateDir, RUNTIME_PROCESSES_DIR))
    const orphanedProcesses = await terminateOrphanedRuntimeProcesses({
      registry: processRegistry,
      ...(options.log !== undefined ? { log: options.log } : {}),
    })

    // Per-job worktrees under `<state>/repos` and `<state>/worktrees` (Phase 5).
    // Nothing runs yet, so every worktree on disk was left by a previous process.
    const repoWorkspaces = needsWorkspaces
      ? (options.deps?.repoWorkspaces ?? new RepoWorkspaceManager({ stateDir: options.stateDir, knownSecrets }))
      : undefined
    if (repoWorkspaces !== undefined) await repoWorkspaces.sweepStale().catch(() => undefined)

    const runnerKnownSecrets = knownSecrets
    const claudeJobRunner = usesClaude
      ? new ClaudeJobRunner({
            config,
            jobManager,
            taskGraphSyncer,
            reportTerminalJob,
            events: jobEvents,
            processTracker: processRegistry,
            ...(repoWorkspaces !== undefined ? { workspaces: repoWorkspaces } : {}),
            // Redacted from script output tails, should a script echo them.
            knownSecrets: runnerKnownSecrets,
            adapterOptions: {
              // The adapter's sanitizer forwards PATH, HOME and the Claude
              // provider credentials (ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN)
              // from this environment and strips other secrets.
              env: options.environment,
              ...options.deps?.claudeAdapterOptions,
            },
          })
        : undefined

    const needsJobRunner = usesClaude || usesCodex || usesOpencode
    const jobRunner = needsJobRunner
      ? (() => {
          const nodeId = toOpaqueId(config.agent_id, "node")
          const drivers: Partial<Record<WorkerRuntimeKind, RuntimeDriver>> = {}
          if (usesCodex) {
            drivers.codex = createCodexDriver({
              config,
              nodeId,
              processTracker: processRegistry,
              adapterOptions: {
                env: options.environment,
                ...options.deps?.codexAdapterOptions,
              },
            })
          }
          if (usesOpencode) {
            drivers.opencode = createOpencodeDriver({ client: opencodeClient })
          }
          if (usesClaude) {
            drivers.claude = createClaudeDriver({
              config,
              nodeId,
              processTracker: processRegistry,
              pollIntervalMs: 1_000,
              adapterOptions: {
                env: options.environment,
                ...options.deps?.claudeAdapterOptions,
              },
              launchProfileFor: (request) => {
                const capability = request.dispatchEnvelope.requestedCapabilities[0]
                const name = Object.keys(config.capability_profiles ?? {}).find(
                  (candidate) => toOpaqueId(candidate, "capability") === capability,
                )
                if (name === undefined) throw new Error("The dispatch names no configured capability profile.")
                return buildClaudeLaunchProfile(config, name)
              },
            })
          }
          let runnerRef: JobRunner | undefined
          const runner = new JobRunner({
            config,
            jobManager,
            taskGraphSyncer,
            reportTerminalJob,
            onJobEnded: async (terminal) => {
              await finishEndedJob(terminal, {
                jobManager,
                reportTerminalJob,
                syncFailedTask: (failed) =>
                  taskGraphSyncer.syncJobToTask(failed.trigger.task_id ?? `#${failed.id}`, "failed"),
                launch: async (unblocked) => {
                  await launchRunnerJob(
                    unblocked,
                    {
                      config,
                      bearerToken: options.bearerToken,
                      jobManager,
                      opencodeClient,
                      taskGraphSyncer,
                      callbackReporter,
                      reportTerminalJob,
                      ...(runnerRef !== undefined ? { jobRunner: runnerRef } : {}),
                      ...(claudeJobRunner !== undefined ? { claudeJobRunner } : {}),
                      ...(options.log !== undefined ? { log: options.log } : {}),
                    },
                    { reportFailure: true },
                  )
                },
              })
            },
            events: jobEvents,
            processTracker: processRegistry,
            drivers,
            resolveRuntime: (job) => effectiveRuntimeKind(config, job.trigger.project_dir),
            ...(repoWorkspaces !== undefined ? { workspaces: repoWorkspaces } : {}),
            scriptEnv: options.environment,
            knownSecrets: runnerKnownSecrets,
          })
          runnerRef = runner
          return runner
        })()
      : undefined

    // OpenCode jobs whose session monitor is running in this process. The
    // periodic sweep skips them: `waitForIdle` enforces their deadline itself.
    const monitoredJobs = new Set<string>()
    const baseMonitorSession: (job: JobRecord) => Promise<void> =
      options.deps?.monitorSession ??
      (async (job) => {
        if (!job.opencodeSessionId) throw new Error(`Job ${job.id} has no opencode session`)
        let failure: string | undefined
        try {
          await waitForIdle(opencodeClient, job.opencodeSessionId, {
            directory: job.trigger.project_dir,
            timeoutMs: job.trigger.timeout_seconds * 1000,
            pollIntervalMs: 1000,
            permissionPolicy: new StaticPermissionPolicy(config.permissions),
            operatorApproved: job.approval?.status === "approved",
          })
        } catch (error) {
          failure = error instanceof Error ? error.message : "Session failed"
        }
        let terminalJob: JobRecord
        try {
          terminalJob = failure === undefined ? await jobManager.markCompleted(job.id) : await jobManager.markFailed(job.id, failure)
        } catch {
          // Already terminal: whoever ended it owns its report.
          return
        }
        await taskGraphSyncer
          .syncJobToTask(job.trigger.task_id ?? `#${job.id}`, failure === undefined ? "done" : "failed")
          .catch(() => undefined)

        // Dependents are settled with guarded writes (a dependent a cancel or
        // the sweep ended meanwhile is skipped), the ones failed here are
        // reported here, and nothing in it can stop this job's own report.
        await finishEndedJob(terminalJob, {
          jobManager,
          reportTerminalJob,
          syncFailedTask: (failed) => taskGraphSyncer.syncJobToTask(failed.trigger.task_id ?? `#${failed.id}`, "failed"),
          launch: async (unblocked) => {
            try {
              const { running } = await startOpencodeSession(unblocked, { jobManager, opencodeClient, reportTerminalJob })
              void monitorSession(running).catch(async (err: unknown) => {
                const failed = await jobManager
                  .markFailed(unblocked.id, err instanceof Error ? err.message : "Session monitor failed")
                  .catch(() => undefined)
                if (failed !== undefined) await reportTerminalJob(failed)
              })
            } catch {
              // OpenCode refused: the job is already failed and reported. The
              // marker refused: another path owns this job; leave it alone.
            }
          },
        })
      })
    const monitorSession = async (job: JobRecord): Promise<void> => {
      monitoredJobs.add(job.id)
      try {
        await baseMonitorSession(job)
      } finally {
        monitoredJobs.delete(job.id)
      }
    }
    const isJobActive = (jobId: string): boolean =>
      monitoredJobs.has(jobId) ||
      (claudeJobRunner?.activeJobIds().includes(jobId) ?? false) ||
      (jobRunner?.isActive(jobId) ?? false)

    return {
      config,
      opencodeClient,
      jobManager,
      taskGraphSyncer,
      callbackReporter,
      eventStore,
      egressOutboxStore: resolvedEgressOutbox,
      ...(claudeJobRunner ? { claudeJobRunner } : {}),
      ...(jobRunner ? { jobRunner } : {}),
      ...(repoWorkspaces ? { repoWorkspaces } : {}),
      monitorSession,
      reportTerminalJob,
      isJobActive,
      processRegistry,
      orphanedProcesses,
      installedRuntimes,
    }
  } catch (error) {
    if (ownsEgressOutbox) {
      egressOutboxStore?.close()
    }
    eventStore.close()
    throw error
  }
}
