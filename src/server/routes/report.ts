import type { FastifyInstance } from "fastify"
import { reportCallbackSchema } from "../../config/schemas.js"
import { createAuthProvider } from "../../security/auth-provider.js"
import { requireIdentityGuard } from "../../pairing/verifier.js"
import { RemoteReportApplyError, type DependentsOutcome } from "../../jobs/manager.js"
import type { DispatchLedgerEntry } from "../../jobs/dispatch-ledger.js"
import { writeReportHandoffToMemory } from "../../memory/handoff-writer.js"
import type { AppDependencies } from "../app.js"
import { launchUnblockedJob, terminalReporter } from "./claude-dispatch.js"

export function registerReportRoute(app: FastifyInstance, dependencies: AppDependencies): void {
  const auth = createAuthProvider(
    dependencies.config.security.auth_mode,
    dependencies.bearerToken,
  )

  // Phase 3 (ADR 0012): the reporting worker signs; its verified id must be
  // the report's `source_agent_id`.
  const identity = requireIdentityGuard(dependencies.config.security.request_signing, dependencies.requestIdentity)

  app.post("/report", async (request, reply) => {
    if (!auth.validate(request.headers.authorization)) return reply.code(401).send({ error: "Unauthorized" })
    if (identity !== undefined) {
      const verified = await identity.check(request, (request.body as { source_agent_id?: unknown } | null)?.source_agent_id)
      if (!verified.ok) return reply.code(verified.status).send(verified.body)
    }
    const parsed = reportCallbackSchema.safeParse(request.body)
    if (!parsed.success) {
      dependencies.shadowMirror?.mirrorReport(request.body, false)
      return reply.code(400).send({ error: "Invalid report payload", details: parsed.error.issues })
    }

    const report = parsed.data
    if (report.target_agent_id !== dependencies.config.agent_id) return reply.code(404).send({ error: "Target agent not found here" })
    const source = dependencies.config.security.allowed_sources.find(
      (candidate) => candidate.source_agent_id === report.source_agent_id,
    )
    if (!source) return reply.code(403).send({ error: `Source ${report.source_agent_id} is not authorized` })

    // Persist report durably in requester's dispatch ledger BEFORE 202 (ADR 0018, §3.3 inv 4).
    let ledgerEntry: DispatchLedgerEntry | undefined
    let shouldWakeOnReport = false
    if (dependencies.dispatchLedger !== undefined) {
      const reportInput = {
        job_id: report.job_id,
        peer: report.source_agent_id,
        status: report.status,
        summary: report.summary,
        findings: report.findings,
        artifacts: report.artifacts,
        started_at: report.started_at,
        completed_at: report.completed_at,
        ...(report.sha !== undefined ? { sha: report.sha } : {}),
      }
      if (dependencies.dispatchLedger.applyReportChecked !== undefined) {
        const result = await dependencies.dispatchLedger.applyReportChecked(reportInput)
        if (result.mismatch) {
          return reply.code(403).send({
            code: "peer_mismatch",
            error: "Report source does not match dispatched peer",
          })
        }
        ledgerEntry = result.entry
        shouldWakeOnReport = result.applied && !result.created
      } else {
        ledgerEntry = await dependencies.dispatchLedger.applyReport(reportInput)
        shouldWakeOnReport = true
      }
    }

    if (shouldWakeOnReport && ledgerEntry !== undefined && dependencies.onReportApplied !== undefined) {
      try {
        await dependencies.onReportApplied(ledgerEntry, report)
      } catch (error) {
        dependencies.log?.(
          "warn",
          `onReportApplied failed for job ${report.job_id}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    if (dependencies.memoryRepository !== undefined) {
      try {
        const result = await writeReportHandoffToMemory({
          report,
          config: dependencies.config,
          ...(ledgerEntry !== undefined ? { ledgerEntry } : {}),
          memoryRepository: dependencies.memoryRepository,
        })
        if (!result.ok) {
          dependencies.log?.("warn", `memory handoff write failed for job ${report.job_id}: ${result.error ?? "unknown error"}`)
        }
      } catch (error) {
        dependencies.log?.(
          "warn",
          `memory handoff write failed for job ${report.job_id}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    let outcome: DependentsOutcome
    let failure: RemoteReportApplyError | undefined
    try {
      outcome = await dependencies.jobManager.applyRemoteReport({
        source_agent_id: report.source_agent_id,
        job_id: report.job_id,
        status: report.status,
      })
    } catch (error) {
      // The store failed: launch and report what was settled anyway, then
      // answer 500 as before so the sender retries.
      if (!(error instanceof RemoteReportApplyError)) throw error
      failure = error
      outcome = error.outcome
    }
    const { unblocked, failed } = outcome
    // A dependent this report failed is reported by this call: it made the
    // terminal write. The report is an outbound POST to that dependent's own
    // requester, which may be offline, so it is NOT awaited: the peer sending
    // this `/report` must get its answer now. The delivery is marked `pending`
    // first, so a crash before it goes out is re-delivered at startup
    // (`listCallbackRetries`), and the reporter's durable outbox retries it.
    for (const job of failed) {
      await dependencies.jobManager.markCallbackDelivery(job.id, "pending").catch(() => undefined)
      void dependencies.taskGraphSyncer.syncJobToTask(job.trigger.task_id ?? `#${job.id}`, "failed").catch(() => undefined)
      void terminalReporter(dependencies)(job).catch((error: unknown) => {
        dependencies.log?.("warn", `report of dependent job ${job.id} failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    for (const job of unblocked) {
      void launchUnblockedJob(job, dependencies)
    }
    if (failure !== undefined) throw failure.reason
    dependencies.shadowMirror?.mirrorReport(request.body, true)
    return reply.code(202).send({ accepted: true })
  })
}
