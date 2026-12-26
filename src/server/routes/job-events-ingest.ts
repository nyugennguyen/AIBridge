/**
 * Requester ingest route for worker-pushed job status events (`POST /jobs/events`)
 * — ADR 0018 §4.
 *
 * Security invariants:
 * - Always requires a valid ed25519 node signature (even if
 *   `security.request_signing` is `"off"` or `"optional"`), refusing unsigned
 *   requests with `401 signature_required`.
 * - Verified signer id must equal `source_agent_id`, and `source_agent_id` must
 *   be in `security.allowed_sources` (`capabilities: []` suffices; never grants
 *   trigger rights).
 * - Deduplicates idempotently on `seq <= last_event_seq` and never regresses a
 *   terminal dispatch status back to a non-terminal status.
 */
import type { FastifyInstance } from "fastify"
import { jobStatusEventSchema } from "../../config/schemas.js"
import type { DispatchStatus } from "../../jobs/dispatch-ledger.js"
import { createAuthProvider } from "../../security/auth-provider.js"
import type { AppDependencies } from "../app.js"

const TERMINAL_DISPATCH_STATUSES: ReadonlySet<DispatchStatus> = new Set([
  "completed",
  "failed",
  "timed_out",
  "callback_failed",
  "worker_lost",
])

export function registerJobEventsIngestRoute(app: FastifyInstance, dependencies: AppDependencies): void {
  const auth = createAuthProvider(
    dependencies.config.security.auth_mode,
    dependencies.bearerToken,
  )

  app.post("/jobs/events", async (request, reply) => {
    if (!auth.validate(request.headers.authorization)) {
      return reply.code(401).send({ error: "Unauthorized" })
    }

    if (dependencies.requestIdentity === undefined) {
      return reply.code(401).send({
        error: "Signed request required for /jobs/events",
        code: "signature_required",
      })
    }

    const verified = await dependencies.requestIdentity.check(
      request,
      (request.body as { source_agent_id?: unknown } | null)?.source_agent_id,
      { requireSigned: true },
    )
    if (!verified.ok) return reply.code(verified.status).send(verified.body)

    const parsed = jobStatusEventSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid job status event payload", details: parsed.error.issues })
    }

    const event = parsed.data
    if (event.target_agent_id !== dependencies.config.agent_id) {
      return reply.code(404).send({ error: "Target agent not found here" })
    }

    const source = dependencies.config.security.allowed_sources.find(
      (candidate) => candidate.source_agent_id === event.source_agent_id,
    )
    if (!source) {
      return reply.code(403).send({ error: `Source ${event.source_agent_id} is not authorized` })
    }

    if (dependencies.dispatchLedger !== undefined) {
      const existing = await dependencies.dispatchLedger.get(event.job_id)
      if (existing === undefined) {
        return reply.code(404).send({ error: `Unknown job_id "${event.job_id}"`, code: "unknown_job" })
      }
      if (event.seq <= existing.last_event_seq) {
        return reply.code(202).send({ accepted: true, duplicate: true })
      }
      if (TERMINAL_DISPATCH_STATUSES.has(existing.last_status) && !TERMINAL_DISPATCH_STATUSES.has(event.status)) {
        return reply.code(202).send({ accepted: true, duplicate: true })
      }
      const applied = await dependencies.dispatchLedger.applyEvent({
        job_id: event.job_id,
        seq: event.seq,
        status: event.status,
        ...(event.error !== undefined ? { error: event.error } : {}),
        occurred_at: event.occurred_at,
      })
      return reply.code(202).send({ accepted: true, duplicate: !applied.applied })
    }

    return reply.code(202).send({ accepted: true, duplicate: false })
  })
}
