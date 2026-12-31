import { sanitizeApproveHint } from "../jobs/dispatch-ledger.js"
import { displayState, type DisplayState, type DisplayStateStatus } from "../jobs/display-state.js"
import { redactSecretsFromText } from "../runtime/sanitizer.js"

/** Maximum serialized UTF-8 byte length of a wake payload or formatted notice (Q2: ≤ 1 KB). */
export const WAKE_PAYLOAD_MAX_BYTES = 1024

export type WakeTriggerKind = "awaiting_approval" | "terminal" | "worker_lost"

export interface WakePayload {
  readonly job_id: string
  readonly peer: string
  readonly status: DisplayStateStatus
  readonly display_state: DisplayState
  readonly summary: string
  readonly untrusted_worker_output: true
}

export interface BuildWakePayloadInput {
  readonly jobId: string
  readonly peer: string
  readonly status: DisplayStateStatus
  readonly error?: string | null
  readonly summary?: string | null
  readonly approveHint?: string | null
}

const ELLIPSIS = "…"

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

function redactAndCollapse(value: string | null | undefined): string {
  if (typeof value !== "string" || value.length === 0) return ""
  return collapseWhitespace(redactSecretsFromText(value))
}

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8")
}

/**
 * Truncate `text` to the largest code-point-aligned prefix (plus `…` when
 * truncated and space permits) satisfying `fits(candidate)`.
 */
