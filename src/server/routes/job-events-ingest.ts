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
 * - Applies atomically through `DispatchLedger.applyEvent()` so deduplication
 *   on `seq <= last_event_seq` and terminal non-regression ("end once") hold
 *   under concurrent requests.
 */
import type { FastifyInstance } from "fastify"
import { jobStatusEventSchema } from "../../config/schemas.js"
import { createAuthProvider } from "../../security/auth-provider.js"
import type { AppDependencies } from "../app.js"

export function registerJobEventsIngestRoute(
  app: FastifyInstance,
  dependencies: AppDependencies,
): void {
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
      const result = await dependencies.dispatchLedger.applyEvent({
        job_id: event.job_id,
        peer: event.source_agent_id,
        seq: event.seq,
        status: event.status,
        kind: event.kind,
        occurred_at: event.occurred_at,
        ...(event.error !== undefined ? { error: event.error } : {}),
        ...(event.summary !== undefined ? { summary: event.summary } : {}),
        ...(event.approve_hint !== undefined ? { approve_hint: event.approve_hint } : {}),
        ...(event.handoff !== undefined ? { handoff: event.handoff } : {}),
      })
      if (result.mismatch) {
        return reply.code(403).send({
          code: "peer_mismatch",
          error: "Event source does not match dispatched peer",
        })
      }
      if (result.entry === undefined) {
        return reply.code(404).send({ code: "unknown_job", error: "Unknown job" })
      }
      if (!result.applied) {
        return reply.code(202).send({ accepted: true, duplicate: true })
      }
      if (dependencies.onDispatchEventApplied !== undefined) {
        try {
          await dependencies.onDispatchEventApplied(result.entry, event)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          dependencies.log?.("warn", `onDispatchEventApplied failed for job ${event.job_id} seq ${event.seq}: ${message}`)
        }
      }
      return reply.code(202).send({ accepted: true, duplicate: false })
    }

    return reply.code(202).send({ accepted: true, duplicate: false })
  })
}
