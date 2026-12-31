import {
  assertDestinationOriginAllowed,
  safeEgressFetch,
  type AgentOriginConfig,
} from "./origin.js"
import type { EgressOutboxStore } from "./egress-outbox.js"
import type { ReportCallback } from "./types.js"
import type { RequestSigner } from "../pairing/signer.js"

/**
 * The first delivery attempt did not succeed and the report sits in the durable
 * egress outbox for a later retry. Not a permanent failure.
 */
export class CallbackQueuedError extends Error {
  constructor(readonly lastError: string | null) {
    super(`Callback queued for retry${lastError !== null && lastError !== "" ? ` (last attempt: ${lastError})` : ""}`)
    this.name = "CallbackQueuedError"
  }
}

export interface CallbackReporterOptions {
  attempts: number
  baseDelayMs: number
  agents?: readonly AgentOriginConfig[]
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>
  sleep?: (ms: number) => Promise<void>
  outboxStore?: EgressOutboxStore
  /** Phase 3: adds node-signature headers to each transmission (fresh nonce per attempt). */
  signer?: RequestSigner
  /** Per-request timeout of each POST; default `EGRESS_REQUEST_TIMEOUT_MS` (15 s). */
  requestTimeoutMs?: number
}

export class CallbackReporter {
  private readonly fetcher: (url: string, init?: RequestInit) => Promise<Response>
  private readonly sleep: (ms: number) => Promise<void>
  constructor(private readonly options: CallbackReporterOptions) {
    this.fetcher = options.fetcher ?? fetch
    this.sleep =
      options.sleep ??
      ((ms) => {
        const { promise, resolve } = Promise.withResolvers<void>()
        setTimeout(resolve, ms)
        return promise
      })
  }
  async send(
    url: string,
    report: ReportCallback,
    bearerToken: string | null,
    options?: { readonly jobId?: string },
  ): Promise<void> {
    // 1. Destination origin MUST resolve against config.agents[].url BEFORE any
    // Authorization header is constructed (closes F-02, SF-17).
    let expectedOrigin: string
    if (this.options.agents && this.options.agents.length > 0) {
      const allowed = assertDestinationOriginAllowed(url, this.options.agents)
      expectedOrigin = allowed.origin
    } else {
      expectedOrigin = new URL(url).origin
    }

    // 2. If durable outboxStore is configured (M7-C9), enqueue and drain via outbox
    if (this.options.outboxStore) {
      const row = this.options.outboxStore.enqueue({
        jobId: options?.jobId ?? report.job_id,
        callbackUrl: url,
        report,
        agents: this.options.agents ?? [],
      })

      // Attempt immediate transmission by claiming this exact enqueued record
      const { token, row: claimedRow } = this.options.outboxStore.claimById(row.outbox_id, Date.now())
      if (claimedRow !== null) {
        await this.options.outboxStore.deliverClaimedRow(claimedRow, token, bearerToken, {
          fetcher: this.fetcher,
          ...(this.options.signer ? { signer: this.options.signer } : {}),
          ...this.timeoutOption(),
        })
      }
      const updated = this.options.outboxStore.get(row.outbox_id)
      if (updated?.status === "delivered") {
        return
      }
      if (updated?.status === "failed") {
        throw new Error(
          `Callback failed permanently with status ${updated.terminal_error ?? updated.last_error}`,
        )
      }
      // Queued for a later retry. Not delivered: saying so is what lets the job
      // record (and `aibr ping`) tell "the peer got it" from "we will try again".
      throw new CallbackQueuedError(updated?.last_error ?? null)
    }

    let lastStatus = 0
    for (let attempt = 1; attempt <= this.options.attempts; attempt += 1) {
      // Signed per attempt: a retry is a new request with a fresh nonce.
      const signature = this.options.signer ? await this.options.signer.headersFor("POST", url, report) : {}
      const hasSignature = Object.keys(signature).length > 0
      // safeEgressFetch forbids cross-origin redirects (redirect: manual)
      const response = await safeEgressFetch(
        this.fetcher,
        url,
        {
          method: "POST",
          ...(bearerToken === null && !hasSignature
            ? {}
            : {
                headers: {
                  ...(bearerToken === null ? {} : { Authorization: `Bearer ${bearerToken}` }),
                  "Content-Type": "application/json",
                  ...signature,
                },
              }),
          body: JSON.stringify(report),
        },
        expectedOrigin,
        this.timeoutOption(),
      )
      if (response.ok) return
      lastStatus = response.status
      if (attempt < this.options.attempts) {
        const delay = Math.min(this.options.baseDelayMs * 2 ** (attempt - 1), 300_000)
        await this.sleep(delay)
      }
    }
    throw new Error(`Callback failed after ${this.options.attempts} attempts with status ${lastStatus}`)
  }

  private timeoutOption(): { readonly timeoutMs?: number } {
    return this.options.requestTimeoutMs !== undefined ? { timeoutMs: this.options.requestTimeoutMs } : {}
  }

  /**
   * Drain pending and stale outbox deliveries (M7-C9).
   */
  async drainPending(
    bearerToken: string | null,
    options?: { readonly limit?: number; readonly nowMs?: number },
  ): Promise<{ delivered: number; failed: number; requeued: number }> {
    if (!this.options.outboxStore) {
      return { delivered: 0, failed: 0, requeued: 0 }
    }

    const nowMs = options?.nowMs ?? Date.now()
    this.options.outboxStore.recoverStale(nowMs)
    const { token, rows } = this.options.outboxStore.claim(nowMs, options?.limit ?? 10)

    let delivered = 0
    let failed = 0
    let requeued = 0

    for (const row of rows) {
      await this.options.outboxStore.deliverClaimedRow(row, token, bearerToken, {
        fetcher: this.fetcher,
        ...(this.options.signer ? { signer: this.options.signer } : {}),
        ...this.timeoutOption(),
        nowMs,
        ...(row.outbox_id.startsWith("job-event:") ? { treat404AsTerminal: true } : {}),
      })
      const after = this.options.outboxStore.get(row.outbox_id)
      if (after?.status === "delivered") {
        delivered++
      } else if (after?.status === "failed") {
        failed++
      } else {
        requeued++
      }
    }

    return { delivered, failed, requeued }
  }
}

export const DEFAULT_EGRESS_DRAIN_INTERVAL_MS = 5_000

/**
 * Starts a periodic single-flight drain loop for pending and stale rows in the
 * durable egress outbox. Triggers one immediate pass on startup, swallows
 * unexpected errors so the timer stays alive, and unrefs the interval so tests
 * exit cleanly.
 */
export function startEgressOutboxDrain(options: {
  readonly callbackReporter: CallbackReporter
  readonly bearerToken: string | null
  readonly intervalMs?: number
  readonly limit?: number
}): () => void {
  let stopped = false
  let draining = false
  const limit = options.limit ?? 25

  const runOnce = async (): Promise<void> => {
    if (stopped || draining) return
    draining = true
    try {
      await options.callbackReporter.drainPending(options.bearerToken, { limit })
    } catch {
      /* background drain retries on the next tick */
    } finally {
      draining = false
    }
  }

  void runOnce()
  const timer = setInterval(() => {
    void runOnce()
  }, options.intervalMs ?? DEFAULT_EGRESS_DRAIN_INTERVAL_MS)
  timer.unref()

  return () => {
    stopped = true
    clearInterval(timer)
  }
}
