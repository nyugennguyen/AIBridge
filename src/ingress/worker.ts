/**
 * `aibr worker` — the Tier 2 drain loop as a process.
 *
 * ## What this process is
 *
 * The router admits; this executes. It reads the same `ingress_outbox` the router
 * writes, claims rows, re-runs the full semantic validation the HTTP route used
 * to run ([`IngressDrainer`](../ingress/drainer.ts)), dispatches to OpenCode, and
 * acknowledges. It binds no socket, so a compromised or stalled worker cannot
 * become an ingress.
 *
 * ## Why it never creates the store
 *
 * [`IngressOutbox.fromPath`] opens with `create: false`, and the path rules below
 * are the router's rules, restated. A store that appears from nothing is a queue
 * that has lost every row it admitted: the router would refuse to serve against
 * it, this process would drain an empty one, and both would look healthy.
 * Provisioning is an explicit operator step (`aibr-router --init-store`), which is
 * also why there is no in-memory fallback here and no `catch` that starts one.
 */

import { createRuntime, type Runtime, type RuntimeOptions } from "./runtime.js"
import { IngressDrainer, type IngressLifecycleObserver } from "./drainer.js"
import { startEgressOutboxDrain } from "../callback/reporter.js"
import { notRelaunchedError, reconcileJobsAfterRestart, relaunchJobs, startPeriodicSweep, waitUntil, type RestartReconcileResult } from "../jobs/reconcile.js"
import { startOpencodeSession } from "../opencode/launch.js"
import { acquireStateLock, type StateLock } from "../host/state-lock.js"

export const INGRESS_OUTBOX_ENV = "AIBRIDGE_INGRESS_OUTBOX"

export interface IngressWorkerHandle {
  readonly drainer: IngressDrainer
  /** The engine this process is running. */
  readonly runtime: Runtime
  /** The validated profile configuration. */
  readonly config: Runtime["config"]
  /** The engine's job manager. */
  readonly jobManager: Runtime["jobManager"]
  /**
   * Rows in `ingress_outbox` that are still claimable.
   *
   * Read through the drainer's own connection rather than a second one: the drainer
   * owns the store handle, and a snapshot callback that opened its own connection per
   * client would put a file handle on the hot path for a number that changes
   * roughly once per drain cycle.
   */
  pendingIngressCount(): number
  /** Resolves once the poll loop has stopped. Idempotent. */
  readonly stopped: Promise<void>
  stop(): void
  /**
   * What the startup pass did with the job store it found (see
   * `reconcileJobsAfterRestart`). Every relaunched job had been handed to
   * OpenCode before `startIngressWorker` returned.
   */
  readonly restartReconcile: RestartReconcileResult
}

export interface IngressWorkerOptions extends RuntimeOptions {
  /** Defaults to `$AIBRIDGE_INGRESS_OUTBOX`; absolute, or refused. */
  readonly storePath?: string
  readonly pollIntervalMs?: number
  /**
   * Told about each durable write, after it commits.
   *
   * Optional because a worker with no observer must not pay for it.
   */
  readonly ingressObserver?: IngressLifecycleObserver
  /** Period of the deadline sweep. Default 60 s; tests shorten it. */
  readonly sweepIntervalMs?: number
  /** Period of the background egress outbox drain loop. Default 5 s; tests shorten it. */
  readonly egressDrainIntervalMs?: number
}

export const DEFAULT_POLL_INTERVAL_MS = 500

/**
 * Resolve and validate the admission store path.
 *
 * Refuses a relative path for the same reason the router does: which file this
 * process opens must not depend on the working directory a supervisor chose, and
 * two of them produce two empty queues with no error anywhere.
 */
