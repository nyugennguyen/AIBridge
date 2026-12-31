import Fastify from "fastify"
import type { FastifyInstance } from "fastify"
import type { EffectiveRuntimeKind } from "../config/schemas.js"
import type { BridgeConfig } from "../config/types.js"
import type { JobRecord } from "../jobs/types.js"
import type { JobManager } from "../jobs/manager.js"
import type { OpencodeClient } from "../opencode/types.js"
import type { CallbackReporter } from "../callback/reporter.js"
import type { TaskGraphSyncer } from "../tasks/types.js"
import { registerHealthRoute } from "./routes/health.js"
import { registerJobsRoute } from "./routes/jobs.js"
import { registerJobApiRoutes, type JobEventStreamLimits } from "./routes/job-api.js"
import type { JobEventLog } from "../jobs/events.js"
import { registerReportRoute } from "./routes/report.js"
import { registerJobEventsIngestRoute } from "./routes/job-events-ingest.js"
import { registerTriggerRoute } from "./routes/trigger.js"
import type { ShadowIngressMirror } from "./shadow.js"
import type { ClaudeJobRunner } from "../runtime/claude-job-runner.js"
import { registerEnrollRoute } from "./routes/enroll.js"
import type { RequestIdentityGuard } from "../pairing/verifier.js"
import type { PairingAcceptor } from "../pairing/service.js"
import type { RepoWorkspaceManager } from "../runtime/repo-workspace.js"
import { InMemoryApprovalLedger, type ApprovalLedger } from "../jobs/approval-ledger.js"
import type { DispatchLedger, DispatchLedgerEntry } from "../jobs/dispatch-ledger.js"
import type { JobStatusEvent, ReportCallback } from "../config/types.js"
import type { MemoryRepository } from "../memory/ports.js"
import type { InstalledRuntimeSummary } from "../runtime/discovery.js"
import { registerOperatorRoutes } from "./routes/operator.js"

export interface AppJobRunnerLaunch {
  readonly job: JobRecord
  readonly cwd: string
  readonly timeoutSeconds: number
  readonly runtimeSessionId?: string
  readonly startedAtMs?: number
}

export interface AppJobRunnerPort {
  start(job: JobRecord): Promise<AppJobRunnerLaunch>
  monitor(launch: AppJobRunnerLaunch): Promise<JobRecord | undefined>
  hasCapacity?(): boolean
  stopAll?(reason?: string, waitMs?: number): Promise<string[]>
  stop?(jobId: string, reason: string, waitMs?: number): Promise<"stopping" | "already_stopping" | "not_active">
  isActive?(jobId: string): boolean
  supportsRuntime?(kind: EffectiveRuntimeKind): boolean
}

