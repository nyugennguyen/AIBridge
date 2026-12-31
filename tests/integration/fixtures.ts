import { mkdtemp } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { effectiveRuntimeKind } from "../../src/config/schemas.js"
import type { BridgeConfig } from "../../src/config/types.js"
import type { OpencodeClient, OpencodeEvent, PermissionDecision, SessionStatus } from "../../src/opencode/types.js"
import type { TaskEntry, TaskGraphSyncer } from "../../src/tasks/types.js"
import type { JobRecord, JobStatus } from "../../src/jobs/types.js"
import type { JobStore } from "../../src/jobs/store.js"
import { CallbackReporter } from "../../src/callback/reporter.js"
import { finishEndedJob } from "../../src/jobs/dependents.js"
import { JobManager } from "../../src/jobs/manager.js"
import { createTerminalJobReporter } from "../../src/jobs/report.js"
import { JsonFileJobStore } from "../../src/jobs/store.js"
import { JobRunner } from "../../src/runtime/job-runner.js"
import { createOpencodeDriver } from "../../src/runtime/opencode-driver.js"
import { createApp, type AppDependencies } from "../../src/server/app.js"
import { launchRunnerJob } from "../../src/server/routes/claude-dispatch.js"

export class InMemoryJobStore implements JobStore {
  private readonly jobs = new Map<string, JobRecord>()

  async get(id: string): Promise<JobRecord | undefined> {
    return this.jobs.get(id)
  }

  async list(): Promise<JobRecord[]> {
    return [...this.jobs.values()]
  }

  async listByStatus(status: JobStatus): Promise<JobRecord[]> {
    return [...this.jobs.values()].filter((j) => j.status === status)
  }

  async save(job: JobRecord): Promise<void> {
    this.jobs.set(job.id, job)
  }
}

export function testConfig(): BridgeConfig {
  return {
    agent_id: "test-vps",
    role: "worker",
    bridge: { host: "0.0.0.0", port: 8787, public_url: "http://test-vps.tailnet:8787", ingress_mode: "engine" },
    runtime: { kind: "opencode" },
    opencode: { base_url: "http://127.0.0.1:4096", server_port: 4096, username: "opencode", password_env: "OPENCODE_SERVER_PASSWORD" },
    security: {
      auth_mode: "bearer-token",
      allowed_sources: [{ source_agent_id: "dev-main", capabilities: ["testing"], requires_plan_approval: ["deployment"] }],
    },
    permissions: { default_response: "reject", allow_tools: ["read"], require_plan_approval_for_tools: ["bash"] },
    capability_profiles: {
      testing: { requires_approval: false, opencode: { allow_tools: ["read"] } },
      deployment: { requires_approval: false, opencode: { allow_tools: ["read"] } },
    },
    projects: [{ id: "app", path: "/srv/apps/app", capabilities: ["testing"] }],
    agents: [{ id: "dev-main", url: "http://dev-main.tailnet:8787", capabilities: ["development"] }],
    timeouts: { default_job_seconds: 60, callback_retry_attempts: 1 },
    planning: { plan_annotator_enabled: true, require_approval_for: ["deployment"] },
  }
}

export class FakeOpencodeClient implements OpencodeClient {
  createdSessions = 0
  sentPrompts = 0

  async health(): Promise<boolean> {
    return true
  }

  async createSession(): Promise<{ id: string }> {
    this.createdSessions += 1
    return { id: `ses_${this.createdSessions}` }
  }

  async sendPromptAsync(): Promise<void> {
    this.sentPrompts += 1
  }

  async subscribeEvents(): Promise<AsyncIterable<OpencodeEvent>> {
    return (async function* () {})()
  }

  async getSessionStatus(): Promise<SessionStatus> {
    return "idle"
  }

  async replyPermission(_sessionId: string, _permissionId: string, _response: PermissionDecision): Promise<void> {}
  async abortSession(): Promise<void> {}
}

export class FakeTaskGraphSyncer implements TaskGraphSyncer {
  synced: Array<{ jobId: string; status: string; metadata?: Record<string, string> }> = []

  async getTasks(): Promise<TaskEntry[]> {
    return []
  }

  async syncJobToTask(jobId: string, status: string, metadata?: Record<string, string>): Promise<void> {
    this.synced.push({ jobId, status, metadata })
  }

  async parseTaskDependencies(): Promise<Map<string, string[]>> {
    return new Map()
  }

  startWatching(): void {}
  stopWatching(): void {}
}

/**
 * A `testConfig()` with `security.auth_mode` set to `"none"`.
 *
 * Separate from an inline patch so every test that needs an unauthenticated node
 * starts from the same baseline: a test that only overrode `auth_mode` while
 * leaving `bridge.host` alone would be asserting about a bridge bound to
 * `0.0.0.0`, which is the exposure the mode is meant to rule out.
 */
export function testConfigNoAuth(): BridgeConfig {
  const config = testConfig()
  return {
    ...config,
    bridge: { ...config.bridge, host: "100.64.0.7" },
    security: { ...config.security, auth_mode: "none" },
  }
}