export function resolveStorePath(
  configured: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string {
  const value = configured ?? env[INGRESS_OUTBOX_ENV]
  if (value === undefined || value.length === 0) {
    throw new Error(
      `${INGRESS_OUTBOX_ENV} is required. The worker drains the queue the router admits into; ` +
        `it has no default path and it never creates one. Provision the store with ` +
        `"aibr-router --init-store" and point this variable at it.`,
    )
  }
  if (!value.startsWith("/")) {
    throw new Error(
      `${INGRESS_OUTBOX_ENV} must be an absolute path, and ${JSON.stringify(value)} is not. ` +
        `A relative path resolves against this process's working directory, which is ` +
        `whatever a supervisor chose, and two of them produce two empty queues.`,
    )
  }
  return value
}

/**
 * Starts the drain loop. Takes the profile's state lock first and holds it
 * until `stop()`: a second worker or bridge on the same profile refuses to
 * start (`StateLockHeldError`) instead of reconciling the live one's jobs.
 */
export async function startIngressWorker(
  options: IngressWorkerOptions,
): Promise<IngressWorkerHandle> {
  const storePath = resolveStorePath(options.storePath, options.environment)
  const lock = acquireStateLock(options.stateDir)
  try {
    return await startIngressWorkerHoldingLock(options, storePath, lock)
  } catch (error) {
    lock.release()
    throw error
  }
}

async function startIngressWorkerHoldingLock(
  options: IngressWorkerOptions,
  storePath: string,
  lock: StateLock,
): Promise<IngressWorkerHandle> {
  const runtime = await createRuntime(options)

  let drainer: IngressDrainer
  try {
    drainer = IngressDrainer.fromPath(storePath, {
      config: runtime.config,
      jobManager: runtime.jobManager,
      opencodeClient: runtime.opencodeClient,
      callbackReporter: runtime.callbackReporter,
      taskGraphSyncer: runtime.taskGraphSyncer,
      monitorSession: runtime.monitorSession,
      reportTerminalJob: runtime.reportTerminalJob,
      observer: options.ingressObserver,
    })
  } catch (error) {
    runtime.eventStore?.close()
    throw new Error(
      `Cannot open the admission store at ${storePath}: ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        `The store is provisioned by "aibr-router --init-store"; this process will not ` +
        `create it and will not fall back to memory, because an empty in-memory queue ` +
        `would silently drop every row the router admitted.`,
    )
  }

  // This process executes the router's jobs, so it owns the restart pass
  // (block K) and the periodic deadline sweep, as `aibr serve` does in engine
  // mode. Before the first drain: nothing here is running yet.
  const callbackRetries = await runtime.jobManager.listCallbackRetries()
  const reconciled = await reconcileJobsAfterRestart({
    jobManager: runtime.jobManager,
    config: runtime.config,
    taskGraphSyncer: runtime.taskGraphSyncer,
    abortOpencodeSession: (sessionId) => runtime.opencodeClient.abortSession(sessionId),
  })
  for (const job of [...reconciled.swept, ...reconciled.interrupted, ...reconciled.declined, ...callbackRetries]) {
    void runtime.reportTerminalJob(job)
  }
  // Awaited before the first drain, so a relaunch never races new work.
  // Router mode forbids capability_profiles (see bridgeConfigSchema.superRefine)
  // and dispatches through startOpencodeSession in IngressDrainer, so relaunch
  // uses the same legacy OpenCode launcher here after a single health wait.
  if (reconciled.relaunch.length > 0) {
    const healthy = await waitUntil(() => runtime.opencodeClient.health(), {
      timeoutMs: 15_000,
      intervalMs: 500,
    })
    await relaunchJobs(reconciled.relaunch, async (job) => {
      if (!healthy) {
        const failed = await runtime.jobManager
          .markFailed(job.id, notRelaunchedError("OpenCode unavailable"))
          .catch(() => undefined)
        if (failed !== undefined) {
          await runtime.taskGraphSyncer.syncJobToTask(job.trigger.task_id ?? `#${job.id}`, "failed").catch(() => undefined)
          await runtime.reportTerminalJob(failed)
        }
        return
      }
      const { running } = await startOpencodeSession(job, {
        jobManager: runtime.jobManager,
        opencodeClient: runtime.opencodeClient,
        reportTerminalJob: runtime.reportTerminalJob,
      })
      await runtime.taskGraphSyncer.syncJobToTask(job.trigger.task_id ?? `#${job.id}`, "running").catch(() => undefined)
      void runtime.monitorSession(running)
    })
  }
  const restartReconcile = reconciled
  const stopSweep = startPeriodicSweep({
    jobManager: runtime.jobManager,
    reportTerminalJob: runtime.reportTerminalJob,
    isActive: runtime.isJobActive,
    ...(options.sweepIntervalMs !== undefined ? { intervalMs: options.sweepIntervalMs } : {}),
  })
  const stopEgressDrain = startEgressOutboxDrain({
    callbackReporter: runtime.callbackReporter,
    bearerToken: options.bearerToken,
    ...(options.egressDrainIntervalMs !== undefined ? { intervalMs: options.egressDrainIntervalMs } : {}),
  })

  drainer.start(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)

  let stop: () => void = () => {}
  const stopped = new Promise<void>((resolve) => {
    stop = () => {
      stopSweep()
      stopEgressDrain()
      drainer.stop()
      runtime.eventStore?.close()
      lock.release()
      resolve()
    }
  })

  return {
    drainer,
    runtime,
    config: runtime.config,
    jobManager: runtime.jobManager,
    pendingIngressCount: () => drainer.pendingCount(),
    stopped,
    stop,
    restartReconcile,
  }
}