export interface AppDependencies {
  config: BridgeConfig
  /**
   * The shared bearer secret, or `null` when the profile runs with
   * `security.auth_mode: "none"`.
   *
   * Nullable by design rather than by omission: it is read from a secret file that
   * `aibr setup` declines to write in `none` mode, and a caller holding `""` would
   * be indistinguishable from a caller holding no opinion. The routes resolve this
   * against `config.security.auth_mode` through `createAuthProvider`, which fails
   * closed if the two disagree.
   */
  bearerToken: string | null
  /**
   * The operator credential, or `null` when none is configured.
   *
   * The shared bearer secret admits PEERS (machine-to-machine callers); it
   * carries no per-caller identity, so on its own it cannot distinguish a human
   * operator from a peer agent. Operator actions (approve, reject, the kill
   * switch) and reading any job therefore rest on this second secret: an
   * authenticated state, not a self-asserted payload field (ADR 0008 §4,
   * ADR 0013). `null` fail-closes that authority.
   */
  operatorToken?: string | null
  jobManager: JobManager
  opencodeClient: OpencodeClient
  callbackReporter: CallbackReporter
  monitorSession: (job: JobRecord) => Promise<void>
  /**
   * Executes `/trigger` jobs when `config.runtime.kind` is `claude`. Absent on
   * an OpenCode node; a Claude node without one answers 503 rather than
   * falling back to OpenCode.
   */
  claudeJobRunner?: Pick<ClaudeJobRunner, "start" | "monitor"> &
    Partial<Pick<ClaudeJobRunner, "hasCapacity" | "stopAll" | "stop" | "isActive" | "supportsRuntime">>
  /**
   * Unified multi-runtime `JobRunner` (3.3.0, ADR 0020). When present, routes
   * prefer it over `claudeJobRunner`.
   */
  jobRunner?: AppJobRunnerPort
  /**
   * What `GET /jobs/:id/events` reads. Absent: the job manager's own log
   * (`JobManager.eventLog`), else an empty in-memory one.
   */
  jobEvents?: JobEventLog
  /** How often an SSE stream re-reads the log when no event was pushed. Default 1 s; tests shorten it. */
  jobEventPollMs?: number
  /** Caps on open `GET /jobs/:id/events` SSE streams (global 64, per caller 8, per job 16 by default). */
  jobEventStreamLimits?: Partial<JobEventStreamLimits>
  /** How long `POST /jobs/:id/cancel` waits for the runner to end the job before answering 202. Default 15 s. */
  cancelStopWaitMs?: number
  /** The bridge log (`aibr logs`). Cancels are recorded here with the caller. Absent: not logged. */
  log?: (level: "info" | "warn" | "error", message: string) => void
  /**
   * Resolves a trigger's `repo` + `ref` to a pinned sha (Phase 5). Absent: a
   * trigger naming a `repo` is answered 503.
   */
  repoWorkspaces?: Pick<RepoWorkspaceManager, "resolveSha">
  /**
   * Audit log of approval requests, operator decisions and kill-switch use
   * (ADR 0013). Absent: an in-memory ledger (tests); `startBridge` always
   * supplies the file-backed one.
   */
  approvalLedger?: ApprovalLedger
  /** Durable requester-side dispatch ledger updated when `/report` arrives (3.3.0). */
  readonly dispatchLedger?: DispatchLedger
  /** Optional local runtime CLI discovery summaries exposed on `GET /health` (3.3.0). */
  readonly installedRuntimes?: InstalledRuntimeSummary[]
  /** Optional project memory repository for persisting `/report` handoffs (3.3.0). */
  readonly memoryRepository?: MemoryRepository
  /** Optional hook invoked after a pushed `/jobs/events` status event mutates the dispatch ledger. */
  readonly onDispatchEventApplied?: (entry: DispatchLedgerEntry, event: JobStatusEvent) => Promise<void> | void
  /** Optional hook invoked after `/report` updates the dispatch ledger. */
  readonly onReportApplied?: (entry: DispatchLedgerEntry, report: ReportCallback) => Promise<void> | void
  /** Delivers the report of a job an operator ended (reject / expiry). Defaults to one built from `callbackReporter`. */
  reportTerminalJob?: (job: JobRecord) => Promise<void>
  /** The profile this bridge serves; only used to print an exact `aibr approve` hint. */
  profileName?: string
  /** This host's own addresses, for the operator endpoints' same-host check. Injectable for tests. */
  localAddresses?: () => ReadonlySet<string>
  taskGraphSyncer: TaskGraphSyncer
  shadowMirror?: ShadowIngressMirror
  /**
   * Phase 3 (ADR 0012): verifies ed25519 node signatures on `/trigger` and
   * `/report`. Required when `security.request_signing` is not `off`; one
   * instance is shared by both routes so they share one replay guard.
   */
  readonly requestIdentity?: RequestIdentityGuard
  /** Serves `POST /enroll` (pairing) when present. */
  readonly pairing?: PairingAcceptor
}

export function activeJobRunner(dependencies: Pick<AppDependencies, "jobRunner" | "claudeJobRunner">): AppJobRunnerPort | undefined {
  return dependencies.jobRunner ?? dependencies.claudeJobRunner
}

export function createApp(dependencies: AppDependencies): FastifyInstance {
  const app = Fastify({ bodyLimit: 1_048_576, logger: false })
  // One ledger for the trigger route (approval requested) and the operator
  // routes (decisions), so the chain is a single sequence.
  if (dependencies.approvalLedger === undefined) dependencies = { ...dependencies, approvalLedger: new InMemoryApprovalLedger() }
  registerHealthRoute(app, dependencies)
  registerTriggerRoute(app, dependencies)
  registerJobsRoute(app, dependencies)
  registerJobApiRoutes(app, dependencies)
  registerReportRoute(app, dependencies)
  registerJobEventsIngestRoute(app, dependencies)
  registerEnrollRoute(app, dependencies)
  registerOperatorRoutes(app, dependencies)
  return app
}
