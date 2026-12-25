# ADR 0018: Job Events on the Event Store, and Status Events to the Requester

- **Status:** Accepted
- **Date:** 2026-12-25
- **Related:** `Docs/implementation-plans/Plan 3.3.0 to future/v3.3.0-plan.md` (E0-T2, E4-T1..T4, NFR-1..NFR-3); [ADR 0002](./0002-versioned-contracts-and-adapter-boundaries.md); [ADR 0003](./0003-event-store-and-idempotency.md); [ADR 0012](./0012-request-signing-and-pairing.md); [ADR 0015](./0015-orchestrator-is-chosen-per-project.md); [ADR 0016](./0016-keep-selected-unwired-code-with-deadlines.md).

## Context

In 3.2.x, per-job events behind `GET /jobs/:id/events` are stored by `FileJobEventLog` (`src/jobs/events.ts`) as append-only `<jobsDir>/<sha256(id)>.events.jsonl` files. Requesters discover status changes and results either by polling (`bridge_await`) or waiting for the final `/report` callback.

Meanwhile, `SqliteEventStore` (`src/orchestration/event-store/`, 1,940 unreachable lines) is kept under ADR 0016 with a **3.3.0** wire deadline. However, its existing `append()` method is coupled to `orchestrationCommandSchema` and `OrchestrationEvent` from the orchestration kernel removed in 3.2.0. Forcing simple job lifecycle/tool/message events through kernel command receipts would reintroduce dead abstractions the product no longer uses.

3.3.0 also makes every node run `aibr serve` (ADR 0015), so workers can push status events directly to the requesting node's dispatch ledger (`src/jobs/dispatch-ledger.ts`) without polling.

## Decision

### 1. Additive SQLite Job Event Tables (Database Schema v3)

Keep v1/v2 tables and migrations in `src/orchestration/event-store/{schema,migrations}.ts` intact so existing migration, rollback, and integrity guarantees remain unchanged. Add **migration v3** (`CURRENT_DATABASE_VERSION = 3`, additive only) with two job-event tables on the same SQLite WAL database (`<stateDir>/events.sqlite`, `synchronous = FULL`, `foreign_keys = ON`):

```sql
CREATE TABLE IF NOT EXISTS job_event_streams (
  job_id         TEXT PRIMARY KEY,
  last_seq       INTEGER NOT NULL DEFAULT 0,
  total_bytes    INTEGER NOT NULL DEFAULT 0,
  closed         INTEGER NOT NULL DEFAULT 0,
  imported_jsonl INTEGER NOT NULL DEFAULT 0,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS job_events (
  job_id      TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  type        TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  data_json   TEXT NOT NULL,
  byte_size   INTEGER NOT NULL,
  PRIMARY KEY (job_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_job_events_occurred ON job_events(occurred_at);
```

- **Seam preserved:** Implement `SqliteJobEventLog` behind the existing `JobEventLog` interface (`src/jobs/events.ts`). `GET /jobs/:id/events` (JSON paging + SSE), MCP `bridge_events`, and `aibr job --events` keep identical behaviour.
- **Invariants preserved:** `seq` starts at 1 and increments contiguously per exact case-sensitive `job_id` across restarts; every string in `data` is redacted before persistence; logs are capped at 2,000 events / 1 MiB with a final `truncated` marker; in-process `subscribe()` fires in order after commit.
- **Wiring & ADR 0016:** `aibr serve` opens `SqliteEventStore` at `<stateDir>/events.sqlite` and constructs `SqliteJobEventLog` on top of it, making `src/orchestration/event-store/` reachable and satisfying the 3.3.0 wire deadline.

### 2. One-Time `*.events.jsonl` Import

On startup (and lazily per job before first read/append if needed), import existing `<jobsDir>/<sha256(id)>.events.jsonl` files into `job_events`:
- Use `INSERT ... ON CONFLICT(job_id, seq) DO NOTHING` so reruns are idempotent.
- Update `job_event_streams` (`last_seq`, `total_bytes`, `closed`, `imported_jsonl = 1`) in the same transaction.
- Rename imported files to `<name>.events.jsonl.imported` (never delete evidence).

### 3. Worker → Requester Status Events (`POST /jobs/events`)

