import type { FastifyInstance, FastifyReply } from "fastify"
import { effectiveRuntimeKind, resolveAcceptJobs, triggerRequestSchema, triggerResponseSchema, type EffectiveRuntimeKind } from "../../config/schemas.js"
import { createAuthProvider } from "../../security/auth-provider.js"
import { assertProjectAllowed } from "../../security/allowlist.js"
import { assertSourceAuthorized } from "../../security/source-authorization.js"
import { callerClaimsPlanApproval } from "../../planning/approval.js"
import { authorizeRuntimeCapability } from "../../runtime/job-runner.js"
import { requireIdentityGuard } from "../../pairing/verifier.js"
import { GitRefNotFoundError, resolveConfiguredRepository } from "../../runtime/repo-workspace.js"
import type { JobCheckout, JobRecord } from "../../jobs/types.js"
import type { TriggerRequest } from "../../config/types.js"
import { activeJobRunner, type AppDependencies } from "../app.js"
import { atCapacityBody, launchRunnerJob, terminalReporter } from "./claude-dispatch.js"
import { holdForApproval } from "./approval-hold.js"
import { PING_CAPABILITY, buildPong } from "../../jobs/ping.js"
import { CLI_VERSION } from "../../version.js"

export function registerTriggerRoute(app: FastifyInstance, dependencies: AppDependencies): void {
  // Built at registration, not per request: a null token with `bearer-token` mode
  // throws here, so a misconfigured profile fails when the app is created rather
  // than on the first inbound request.
  const auth = createAuthProvider(
    dependencies.config.security.auth_mode,
    dependencies.bearerToken,
  )
  // Phase 3 (ADR 0012): node signatures, after the bearer (defence in depth).
  const identity = requireIdentityGuard(dependencies.config.security.request_signing, dependencies.requestIdentity)

  app.post("/trigger", async (request, reply) => {
    if (!auth.validate(request.headers.authorization)) return reply.code(401).send({ error: "Unauthorized" })
    if (identity !== undefined) {
      const verified = await identity.check(request, (request.body as { source_agent_id?: unknown } | null)?.source_agent_id)
      if (!verified.ok) return reply.code(verified.status).send(verified.body)
    }

    const parsed = triggerRequestSchema.safeParse(request.body)
    if (!parsed.success) {
      dependencies.shadowMirror?.mirrorTrigger(request.body, false)
      return reply.code(400).send({ error: "Invalid trigger payload", details: parsed.error.issues })
    }
    const trigger = parsed.data

    if (trigger.target_agent_id !== dependencies.config.agent_id) return reply.code(404).send({ error: "Target agent not found here" })

    if (!resolveAcceptJobs(dependencies.config)) {
      return reply.code(409).send({
        error: "This node is not accepting jobs (accept_jobs: false)",
        code: "node_not_accepting_jobs",
      })
    }

    // Before 3.1.2 the OpenCode runtime took this caller-written field as an
    // approval. It no longer grants anything on any runtime; say so once per
    // request so a caller relying on it can see why its job is held.
    if (callerClaimsPlanApproval(trigger)) {
      request.log.warn(
        { source_agent_id: trigger.source_agent_id, capability: trigger.capability },
        'Ignoring metadata.plan_status "approved": only an operator on this node approves jobs (aibr approve)',
      )
    }

    // `aibr ping`: after the same authentication as any trigger, before anything
    // that would run work. See src/jobs/ping.ts.
    if (trigger.capability === PING_CAPABILITY) return await handlePing(trigger, reply, dependencies)

    try {
      assertSourceAuthorized(trigger.source_agent_id, trigger.capability, dependencies.config.security.allowed_sources)
      assertProjectAllowed(trigger.project_dir, dependencies.config.projects)
    } catch (error) {
      return reply.code(403).send({ error: error instanceof Error ? error.message : "Forbidden" })
    }

    const effectiveRuntime = effectiveRuntimeKind(dependencies.config, trigger.project_dir)
    return await handleRunnerTrigger(effectiveRuntime, trigger, request.body, reply, dependencies)
  })
}

