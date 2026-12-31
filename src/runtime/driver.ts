/**
 * Runtime driver contract shared by `JobRunner` and every worker runtime
 * (`claude`, `codex`, `opencode`) — ADR 0020.
 */
import type { BridgeConfig, CapabilityProfile, ReportFinding } from "../config/types.js"
import type { JobEventInput } from "../jobs/events.js"
import type { JobRecord, RuntimeJobUsage } from "../jobs/types.js"
import type { RuntimeProcessTracker } from "./process-registry.js"

export type WorkerRuntimeKind = "claude" | "codex" | "opencode"

export type DriverStepState = "completed" | "failed" | "unknown" | "timed_out"

export interface DriverStepOutcome {
  readonly state: DriverStepState
  readonly summary: string
  readonly findings: ReportFinding[]
  readonly usage?: RuntimeJobUsage
  /** Overrides the job's `error` (defaults to `summary`). */
  readonly error?: string
}

export interface DriverLaunchInput {
  readonly config: BridgeConfig
  readonly job: JobRecord
  readonly profile: CapabilityProfile
  readonly cwd: string
  readonly inWorktree: boolean
  readonly timeoutSeconds: number
  readonly deadlineMs: number
  readonly processTracker?: RuntimeProcessTracker
  readonly knownSecrets?: readonly string[]
  readonly clock: () => number
  readonly sleep: (ms: number) => Promise<void>
  readonly getStopReason: () => string | undefined
}

export interface DriverRunHandle {
  readonly runtimeSessionId?: string
  readonly pid?: number
  readonly pgid?: number
  /** Opaque runtime-specific launch metadata (e.g. `ClaudeStepLaunch`). */
  readonly metadata?: unknown
  events(): AsyncIterable<JobEventInput>
  interrupt(): Promise<void>
  terminate(): Promise<void>
  result(): Promise<DriverStepOutcome>
}

export interface RuntimeDriver {
  readonly kind: WorkerRuntimeKind
  /** Secret env values redacted from script output tails alongside `knownSecrets`. */
  readonly providerSecrets?: readonly string[]
  /** Fallback error message when a launch fails after `launchStartedAt`. */
  readonly launchFailureFallbackMessage?: string
  registerWorktree?(pathId: string, worktreePath: string): void
  unregisterWorktree?(pathId: string): void
  launch(input: DriverLaunchInput): Promise<DriverRunHandle>
}

/**
 * Unbounded FIFO async queue used by runtime drivers to forward structured
 * `JobEventInput` items to `JobRunner`.
 *
 * Items pushed before iteration starts or before `close()` are preserved and
 * drained in FIFO order. Pushes after `close()` are ignored.
 */
export class AsyncEventQueue<T> implements AsyncIterable<T> {
  readonly #items: T[] = []
  readonly #waiters: Array<(result: IteratorResult<T>) => void> = []
  #closed = false

  push(item: T): void {
    if (this.#closed) return
    const waiter = this.#waiters.shift()
    if (waiter !== undefined) {
      waiter({ value: item, done: false })
      return
    }
    this.#items.push(item)
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    while (this.#waiters.length > 0) {
      const waiter = this.#waiters.shift()!
      waiter({ value: undefined as T, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.#items.length > 0) {
          return Promise.resolve({ value: this.#items.shift()!, done: false })
        }
        if (this.#closed) {
          return Promise.resolve({ value: undefined as T, done: true })
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.#waiters.push(resolve)
        })
      },
    }
  }
}
