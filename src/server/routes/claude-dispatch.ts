/**
 * Launching an accepted runner-backed job (`claude`, `codex`, or `opencode`),
 * shared by `/trigger`, `POST /jobs/:id/approve`, `/report` unblocking, and
 * restart relaunch.
 */
import { effectiveRuntimeKind } from "../../config/schemas.js"
import { LaunchRefusedError } from "../../jobs/manager.js"
import { notRelaunchedError, relaunchJobs, waitUntil } from "../../jobs/reconcile.js"
import { createTerminalJobReporter } from "../../jobs/report.js"
import type { JobRecord } from "../../jobs/types.js"
import { JobLaunchError, RunnerAtCapacityError } from "../../runtime/job-runner.js"
import { activeJobRunner, type AppDependencies, type AppJobRunnerLaunch } from "../app.js"

/** Dependencies needed to launch or relaunch a job through `JobRunner`. */
export type RunnerDispatchDependencies = Pick<
  AppDependencies,
  | "config"
  | "bearerToken"
  | "jobManager"
  | "opencodeClient"
  | "taskGraphSyncer"
  | "callbackReporter"
  | "reportTerminalJob"
  | "jobRunner"
  | "claudeJobRunner"
  | "log"
>

export type RunnerLaunchOutcome =
  | { readonly ok: true; readonly launch: AppJobRunnerLaunch }
  | { readonly ok: false; readonly statusCode: 409 | 429 | 500 | 503; readonly body: { readonly error: string; readonly code?: string } }

/** Backwards-compatible alias for `RunnerLaunchOutcome`. */
export type ClaudeLaunchOutcome = RunnerLaunchOutcome

/**
 * Starts the job on the active runner, syncs the task graph and hands it to
 * the runner's monitor. On failure the job is marked failed; `reportFailure`
 * also delivers its report (the approve, unblock, and relaunch paths: the
 * original caller is waiting for a callback, not for this HTTP response). A
 * failure after the launch marker is always reported, by the runner
 * (`JobLaunchError`).
 */
export async function launchRunnerJob(
  job: JobRecord,
  dependencies: RunnerDispatchDependencies,
  options: { readonly reportFailure: boolean },
): Promise<RunnerLaunchOutcome> {
  const effectiveRuntime = effectiveRuntimeKind(dependencies.config, job.trigger.project_dir)
  const runner = activeJobRunner(dependencies)
  if (runner === undefined || (runner.supportsRuntime !== undefined && !runner.supportsRuntime(effectiveRuntime))) {
    const message =
      effectiveRuntime === "claude"
        ? "Claude Code runtime is not available"
        : `${effectiveRuntime} runtime is not available`
    return { ok: false, statusCode: 503, body: { error: message, code: "runtime_unavailable" } }
  }
  let launch: AppJobRunnerLaunch
  try {
    launch = await runner.start(job)
  } catch (error) {
    // Past the marker the runner already failed and reported the job.
    if (error instanceof JobLaunchError) {
      return { ok: false, statusCode: 500, body: { error: error.message, code: error.code } }
    }
    // The marker was refused (not `accepted`, already launched or launching):
    // the job belongs to another path. Leave it untouched; report nothing.
    if (error instanceof LaunchRefusedError) {
      return { ok: false, statusCode: 409, body: { error: error.message, code: error.code } }
    }
    const atCapacity = error instanceof RunnerAtCapacityError
    const message = error instanceof Error ? error.message : `${effectiveRuntime} launch failed`
    const failed = await dependencies.jobManager.markFailed(job.id, message).catch(() => undefined)
    if (failed !== undefined && options.reportFailure) await terminalReporter(dependencies)(failed)
    return atCapacity
      ? { ok: false, statusCode: 429, body: { error: message, code: "node_at_capacity" } }
      : { ok: false, statusCode: 500, body: { error: message } }
  }

  await dependencies.taskGraphSyncer.syncJobToTask(job.trigger.task_id ?? `#${job.id}`, "running", {
    Job: job.id,
    ...(launch.runtimeSessionId !== undefined ? { Session: launch.runtimeSessionId } : {}),
  })
  // `monitor` never rejects: it records the outcome and delivers the report itself.
  void runner.monitor(launch)
  return { ok: true, launch }
}

/**
 * Runtime-aware non-throwing launcher for unblocked dependent jobs across
 * `claude`, `codex`, and `opencode`. If the runner is unavailable, marks the
 * job failed with a `not_launched` error and reports it without throwing.
 */