export interface BuildTestAppOverrides {
  jobManager?: JobManager
  opencodeClient?: FakeOpencodeClient
  taskGraphSyncer?: TaskGraphSyncer
  /**
   * Replaces the default `testConfig()`. Pass `testConfigNoAuth()` to exercise the
   * routes with no authentication.
   */
  config?: BridgeConfig
  /**
   * Overrides the bearer secret injected into the app. `null` models a profile
   * whose secret file is absent, which is what `auth_mode: "none"` produces.
   */
  bearerToken?: string | null
  /**
   * The operator credential presented by human-authority callers. `null`
   * (the default) fail-closes the operator routes.
   */
  operatorToken?: string | null
  /** The Claude job runner, for a config whose `runtime.kind` is `claude`. */
  claudeJobRunner?: AppDependencies["claudeJobRunner"]
  /** Unified multi-runtime `JobRunner` (3.3.0, ADR 0020). */
  jobRunner?: AppDependencies["jobRunner"]
  /** Phase 4/5 seams: repository pinning, approval ledger, reporting, same-host check. */
  repoWorkspaces?: AppDependencies["repoWorkspaces"]
  approvalLedger?: AppDependencies["approvalLedger"]
  reportTerminalJob?: AppDependencies["reportTerminalJob"]
  profileName?: string
  localAddresses?: AppDependencies["localAddresses"]
}

export async function buildTestApp(overrides: BuildTestAppOverrides = {}) {
  const config = overrides.config ?? testConfig()
  const bearerToken = overrides.bearerToken ?? "secret"
  const opencode = overrides.opencodeClient ?? new FakeOpencodeClient()
  const taskGraphSyncer = overrides.taskGraphSyncer ?? new FakeTaskGraphSyncer()
  const jobManager = overrides.jobManager ?? new JobManager(new JsonFileJobStore(await mkdtemp(join(tmpdir(), "aibridge-integration-"))))
  const callbackReporter = new CallbackReporter({ attempts: 1, baseDelayMs: 1, fetcher: async () => new Response(null, { status: 200 }) })
  const reportTerminalJob =
    overrides.reportTerminalJob ??
    createTerminalJobReporter({ jobManager, callbackReporter, agentId: config.agent_id, bearerToken })

  let jobRunner = overrides.jobRunner
  if (jobRunner === undefined && overrides.claudeJobRunner === undefined && config.runtime.kind === "opencode") {
    let runnerRef: JobRunner | undefined
    const depsBase = {
      config,
      bearerToken,
      jobManager,
      opencodeClient: opencode,
      taskGraphSyncer,
      callbackReporter,
      reportTerminalJob,
    }
    const runner = new JobRunner({
      config,
      jobManager,
      taskGraphSyncer,
      reportTerminalJob,
      ...(jobManager.eventLog !== undefined ? { events: jobManager.eventLog } : {}),
      drivers: { opencode: createOpencodeDriver({ client: opencode, pollIntervalMs: 10 }) },
      resolveRuntime: (job) => effectiveRuntimeKind(config, job.trigger.project_dir),
      onJobEnded: async (terminal) => {
        await finishEndedJob(terminal, {
          jobManager,
          reportTerminalJob,
          syncFailedTask: (failed) => taskGraphSyncer.syncJobToTask(failed.trigger.task_id ?? `#${failed.id}`, "failed"),
          launch: async (unblocked) => {
            await launchRunnerJob(
              unblocked,
              { ...depsBase, ...(runnerRef !== undefined ? { jobRunner: runnerRef } : {}) },
              { reportFailure: true },
            )
          },
        })
      },
    })
    runnerRef = runner
    jobRunner = runner
  }

  const app = createApp({
    config,
    bearerToken,
    operatorToken: overrides.operatorToken ?? null,
    jobManager,
    opencodeClient: opencode,
    callbackReporter,
    monitorSession: async () => undefined,
    taskGraphSyncer,
    ...(overrides.claudeJobRunner === undefined ? {} : { claudeJobRunner: overrides.claudeJobRunner }),
    ...(jobRunner === undefined ? {} : { jobRunner }),
    ...(overrides.repoWorkspaces === undefined ? {} : { repoWorkspaces: overrides.repoWorkspaces }),
    ...(overrides.approvalLedger === undefined ? {} : { approvalLedger: overrides.approvalLedger }),
    ...(overrides.reportTerminalJob === undefined ? {} : { reportTerminalJob }),
    ...(overrides.profileName === undefined ? {} : { profileName: overrides.profileName }),
    ...(overrides.localAddresses === undefined ? {} : { localAddresses: overrides.localAddresses }),
  })
  return { app, config, opencode, taskGraphSyncer, jobManager }
}

export function validTrigger(overrides: Record<string, unknown> = {}) {
  return {
    job_id: "job_1",
    source_agent_id: "dev-main",
    target_agent_id: "test-vps",
    capability: "testing",
    project_dir: "/srv/apps/app",
    prompt: "Run tests.",
    callback_url: "http://dev-main.tailnet:8787/report",
    timeout_seconds: 60,
    ...overrides,
  }
}