When a job emits a requester-facing push event (`status_changed`, `approval_requested`, `result`, `handoff`):
1. The worker commits the event to `SqliteJobEventLog` first (durable before outbound enqueue).
2. In the egress outbox (`src/callback/egress-outbox.ts`, SQLite WAL), enqueue one row per push event:
   - `outbox_id` / dedupe key: `job-event:<job_id>:<seq>`
   - Destination: `<requester_origin>/jobs/events` (validated against `config.agents[].url` before any header or signature is constructed, preserving F-02).
3. Deliver with signed ed25519 requests (ADR 0012) and existing backoff/retry policy.
4. **Mixed-version compatibility (NFR-1):** Existing `/report` delivery is unchanged. If a 3.2.x requester answers `404` to `POST /jobs/events`, mark that push row terminal (`peer_unsupported`) without failing the job or blocking `/report`.

### 4. Requester Ingest (`POST /jobs/events`)

- **Authentication & authorization:** Require a valid ed25519 node signature (ADR 0012) whose verified signer equals `source_agent_id`. The sender must be in `security.allowed_sources` (report/event permission; `capabilities: []` suffices — **never** grants `/trigger` rights). Refuse unsigned requests with `401 signature_required`.
- **Durable idempotent apply:** Validate against `jobStatusEventSchema`, commit to `FileDispatchLedger.applyEvent()` before returning `202`.
  - If `seq <= entry.last_event_seq`, return `202 { accepted: true, duplicate: true }` without mutating or re-waking.
  - Terminal statuses (`completed`, `failed`, `timed_out`, `callback_failed`, `worker_lost`) are never regressed by a later non-terminal event.
  - Unknown `job_id` returns `404` (or `202 { accepted: false, ignored: "unknown_job" }` only if policy changes — default `404` so mismatched routing is visible in logs).
- **Wake trigger:** Only a newly applied (`duplicate: false`) event entering `awaiting_approval` or a terminal status enqueues a wake item (ADR 0019).

### 5. Exact Additive Contract Diff (`contracts/v1/`)

All changes are **additive** in `contracts/v1/` (ADR 0002). Existing schemas and the Rust router remain untouched.

New Zod exports in `src/config/schemas.ts`, added to Closure A of `scripts/generate-contracts.ts`:
- `jobPushEventKindSchema`: `z.enum(["status_changed", "approval_requested", "result", "handoff"])`
- `jobHandoffPayloadSchema`: bounded redacted handoff summary object (`summary`, `outcome`, `sha?`, `artifacts?`, `findings_count?`)
- `jobStatusEventSchema` → generates **`contracts/v1/job-status-event.schema.json`**:
  ```ts
  {
    job_id: jobIdSchema,
    seq: z.number().int().positive(),
    kind: jobPushEventKindSchema,
    source_agent_id: z.string().min(1),
    target_agent_id: z.string().min(1),
    status: z.enum([
      "received", "accepted", "awaiting_approval", "blocked",
      "session_created", "running", "reporting",
      "completed", "failed", "timed_out", "callback_failed",
    ]),
    occurred_at: z.string().min(1),
    error: z.string().optional(),
    summary: z.string().max(4096).optional(),
    approve_hint: z.string().min(1).max(512).optional(),
    handoff: jobHandoffPayloadSchema.optional(),
  }
  ```

## Consequences

- `src/orchestration/event-store/` is wired in 3.3.0 without dragging the removed orchestration kernel back to life.
- `FileJobEventLog` remains available for unit/contract testing and fallback comparison against `job-event-log-contract.ts`.
- Status pushes are strictly at-least-once from the worker's outbox and idempotent/deduplicated at the requester by `(job_id, seq)`.
- 3.2.x workers and 3.3.0 requesters (and vice versa) continue to interoperate over `/trigger` and `/report`.

## Alternatives Considered

- **Force job events through `orchestrationCommandSchema`:** Rejected; couples every job lifecycle/tool event to dead kernel receipts, epochs, and leases.
- **Keep `*.events.jsonl` and delete `src/orchestration/event-store/`:** Rejected; loses atomic transactions, indexed queries, and violates ADR 0003/0016 direction for V4 and 3.4.0 budgets.
- **Reuse `/report` for intermediate status changes:** Rejected; `/report` is terminal-only in 3.2.x and unlocks dependents.