export async function launchUnblockedJob(
  job: JobRecord,
  dependencies: RunnerDispatchDependencies,
): Promise<void> {
  try {
    const effectiveRuntime = effectiveRuntimeKind(dependencies.config, job.trigger.project_dir)
    const runner = activeJobRunner(dependencies)
    if (runner === undefined || (runner.supportsRuntime !== undefined && !runner.supportsRuntime(effectiveRuntime))) {
      const error = `not_launched: ${effectiveRuntime} runtime is not available`
      const failed = await dependencies.jobManager.markFailed(job.id, error).catch(() => undefined)
      if (failed !== undefined) {
        await dependencies.taskGraphSyncer.syncJobToTask(job.trigger.task_id ?? `#${job.id}`, "failed").catch(() => undefined)
        await terminalReporter(dependencies)(failed).catch(() => undefined)
      }
      return
    }
    await launchRunnerJob(job, dependencies, { reportFailure: true })
  } catch (error) {
    dependencies.log?.(
      "warn",
      `failed to launch unblocked job ${job.id}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/** Backwards-compatible alias for `launchRunnerJob`. */
export const launchClaudeJob = launchRunnerJob

/**
 * Launches one `accepted` job that a restart found never launched
 * (`reconcileJobsAfterRestart`), as `aibr approve` does: failing and reporting
 * it on error. Startup awaits this before serving, so it never waits for a
 * slot: when the node is full (more cleared jobs than
 * `limits.max_concurrent_jobs`) the job is declined (`notRelaunchedError`:
 * it never started) and the requester decides whether to dispatch it again.
 */
export async function relaunchRunnerJob(job: JobRecord, dependencies: RunnerDispatchDependencies): Promise<void> {
  if (activeJobRunner(dependencies)?.hasCapacity?.() === false) {
    const failed = await dependencies.jobManager
      .markFailed(job.id, notRelaunchedError("no free slot (limits.max_concurrent_jobs)"))
      .catch(() => undefined)
    if (failed !== undefined) {
      await dependencies.taskGraphSyncer.syncJobToTask(job.trigger.task_id ?? `#${job.id}`, "failed").catch(() => undefined)
      await terminalReporter(dependencies)(failed)
    }
    return
  }
  const outcome = await launchRunnerJob(job, dependencies, { reportFailure: true })
  if (!outcome.ok && outcome.statusCode === 503) {
    const failed = await dependencies.jobManager
      .markFailed(job.id, notRelaunchedError(outcome.body.error))
      .catch(() => undefined)
    if (failed !== undefined) {
      await dependencies.taskGraphSyncer.syncJobToTask(job.trigger.task_id ?? `#${job.id}`, "failed").catch(() => undefined)
      await terminalReporter(dependencies)(failed)
    }
  }
}

/** Backwards-compatible alias for `relaunchRunnerJob`. */
export const relaunchClaudeJob = relaunchRunnerJob

/**
 * Launches all `accepted` jobs a restart found never launched
 * (`reconcileJobsAfterRestart`), oldest first.
 *
 * Non-OpenCode jobs relaunch directly via `relaunchRunnerJob`. For OpenCode
 * jobs in the batch, OpenCode's health is checked ONCE before calling
 * `markLaunchStarted`, waiting at most `opencodeReadyTimeoutMs` (default 15 s).
 * If OpenCode stays unhealthy, every OpenCode job in the batch is declined
 * with `notRelaunchedError("OpenCode unavailable")` (`launchStartedAt` left
 * untouched) and reported.
 */
export async function relaunchRunnerJobs(
  jobs: readonly JobRecord[],
  dependencies: RunnerDispatchDependencies,
  options: { readonly opencodeReadyTimeoutMs?: number; readonly healthPollMs?: number } = {},
): Promise<void> {
  if (jobs.length === 0) return
  const nonOpencode: JobRecord[] = []
  const opencode: JobRecord[] = []
  for (const job of jobs) {
    const effectiveRuntime = effectiveRuntimeKind(dependencies.config, job.trigger.project_dir)
    if (effectiveRuntime === "opencode") {
      opencode.push(job)
    } else {
      nonOpencode.push(job)
    }
  }

  if (nonOpencode.length > 0) {
    await relaunchJobs(nonOpencode, (job) => relaunchRunnerJob(job, dependencies))
  }

  if (opencode.length > 0) {
    const healthy = await waitUntil(() => dependencies.opencodeClient.health(), {
      timeoutMs: options.opencodeReadyTimeoutMs ?? 15_000,
      intervalMs: options.healthPollMs ?? 500,
    })
    await relaunchJobs(opencode, async (job) => {
      if (healthy) {
        await relaunchRunnerJob(job, dependencies)
        return
      }
      const failed = await dependencies.jobManager
        .markFailed(job.id, notRelaunchedError("OpenCode unavailable"))
        .catch(() => undefined)
      if (failed !== undefined) {
        await dependencies.taskGraphSyncer.syncJobToTask(job.trigger.task_id ?? `#${job.id}`, "failed").catch(() => undefined)
        await terminalReporter(dependencies)(failed)
      }
    })
  }
}

/** The answer when the node is already running its limit of jobs. */
export function atCapacityBody(dependencies: AppDependencies): { error: string; code: string } {
  const limit = dependencies.config.limits?.max_concurrent_jobs ?? 2
  return {
    error: `This node is already running its limit of ${limit} concurrent job(s) (limits.max_concurrent_jobs). Retry later.`,
    code: "node_at_capacity",
  }
}

export function terminalReporter(
  dependencies: Pick<AppDependencies, "reportTerminalJob" | "jobManager" | "callbackReporter" | "config" | "bearerToken">,
): (job: JobRecord) => Promise<void> {
  return (
    dependencies.reportTerminalJob ??
    createTerminalJobReporter({
      jobManager: dependencies.jobManager,
      callbackReporter: dependencies.callbackReporter,
      agentId: dependencies.config.agent_id,
      bearerToken: dependencies.bearerToken,
    })
  )
}

/** Quotes a value for a POSIX shell when it is not already a plain word. */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9._:@%+=,/-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * What the operator runs on this node to approve the job. The job id can be
 * caller-chosen, so it is shell-quoted: a hint a human pastes into a terminal
 * must never be a way to run a peer's command.
 */
export function approveHint(jobId: string, profileName: string | undefined): string {
  return `aibr approve ${shellWord(jobId)}${profileName !== undefined ? ` --profile ${shellWord(profileName)}` : ""}`
}