function fitByCodePoints(text: string, fits: (candidate: string) => boolean): string {
  if (fits(text)) return text
  const chars = Array.from(text)

  let low = 0
  let high = chars.length
  let best = ""

  // Binary search with ellipsis first.
  while (low <= high) {
    const mid = (low + high) >>> 1
    const candidate = mid === 0 ? ELLIPSIS : `${chars.slice(0, mid).join("")}${ELLIPSIS}`
    if (fits(candidate)) {
      best = candidate
      low = mid + 1
    } else {
      high = mid - 1
    }
  }

  if (best !== "") return best

  // Fall back to empty string or a bare prefix without ellipsis if even `…` cannot fit.
  if (fits("")) return ""
  low = 0
  high = chars.length
  while (low <= high) {
    const mid = (low + high) >>> 1
    const candidate = chars.slice(0, mid).join("")
    if (fits(candidate)) {
      best = candidate
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return best
}

/**
 * Compute the idempotent deduplication key for a wake notification.
 *
 * - `"terminal"` collapses `/jobs/events` `result`, post-terminal `handoff`, and `/report`.
 * - `"awaiting_approval"` scopes by event sequence number (default `0`).
 * - `"worker_lost"` deduplicates once per job.
 */
export function wakeDedupeKey(jobId: string, trigger: WakeTriggerKind, seq?: number): string {
  switch (trigger) {
    case "terminal":
      return `wake:${jobId}:terminal`
    case "awaiting_approval":
      return `wake:${jobId}:awaiting_approval:${seq ?? 0}`
    case "worker_lost":
      return `wake:${jobId}:worker_lost`
  }
}

/**
 * Build a redacted, single-line wake payload strictly bounded to ≤ 1024 UTF-8
 * bytes when JSON-serialized. Safe against splitting multi-byte Unicode code
 * points or surrogate pairs, even with oversized `summary`, `peer`, or `jobId`.
 */
export function buildWakePayload(input: BuildWakePayloadInput): WakePayload {
  const display_state = displayState({ status: input.status, error: input.error }).state
  const cleanSummary = redactAndCollapse(input.summary)
  const cleanError = redactAndCollapse(input.error)
  const cleanApproveHint = sanitizeApproveHint(input.approveHint) ?? ""

  const parts: string[] = []
  if (cleanSummary.length > 0) {
    parts.push(cleanSummary)
  } else if (cleanError.length > 0) {
    parts.push(cleanError)
  }
  if (cleanApproveHint.length > 0 && !parts.some((part) => part.includes(cleanApproveHint))) {
    parts.push(cleanApproveHint)
  }

  const rawSummary = parts.length > 0 ? parts.join(" — ") : `Job ${input.jobId} ${input.status}`
  let jobId = input.jobId
  let peer = input.peer

  const makePayload = (candidateJobId: string, candidatePeer: string, candidateSummary: string): WakePayload => ({
    job_id: candidateJobId,
    peer: candidatePeer,
    status: input.status,
    display_state,
    summary: candidateSummary,
    untrusted_worker_output: true,
  })

  const fitsJson = (candidate: WakePayload): boolean => utf8ByteLength(JSON.stringify(candidate)) <= WAKE_PAYLOAD_MAX_BYTES

  const fullPayload = makePayload(jobId, peer, rawSummary)
  if (fitsJson(fullPayload)) return fullPayload

  if (fitsJson(makePayload(jobId, peer, ""))) {
    const summary = fitByCodePoints(rawSummary, (candidate) => fitsJson(makePayload(jobId, peer, candidate)))
    return makePayload(jobId, peer, summary)
  }

  // Oversized `peer` and/or `job_id`: shrink `peer` first (preserving room for `job_id`),
  // then shrink `job_id` if still over the 1 KB ceiling.
  if (fitsJson(makePayload(jobId, "", ""))) {
    peer = fitByCodePoints(peer, (candidate) => fitsJson(makePayload(jobId, candidate, "")))
    return makePayload(jobId, peer, "")
  }

  // Reserve budget so neither field is silently wiped when both are huge.
  const emptyShellBytes = utf8ByteLength(JSON.stringify(makePayload("", "", "")))
  const remaining = Math.max(0, WAKE_PAYLOAD_MAX_BYTES - emptyShellBytes)
  const peerShare = Math.floor(remaining / 2)
  peer = fitByCodePoints(peer, (candidate) => utf8ByteLength(JSON.stringify(candidate)) - 2 <= peerShare)
  jobId = fitByCodePoints(jobId, (candidate) => fitsJson(makePayload(candidate, peer, "")))
  return makePayload(jobId, peer, "")
}

/**
 * Format a wake payload as concise plain text explicitly framed as untrusted
 * remote worker output, guaranteed to be ≤ 1024 UTF-8 bytes.
 */
export function formatWakeNoticeText(payload: WakePayload): string {
  const prefix = "[untrusted worker output]"
  const suffix = " Call bridge_result for full detail."
  const cleanSummary = collapseWhitespace(payload.summary)

  const render = (jobId: string, peer: string, summary: string): string => {
    const head = `${prefix} job=${jobId} peer=${peer} state=${payload.display_state} (${payload.status})`
    return summary.length > 0 ? `${head}: ${summary}${suffix}` : `${head}${suffix}`
  }

  const fits = (text: string): boolean => utf8ByteLength(text) <= WAKE_PAYLOAD_MAX_BYTES
  const full = render(payload.job_id, payload.peer, cleanSummary)
  if (fits(full)) return full

  if (fits(render(payload.job_id, payload.peer, ""))) {
    const summary = fitByCodePoints(cleanSummary, (candidate) => fits(render(payload.job_id, payload.peer, candidate)))
    return render(payload.job_id, payload.peer, summary)
  }

  if (fits(render(payload.job_id, "", ""))) {
    const peer = fitByCodePoints(payload.peer, (candidate) => fits(render(payload.job_id, candidate, "")))
    return render(payload.job_id, peer, "")
  }

  const peer = fitByCodePoints(payload.peer, (candidate) => {
    const base = render("", candidate, "")
    return utf8ByteLength(base) <= Math.floor(WAKE_PAYLOAD_MAX_BYTES / 2) + utf8ByteLength(`${prefix}${suffix}`)
  })
  const jobId = fitByCodePoints(payload.job_id, (candidate) => fits(render(candidate, peer, "")))
  const finalText = render(jobId, peer, "")
  if (fits(finalText)) return finalText
  return fitByCodePoints(finalText, fits)
}