/**
 * `/trigger` for all runner-backed runtimes (`claude`, `codex`, `opencode`),
 * after the shared bearer, source and project allowlist checks.
 */
async function handleRunnerTrigger(
  effectiveRuntime: EffectiveRuntimeKind,
  trigger: TriggerRequest,
  rawBody: unknown,
  reply: FastifyReply,
  dependencies: AppDependencies,
): Promise<FastifyReply> {
  const decision = authorizeRuntimeCapability(dependencies.config, trigger, effectiveRuntime)
  if (!decision.ok) return reply.code(decision.statusCode).send(decision.body)

  const dependencyReferences = trigger.depends_on ?? []
  // A held job is not `blocked`, so a dependency's report that arrives while
  // it waits for the operator would be dropped, and the job would then block
  // forever. Refused rather than half-supported.
  if (decision.approvalRequired && dependencyReferences.length > 0) {
    return reply.code(501).send({
      error: "depends_on cannot be combined with approval-gated triggers",
      code: "not_implemented",
    })
  }

  const runner = activeJobRunner(dependencies)
  if (runner === undefined || (runner.supportsRuntime !== undefined && !runner.supportsRuntime(effectiveRuntime))) {
    const message =
      effectiveRuntime === "claude"
        ? "Claude Code runtime is not available"
        : `${effectiveRuntime} runtime is not available`
    return reply.code(503).send({ error: message, code: "runtime_unavailable" })
  }
  if (trigger.ref !== undefined && trigger.repo === undefined) {
    return reply.code(400).send({ error: "ref requires repo", code: "ref_requires_repo" })
  }
  if (
    (effectiveRuntime === "opencode" || effectiveRuntime === "codex") &&
    decision.profile.script === undefined &&
    dependencies.config.repositories !== undefined &&
    Object.keys(dependencies.config.repositories).length > 0 &&
    trigger.repo === undefined
  ) {
    return reply.code(400).send({
      error: "repo is required for worktree-isolated runtimes when repositories are configured",
      code: "repo_required",
    })
  }

  const localDependencyIds = dependencyReferences.filter((dependency): dependency is string => typeof dependency === "string")
  const hasRemoteDependencies = localDependencyIds.length !== dependencyReferences.length
  let localDependenciesDone = true
  for (const dependencyId of localDependencyIds) {
    let dependency: JobRecord
    try {
      dependency = await dependencies.jobManager.getJob(dependencyId)
    } catch {
      return reply.code(400).send({ error: `Dependency job not found: ${dependencyId}` })
    }
    if (dependency.status !== "completed") localDependenciesDone = false
  }
  const willBlock = dependencyReferences.length > 0 && (hasRemoteDependencies || !localDependenciesDone)

  // Honest, not queued: a peer is told the node is full and retries.
  if (!decision.approvalRequired && !willBlock && runner.hasCapacity?.() === false) {
    return reply.code(429).send(atCapacityBody(dependencies))
  }

  // Resolve repo/ref/sha before createJob so blocked jobs already carry `checkout`.
  let checkout: JobCheckout | undefined
  if (trigger.repo !== undefined) {
    const repository = resolveConfiguredRepository(dependencies.config, trigger.repo)
    if (repository === undefined) {
      return reply
        .code(403)
        .send({ error: "Repository is not configured on this node", code: "repository_not_allowed" })
    }
    if (dependencies.repoWorkspaces === undefined) {
      return reply.code(503).send({ error: "Repository checkouts are not available on this node", code: "workspaces_unavailable" })
    }
    const ref = trigger.ref ?? repository.defaultRef
    try {
      checkout = { repo: repository.name, ref, sha: await dependencies.repoWorkspaces.resolveSha(repository, ref) }
    } catch (error) {
      if (error instanceof GitRefNotFoundError) return reply.code(400).send({ error: error.message, code: error.code })
      const message = error instanceof Error ? error.message : "git failed"
      return reply.code(502).send({ error: message, code: "git_failed" })
    }
  }

  let job: JobRecord
  try {
    job = await dependencies.jobManager.createJob(trigger, undefined, {
      awaitingApproval: decision.approvalRequired,
      ...(checkout !== undefined ? { checkout } : {}),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : "Trigger failed"
    if (message.includes("already exists")) return reply.code(409).send({ error: message })
    return reply.code(500).send({ error: message })
  }

  const base = {
    accepted: true,
    job_id: job.id,
    target_agent_id: dependencies.config.agent_id,
    status_url: `${dependencies.config.bridge.public_url}/jobs/${job.id}`,
    task_id: trigger.task_id,
    ...(checkout !== undefined ? { sha: checkout.sha } : {}),
  }

  if (decision.approvalRequired) return await holdForApproval(job, rawBody, reply, dependencies, base)

  if (willBlock) {
    await dependencies.jobManager.markBlocked(job.id, dependencyReferences)
    await dependencies.taskGraphSyncer.syncJobToTask(trigger.task_id ?? `#${job.id}`, "blocked", { Job: job.id })
    return reply.code(202).send(triggerResponseSchema.parse({ ...base, status: "blocked" }))
  }

  const launched = await launchRunnerJob(job, dependencies, { reportFailure: false })
  if (!launched.ok) return reply.code(launched.statusCode).send(launched.body)

  dependencies.shadowMirror?.mirrorTrigger(rawBody, true)
  return reply.code(202).send(
    triggerResponseSchema.parse({
      ...base,
      ...(launched.launch.runtimeSessionId !== undefined
        ? {
            runtime_session_id: launched.launch.runtimeSessionId,
            ...(effectiveRuntime === "opencode" ? { opencode_session_id: launched.launch.runtimeSessionId } : {}),
          }
        : {}),
      status: "accepted",
    }),
  )
}

/**
 * A no-op job: the caller is an enrolled source, nothing runs, the job is
 * completed at once and reported back through the normal callback path.
 */
async function handlePing(trigger: TriggerRequest, reply: FastifyReply, dependencies: AppDependencies): Promise<FastifyReply> {
  const source = dependencies.config.security.allowed_sources.find((s) => s.source_agent_id === trigger.source_agent_id)
  if (source === undefined) {
    return reply.code(403).send({ error: `Source ${trigger.source_agent_id} is not authorized`, code: "source_not_enrolled" })
  }
  if (trigger.repo !== undefined || trigger.ref !== undefined || (trigger.depends_on ?? []).length > 0) {
    return reply.code(400).send({ error: "A ping takes no repo, ref or depends_on", code: "invalid_ping" })
  }
  let job
  try {
    job = await dependencies.jobManager.createJob(trigger)
  } catch (error) {
    const message = error instanceof Error ? error.message : "Trigger failed"
    if (message.includes("already exists")) return reply.code(409).send({ error: message })
    return reply.code(500).send({ error: message })
  }
  const completed = await dependencies.jobManager.completePing(
    job.id,
    buildPong(dependencies.config, trigger.source_agent_id, CLI_VERSION),
  )
  // Delivered after the answer, like every finished job: the caller learns the
  // delivery outcome from `GET /jobs/:id` (`callbackDelivery`). Never throws.
  void terminalReporter(dependencies)(completed)
  return reply.code(202).send(
    triggerResponseSchema.parse({
      accepted: true,
      job_id: job.id,
      target_agent_id: dependencies.config.agent_id,
      status_url: `${dependencies.config.bridge.public_url}/jobs/${job.id}`,
      status: "accepted",
      ...(trigger.task_id !== undefined ? { task_id: trigger.task_id } : {}),
    }),
  )
}
