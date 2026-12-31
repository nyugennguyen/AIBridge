/**
 * Worker-side durable status-event publisher (`POST /jobs/events`) — ADR 0018.
 *
 * Every status event is already committed to the worker's `JobEventLog`
 * (`SqliteJobEventLog`) before `push()` runs. `push()` enqueues a signed
 * `jobStatusEventSchema` payload into `EgressOutboxStore` under dedupe key
 * `job-event:<job_id>:<seq>`, validates the destination origin against
 * `config.agents[].url` (F-02), attempts immediate delivery, and marks HTTP 404
 * from 3.2.x peers terminal (`peer_unsupported`) without failing the job.
 */
import { jobStatusEventSchema } from "../config/schemas.js"
import type { JobPushEventKind, JobStatusEvent } from "../config/types.js"
import type { JobEvent } from "../jobs/events.js"
import type { JobRecord, JobStatus } from "../jobs/types.js"
import type { RequestSigner } from "../pairing/signer.js"
import type { EgressOutboxRow, EgressOutboxStore } from "./egress-outbox.js"
import { UnlistedOriginError, type AgentOriginConfig } from "./origin.js"

const TERMINAL_STATUSES: ReadonlySet<JobStatus> = new Set([
  "completed",
  "failed",
  "timed_out",
  "callback_failed",
])

export function jobEventsDestinationUrl(callbackUrl: string): string {
  return new URL("/jobs/events", callbackUrl).toString()
}

export function statusEventOutboxId(jobId: string, seq: number): string {
  return `job-event:${jobId}:${seq}`
}

function shellWord(value: string): string {
  return /^[A-Za-z0-9._:@%+=,/-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`
}

function buildApproveHint(jobId: string, profileName: string | undefined): string {
  const hint = `aibr approve ${shellWord(jobId)}${profileName !== undefined ? ` --profile ${shellWord(profileName)}` : ""}`
  return hint.slice(0, 512)
}

function pushKindForStatus(status: JobStatus): JobPushEventKind {
  if (status === "awaiting_approval") return "approval_requested"
  if (TERMINAL_STATUSES.has(status)) return "result"
  return "status_changed"
}

export function buildJobStatusEvent(params: {
  readonly job: JobRecord
  readonly event: JobEvent
  readonly agentId: string
  readonly profileName?: string
}): JobStatusEvent {
  const { job, event, agentId, profileName } = params
  const status = job.status
  const kind = pushKindForStatus(status)
  const rawSummary = job.runtimeResult?.summary
  const error = job.error !== undefined ? job.error.slice(0, 2000) : undefined
  const summary = rawSummary !== undefined ? rawSummary.slice(0, 4096) : undefined
  return jobStatusEventSchema.parse({
    job_id: job.id,
    seq: event.seq,
    kind,
    source_agent_id: agentId,
    target_agent_id: job.trigger.source_agent_id,
    status,
    occurred_at: event.at,
    ...(error !== undefined ? { error } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(status === "awaiting_approval" ? { approve_hint: buildApproveHint(job.id, profileName) } : {}),
  })
}

export interface StatusEventPusherOptions {
  readonly agentId: string
  readonly agents: readonly AgentOriginConfig[]
  readonly outboxStore: EgressOutboxStore
  readonly bearerToken: string | null
  readonly signer?: RequestSigner
  readonly fetcher?: (url: string, init?: RequestInit) => Promise<Response>
  readonly profileName?: string
  readonly requestTimeoutMs?: number
  readonly nowMs?: () => number
}

export class StatusEventPusher {
  private readonly nowMs: () => number
  private readonly deliveryChains = new Map<string, Promise<void>>()

  constructor(private readonly options: StatusEventPusherOptions) {
    this.nowMs = options.nowMs ?? Date.now
  }

  /**
   * Synchronously validates destination origin and persists the status event
   * row in the durable egress outbox under `job-event:<job_id>:<seq>`.
   */
  enqueue(job: JobRecord, event: JobEvent): EgressOutboxRow | undefined {
    const nowMs = this.nowMs()
    const payload = buildJobStatusEvent({
      job,
      event,
      agentId: this.options.agentId,
      ...(this.options.profileName !== undefined ? { profileName: this.options.profileName } : {}),
    })
    const destinationUrl = jobEventsDestinationUrl(job.trigger.callback_url)
    const outboxId = statusEventOutboxId(job.id, event.seq)

    try {
      return this.options.outboxStore.enqueuePayload({
        outboxId,
        jobId: job.id,
        destinationUrl,
        payload,
        agents: this.options.agents,
        nowMs,
      })
    } catch (error) {
      if (error instanceof UnlistedOriginError) return undefined
      throw error
    }
  }

  /**
   * Serializes HTTP delivery per `job_id` so concurrent transitions for the
   * same job never deliver out-of-order `seq` numbers over the wire.
   */
  deliverInOrder(row: EgressOutboxRow): Promise<EgressOutboxRow | undefined> {
    const jobId = row.job_id
    const previous = this.deliveryChains.get(jobId) ?? Promise.resolve()
    const delivery = previous.then(async (): Promise<EgressOutboxRow | undefined> => {
      const nowMs = this.nowMs()
      const claimed = this.options.outboxStore.claimById(row.outbox_id, nowMs)
      if (claimed.row !== null) {
        await this.options.outboxStore.deliverClaimedRow(
          claimed.row,
          claimed.token,
          this.options.bearerToken,
          {
            ...(this.options.fetcher !== undefined ? { fetcher: this.options.fetcher } : {}),
            ...(this.options.signer !== undefined ? { signer: this.options.signer } : {}),
            ...(this.options.requestTimeoutMs !== undefined ? { timeoutMs: this.options.requestTimeoutMs } : {}),
            nowMs,
            treat404AsTerminal: true,
          },
        )
      }
      return this.options.outboxStore.get(row.outbox_id) ?? row
    })
    const tail = delivery.then(
      () => undefined,
      () => undefined,
    )
    this.deliveryChains.set(jobId, tail)
    void tail.then(() => {
      if (this.deliveryChains.get(jobId) === tail) {
        this.deliveryChains.delete(jobId)
      }
    })
    return delivery
  }

  /**
   * Persists the event synchronously first, then schedules serialized HTTP
   * delivery in the background without blocking the caller on network I/O.
   */
  enqueueAndDeliver(
    job: JobRecord,
    event: JobEvent,
  ): { readonly row: EgressOutboxRow | undefined; readonly delivered: Promise<EgressOutboxRow | undefined> } {
    const row = this.enqueue(job, event)
    if (row === undefined) {
      return { row: undefined, delivered: Promise.resolve(undefined) }
    }
    return { row, delivered: this.deliverInOrder(row) }
  }

  async push(job: JobRecord, event: JobEvent): Promise<EgressOutboxRow | undefined> {
    const { row, delivered } = this.enqueueAndDeliver(job, event)
    return row !== undefined ? delivered : undefined
  }
}
