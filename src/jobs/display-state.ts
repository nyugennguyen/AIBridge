import type { JobStatus } from "./types.js"

export type DisplayState = "working" | "needs_input" | "done" | "failed" | "stopped"

export type DisplayStateStatus = JobStatus | "worker_lost"

export interface DisplayStateInput {
  readonly status: DisplayStateStatus
  readonly error?: string | null
}

export interface DisplayStateInfo {
  readonly state: DisplayState
  readonly kind?: "approval"
  readonly message?: string
  readonly osc7501: string
}

function isCancelledError(error: string | null | undefined): boolean {
  return typeof error === "string" && error.startsWith("cancelled by ")
}

const DISPLAY_STATE_STATUSES: ReadonlySet<DisplayStateStatus> = new Set<DisplayStateStatus>([
  "received",
  "accepted",
  "blocked",
  "awaiting_approval",
  "session_created",
  "running",
  "reporting",
  "completed",
  "failed",
  "timed_out",
  "callback_failed",
  "worker_lost",
])

/**
 * Map an internal job status (plus `worker_lost`) to the single user-facing
 * status vocabulary (`display_state`) and OSC 7501 signal (master plan §3.4).
 */
export function displayState(job: DisplayStateInput): DisplayStateInfo {
  switch (job.status) {
    case "received":
    case "accepted":
    case "session_created":
    case "running":
    case "reporting":
      return { state: "working", osc7501: "state=working" }
    case "blocked":
      return { state: "working", message: "waiting on dependency", osc7501: "state=working" }
    case "awaiting_approval":
      return { state: "needs_input", kind: "approval", osc7501: "state=blocked:kind=permission" }
    case "completed":
      return { state: "done", osc7501: "state=done" }
    case "failed":
      if (isCancelledError(job.error)) {
        return { state: "stopped", osc7501: "state=error" }
      }
      return { state: "failed", osc7501: "state=error" }
    case "timed_out":
    case "callback_failed":
      return { state: "failed", osc7501: "state=error" }
    case "worker_lost":
      return { state: "failed", message: "worker lost", osc7501: "state=error" }
  }
}

/**
 * Safely map an unknown status value (e.g. from wire/JSON input) to its
 * user-facing `DisplayState`, returning `undefined` for `"unknown"` or any
 * unrecognized value.
 */
export function displayStateForStatus(
  status: unknown,
  error?: string | null,
): DisplayState | undefined {
  if (typeof status !== "string" || !DISPLAY_STATE_STATUSES.has(status as DisplayStateStatus)) {
    return undefined
  }
  return displayState({ status: status as DisplayStateStatus, error }).state
}
