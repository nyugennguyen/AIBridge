/**
 * Project memory handoff writer for `/report` callbacks.
 *
 * Imports directly from sibling memory modules (never `./index.js`, which
 * re-exports V3 workflow helpers) so only the durable handoff write path is
 * pulled into the bridge runtime.
 */

import { createHash } from "node:crypto"
import { join, resolve } from "node:path"

import type { BridgeConfig, ReportCallback } from "../config/types.js"
import type { DispatchLedgerEntry } from "../jobs/dispatch-ledger.js"
import { nodeIdSchema, runIdSchema, taskIdSchema, timestampSchema } from "../orchestration/identifiers.js"
import type { Actor } from "../orchestration/types.js"
import { redactSecretsFromText } from "../runtime/sanitizer.js"
import { FileMemoryRepository } from "./file-repository.js"
import type { MemoryRepository } from "./ports.js"
import { buildHandoffAppendInput, MAX_SUMMARY_CHARACTERS } from "./summarization.js"

const OPAQUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const MAX_ARTIFACTS = 32
const MAX_ARTIFACT_DESCRIPTION_LENGTH = 512

export interface WriteReportHandoffInput {
  readonly report: ReportCallback
  readonly config: BridgeConfig
  readonly ledgerEntry?: DispatchLedgerEntry
  readonly memoryRepository: MemoryRepository
  readonly now?: () => Date
}

export interface WriteReportHandoffResult {
  readonly ok: boolean
  readonly duplicate?: boolean
  readonly memoryId?: string
  readonly error?: string
}

/**
 * Create a durable `FileMemoryRepository` rooted at `<stateDir>/memory`.
 */
export function createProjectMemoryRepository(
  stateDir: string,
  options: { readonly now?: () => string } = {},
): FileMemoryRepository {
  return new FileMemoryRepository(join(stateDir, "memory"), {
    now: options.now ?? (() => new Date().toISOString()),
  })
}

/**
 * Persist a redacted, fixed-shape handoff record derived from a `/report`
 * callback into project memory. Never throws; duplicate ids are treated as
 * idempotent success (`duplicate: true`).
 */
export async function writeReportHandoffToMemory(
  input: WriteReportHandoffInput,
): Promise<WriteReportHandoffResult> {
  try {
    const { report, config, ledgerEntry, memoryRepository } = input
    const projectId = resolveProjectId(config, ledgerEntry)
    const runId = runIdSchema.parse(
      ledgerEntry?.orchestrator_session_id
        ? sanitizeOpaqueId(ledgerEntry.orchestrator_session_id, "run")
        : sanitizeOpaqueId(report.job_id, "run"),
    )
    const taskId = taskIdSchema.parse(sanitizeOpaqueId(report.job_id, "task"))
    const sourceNodeId = nodeIdSchema.parse(sanitizeOpaqueId(report.source_agent_id, "node"))
    const author: Actor = { kind: "node", nodeId: sourceNodeId }
    const toRoleId = sanitizeOpaqueId(report.target_agent_id, "role")
    // Prefer `report.completed_at` when valid so retried `/report` deliveries
    // produce the same content key and hit `memory.duplicate_id` idempotently.
    const createdAt =
      normalizeUtcTimestamp(report.completed_at) ?? (input.now?.() ?? new Date()).toISOString()

    let didRedact = false
    const redact = (value: string): string => {
      const redacted = redactSecretsFromText(value)
      if (redacted !== value) didRedact = true
      return redacted
    }

    const rawError = extractReportError(report, ledgerEntry)
    const redactedSummaryBody = redact(report.summary).trim()
    const redactedError = rawError !== undefined ? redact(rawError).trim() : ""

    let combinedSummary = redactedSummaryBody
    if (redactedError.length > 0 && !combinedSummary.includes(redactedError)) {
      combinedSummary =
        combinedSummary.length > 0
          ? `${combinedSummary}\nError: ${redactedError}`
          : `Error: ${redactedError}`
    }
    const summary =
      combinedSummary.length > 0
        ? combinedSummary.slice(0, MAX_SUMMARY_CHARACTERS)
        : `Job ${report.job_id} ${report.status}`.slice(0, MAX_SUMMARY_CHARACTERS)

    // Store redacted artifact path descriptions in `sourceReferences`, never
    // `artifactReferences`, because filesystem paths contain `/` and fail
    // `artifactIdSchema`.
    const artifactReferences: string[] = []
    for (const artifact of report.artifacts.slice(0, MAX_ARTIFACTS)) {
      const safeType = redact(artifact.type).trim() || "artifact"
      const safePath = redact(artifact.path).trim()
      if (safePath.length === 0) continue
      artifactReferences.push(`${safeType}:${safePath}`.slice(0, MAX_ARTIFACT_DESCRIPTION_LENGTH))
    }

    const built = buildHandoffAppendInput(
      {
        projectId,
        runId,
        taskId,
        toRoleId,
        fromActor: { kind: "node", nodeId: sourceNodeId },
        summary,
        sensitivity: "public_to_project",
      },
      author,
      createdAt,
      {
        ...(artifactReferences.length > 0 ? { sourceReferences: artifactReferences } : {}),
        ...(didRedact ? { redaction: { status: "redacted" } } : {}),
      },
    )

    if (!built.ok) {
      return { ok: false, error: built.error.message }
    }

    const appended = await memoryRepository.append(built.value)
    if (appended.ok) {
      return { ok: true, memoryId: appended.value.record.memoryId }
    }
    if (appended.error.code === "memory.duplicate_id") {
      return { ok: true, duplicate: true }
    }
    return { ok: false, error: appended.error.message }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function resolveProjectId(config: BridgeConfig, ledgerEntry?: DispatchLedgerEntry): string {
  const rawProject = ledgerEntry?.project?.trim()
  if (!rawProject) {
    return "project-unassigned"
  }

  const resolvedProject = resolve(rawProject)
  const matched = config.projects.find((project) => resolve(project.path) === resolvedProject)
  if (matched) {
    return sanitizeOpaqueId(matched.id, "project")
  }

  if (OPAQUE_ID_PATTERN.test(rawProject)) {
    return rawProject
  }

  return `project-${sha256Hex(rawProject).slice(0, 12)}`
}

function sanitizeOpaqueId(raw: string, fallbackPrefix: string): string {
  const trimmed = raw.trim()
  if (OPAQUE_ID_PATTERN.test(trimmed)) return trimmed

  const cleaned = trimmed
    .replace(/[^A-Za-z0-9._:-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .replace(/[-._:]+$/, "")
    .slice(0, 128)
  if (cleaned.length > 0 && OPAQUE_ID_PATTERN.test(cleaned)) {
    return cleaned
  }

  return `${fallbackPrefix}-${sha256Hex(trimmed || fallbackPrefix).slice(0, 12)}`
}

function normalizeUtcTimestamp(value: string | undefined): string | undefined {
  if (!value) return undefined
  if (timestampSchema.safeParse(value).success) return value
  const parsedMs = Date.parse(value)
  if (!Number.isFinite(parsedMs)) return undefined
  const iso = new Date(parsedMs).toISOString()
  return timestampSchema.safeParse(iso).success ? iso : undefined
}

function extractReportError(
  report: ReportCallback,
  ledgerEntry?: DispatchLedgerEntry,
): string | undefined {
  if ("error" in report && typeof (report as { error?: unknown }).error === "string") {
    return (report as { error: string }).error
  }
  return ledgerEntry?.error
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}
