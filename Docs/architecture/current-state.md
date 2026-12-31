# Current architecture guide

> **Status:** Current
> **Applies to:** AIBridge 3.3.0
> **Last verified:** 2026-12-31 (3.3.0 unified runner, multi-runtime & multi-orchestrator, signed status push, durable wake, and SQLite job event log)
> **Owner:** Maintainers

## 1. Purpose and status

This document defines the as-built architecture of AIBridge 3.3.0. Every statement in this guide describes running code in the repository; planned extensions or historical prototypes are explicitly labeled as such.

For historical design notes and earlier recovery surface proposals, see [`Docs/archive/failure-modes-and-recovery.md`](../archive/failure-modes-and-recovery.md) (marked with status *Archived*). For executable command syntax, see the generated [`Docs/reference/cli-reference.md`](../reference/cli-reference.md).

## 2. Component responsibilities and trust boundaries

AIBridge separates admission, orchestration, local execution, and networking across four decoupled components:

```text
               ┌────────────────────────────────────────────────────────┐
               │              Tailnet Private Network (WireGuard)       │
               └───────────┬────────────────────────────────┬───────────┘
                           │                                │
                           ▼                                ▼
       ┌──────────────────────────────────────┐   ┌───────────────────┐
       │ Ingress Router (aibr-router, Rust)   │   │ Bridge Server     │
       │   - Port: bridge.port (default 8787) │   │ (Fastify Engine)  │
       │   - Bound to Tailnet IP only         │   │                   │
       │   - Memory cap: MemoryMax=32M        │   └─────────┬─────────┘
       │   - Inflight cap: 64                 │             │
       │   - Body limit: 1 MiB                │             │
       └───────────────────┬──────────────────┘             │
                           │ Commit-before-202 WAL          │
                           ▼                                │
       ┌──────────────────────────────────────┐             │
       │ SQLite Ingress Outbox Store          │             │
       │ (AIBRIDGE_INGRESS_OUTBOX)            │             │
       └───────────────────┬──────────────────┘             │
                           │ Claim lease (30s)              │
                           ▼                                │
       ┌──────────────────────────────────────┐             │
       │ Ingress Worker (aibr worker)         │             │
       └───────────────────┬──────────────────┘             │
                           │                                │
                           ├────────────────────────────────┘
                           ▼
       ┌────────────────────────────────────────────────────────────────┐
       │ Execution Runtimes & Unified JobRunner                         │
       │   - Unified JobRunner + RuntimeDriver (claude, codex, opencode)│
       │   - Claude Code (`claude -p`), Codex (`codex exec --json`),    │
       │     OpenCode Serve Daemon (`127.0.0.1:4096`, OPENCODE_PORT)    │
       │   - Per-runtime capability profiles + repo@sha git worktrees   │
       │   - Jobs Store: ~/.local/state/aibridge/<profile>/jobs/        │
       │   - Event Store: ~/.local/state/aibridge/<profile>/events.sqlite │
       └────────────────────────────────────────────────────────────────┘
```

### Component responsibilities

1. **Polyglot Ingress Admission Router (`aibr-router`):**
   - Implemented in Rust under `router/` (MSRV 1.94, pinned toolchain 1.99.0).
   - Serves as the admission gate when `bridge.ingress_mode` is set to `"router"` (`src/config/schemas.ts`). Only supported on `accept_jobs: true` OpenCode workers without `projects[].runtime` overrides or `capability_profiles`.
   - Validates incoming HTTP requests against schema contracts (`contracts/v1/`), checks bearer authentication tokens (`router/src/auth.rs`), enforces body limits (`router/src/validate.rs:72`), and bounds concurrency (`router/src/routes.rs:279`).
   - Commits accepted admissions to a local SQLite write-ahead log (`ingress_outbox`) before returning HTTP 202 (`router/src/outbox.rs:5-13`).
   - Runs in a memory-bounded envelope (`MemoryMax=32M`, `router/src/validate.rs:70`).

2. **Bridge Engine (`src/server/app.ts`, `src/bridge.ts`, `aibr serve`):**
   - Implemented in TypeScript/Bun using Fastify and runs on **every node** (workers with `accept_jobs: true`, and orchestrator-only nodes with `accept_jobs: false`).
   - Serves incoming HTTP requests directly when `bridge.ingress_mode` is set to `"engine"`. When `accept_jobs: false`, `POST /trigger` responds `409 node_not_accepting_jobs` while `POST /jobs/events` and `POST /report` remain active to update the local dispatch ledger, project memory handoffs, and durable wake outbox.
   - Registers core routes: `/health` (including `accept_jobs` and `installed_runtimes`), `/trigger`, `/jobs` (and `/jobs/:id/events`, `/jobs/:id/cancel`), `/jobs/events` (signed worker status pushes), `/report`, `/enroll`, and operator routes (`POST /jobs/:id/approve`, `POST /jobs/:id/reject`, `GET /operator/pending-jobs`, `POST /operator/stop-all-jobs`).
   - Enforces a 1 MiB body limit (`src/server/app.ts:145`).

3. **Ingress Worker Daemon (`src/ingress/worker.ts`, `aibr worker`):**
   - Polls and drains admitted jobs from `AIBRIDGE_INGRESS_OUTBOX`.
   - Acquires durable leases (30,000 ms claim lease, `router/src/policy.rs:32`) to prevent duplicate processing.
   - Evaluates project containment and security allowlists before invoking execution adapters.
   - Dispatches jobs to OpenCode and reports outcomes back to caller callback endpoints.

4. **Unified JobRunner & Execution Runtimes (`src/runtime/`):**
   - `JobRunner` (`src/runtime/job-runner.ts`) manages concurrency limits, `repo@sha` git worktree isolation (`RepoWorkspaceManager`), `pre`/`script`/`post` steps, secret redaction, and `RuntimeDriver` lifecycle across all three worker runtimes:
     - **Claude Code (`ClaudeDriver`, `claude -p`):** enforces `profile.claude` allow/deny/mode/turns alongside `CLAUDE_SAFETY_FLOOR_DENY`.
     - **Codex (`CodexDriver`, `codex exec --json`):** enforces `profile.codex` sandbox (`read-only`, `workspace-write`, `danger-full-access`), `--ignore-user-config --ignore-rules`, and `CODEX_PROVIDER_ENV_KEYS`.
     - **OpenCode (`OpenCodeDriver`, `opencode serve`):** connects to `opencode serve` strictly bound to `127.0.0.1` on `OPENCODE_PORT` (default 4096, authenticated via `OPENCODE_SERVER_PASSWORD` or `${secretsDir}/opencode_password`), enforcing fail-closed `profile.opencode` glob rules with mandatory `external_directory: deny` and SSE `sessionID` isolation.
   - `aibr start` supervises `aibr serve` (and `opencode serve` for OpenCode workers) via launchd/systemd user services, or in tmux (`src/host/tmux.ts`) with `--foreground`.

### Trust boundaries

- **Tailnet / orchestrator bind boundary:** Ingress endpoints (`bridge.host`:`bridge.port`, default 8787) must bind only to a provisioned CGNAT tailnet IP (100.64.0.0/10), or loopback on orchestrator-only nodes (`accept_jobs: false`, enforced by `src/security/bind-policy.ts`). Layer-1 bind preflight (`router/src/bind.rs:5-8`) inspects local OS network interfaces and aborts with `EX_CONFIG` (exit code 78) if `bridge.host` is not present, refusing to bind wildcards (`0.0.0.0`, `::`) or exposed LAN interfaces.
- **Loopback execution boundary:** The OpenCode server listens exclusively on `127.0.0.1:4096` (`src/cli.ts:1390,1573`). It is never reachable from the network or tailnet directly.
- **Admission credential boundary:** All incoming HTTP requests require a valid bearer token matching `AIBRIDGE_BEARER_TOKEN` (`router/src/auth.rs`, `src/bridge.ts:127`). Unauthenticated requests are rejected immediately with HTTP 401.
- **Project file system containment:** Target projects must match canonical paths configured in `config.projects` (`src/config/schemas.ts:69-75`). The router resolves symlinks at startup via `realpath` (`router/src/config.rs:126,157-172`) and rejects path traversal outside configured roots.
- **Operator boundary:** Approving, rejecting and stopping jobs needs the operator credential and a same-host caller (`src/server/routes/operator.ts`, ADR 0013); no peer or agent can approve a job, including through trigger metadata. (The kernel safety floor and immutable core, `src/orchestration/policy/`, were never wired and were removed in 3.2.0.)

## 3. Deployment and topology

AIBridge supports two operational topologies:

```text
Two-Machine Topology (Every Node Runs `aibr serve`):
┌──────────────────────────────────┐              ┌──────────────────────────────────┐
│ Orchestrator Workstation         │              │ Worker Execution Node            │
│ (accept_jobs: false)             │              │ (accept_jobs: true)              │
│                                  │   Tailscale  │                                  │
│ Claude / Antigravity / Codex /   ├─────────────►│ aibr serve (or aibr-router)      │
│ OpenCode (`aibr mcp serve`)      │  POST /trigger  (port 8787)                     │
│                                  │              │   │                              │
│ aibr serve (port 8787)           │◄─────────────┤   ▼                              │
│   ├─ POST /jobs/events (signed)  │  (WireGuard) │ Unified JobRunner                │
│   ├─ POST /report                │              │   ├─ Claude (`claude -p`)        │
│   └─ WakeOutbox -> WakeDispatcher│              │   ├─ Codex (`codex exec`)        │
│      (channel / hooks / prompt)  │              │   └─ OpenCode (127.0.0.1:4096)   │
└──────────────────────────────────┘              └──────────────────────────────────┘

```

### Two-machine starter topology
- **Orchestrator Node (`accept_jobs: false`):** Runs an orchestrator harness (Claude Code, Antigravity, Codex CLI, or OpenCode) connected to `aibr mcp serve`, plus `aibr serve` bound to Tailscale or loopback. It dispatches signed `POST /trigger` requests, refuses incoming `/trigger` calls (`409 node_not_accepting_jobs`), receives signed `POST /jobs/events` status pushes and `POST /report` callbacks, updates `FileDispatchLedger` and project memory handoffs (`src/memory/handoff-writer.ts`), runs the `worker_lost` watchdog (`src/jobs/worker-lost-watchdog.ts`), and wakes the active orchestrator session via `WakeOutboxStore` / `WakeDispatcher` (Claude MCP channel `experimental: { "claude/channel": {} }`, Antigravity `PreInvocation`/`PostToolUse` hooks, OpenCode `promptAsync`, or opt-in Codex `exec resume`).
- **Execution Node (`accept_jobs: true`):** Runs `aibr serve` (or `aibr-router` + `aibr worker` for router-mode OpenCode workers) listening on `bridge.host:8787`, executing jobs on `claude`, `codex`, or `opencode` under per-runtime capability profiles and pushing signed status events and completion reports back to the orchestrator.

### Node identity and request signing (`src/mesh/`)
- **Node identity (`src/mesh/identity/`):** Each node generates an Ed25519 identity key (`node-key.ts`, `crypto.ts`). Peers are paired with one-time codes (`aibr enroll`, `src/pairing/`, built on `enrollment-code.ts`) and their keys pinned (`peer-key-pins.ts`). Cross-node requests are signed and verified with a replay guard (`request-signature.ts`, `replay-guard.ts`, ADR 0012).
- **Wire ids and replay window (`src/mesh/protocol/{identifiers,envelope,bounds}.ts`):** The id grammars and the replay window that request signing uses.
- **Delivery policy (`src/mesh/outbox/policy.ts`):** The backoff schedule and attempt threshold shared by the egress outbox (`src/callback/egress-outbox.ts`), the ingress drainer (`src/ingress/drainer.ts`) and the Rust router (`router/src/policy.rs`).
- The rest of the 3.1.1 mesh (controller leases, registry and heartbeats, inbox, outbox transport, SSE gateway, fault harness) was never wired into `aibr serve` and was removed in 3.2.0; the design is in the `archive/kernel-mesh-3.1.1` tag. Nodes talk to each other over `/trigger`, `/jobs/events`, `/report`, the egress outbox and signed requests.
- The orchestration kernel (coordinator, scheduler, projections, charter and roundtable runtime, `POST /orchestration/*`) was never fed by `aibr serve` and was removed in 3.2.0 (ADR 0016); it is also in the `archive/kernel-mesh-3.1.1` tag. What remains of `src/orchestration/` is the schemas and identifiers the runtime adapters, pairing and request signing use, the role snapshot digest used by the prompt binder (`src/runtime/binder.ts`), and `event-store/` (wired in 3.3.0 for job events via `SqliteJobEventLog` / `events.sqlite`).

## 4. Request and event flow

### Ingress admission sequence (`POST /trigger`)

```text
Caller                 aibr-router                SQLite Outbox            Worker
  │                         │                           │                    │
  │─── POST /trigger ──────►│                           │                    │
  │    (Bearer auth)        │── Verify auth & body      │                    │
  │                         │── Acquire inflight slot   │                    │
  │                         │   (cap: 64)               │                    │
  │                         │                           │                    │
  │                         │─── INSERT INTO outbox ───►│                    │
  │                         │    (PRAGMA sync=FULL)     │                    │
  │                         │◄── COMMIT Ok ─────────────│                    │
  │                         │                           │                    │
  │◄── 202 Accepted ────────│                           │                    │
  │    {job_id, status_url} │                           │                    │
  │                         │                           │◄── Claim lease ────│
  │                         │                           │    (30s lease)     │
  │                         │                           │─── Job record ────►│
  │                         │                           │                    │── Dispatch to OpenCode
```

1. **Client submission:** Caller issues `POST /trigger` with bearer authorization header and job payload.
2. **Preflight checks:** `aibr-router` enforces:
   - Bearer authentication matching `AIBRIDGE_BEARER_TOKEN` (`router/src/auth.rs`).
   - Request body limit of 1,048,576 bytes (`router/src/validate.rs:72`).
   - Concurrency guard: increments atomic counter. If inflight requests exceed 64, request is rejected with HTTP 429 Too Many Requests and `Retry-After: 1` (`router/src/routes.rs:279-291`).
   - Schema validation against `contracts/v1/triggerInputSchema.json`.
3. **Commit-before-202 WAL insertion:**
   - The router prepares an admission row and writes it to `ingress_outbox` (`router/src/outbox.rs:570-575`).
   - SQLite executes with `PRAGMA synchronous = FULL` in WAL mode.
   - If SQLite write or commit fails, router returns HTTP 503 Service Unavailable (`router/src/routes.rs:14`). Under no circumstances is HTTP 202 returned without a committed database row.
4. **Admission response:**
   - Once commit succeeds, the router returns HTTP 202 Accepted containing `job_id`, `target_agent_id`, `status_url`, and `schemaVersion`.
5. **Worker pickup and dispatch:**
   - `aibr worker` acquires a 30-second claim lease on the row (`router/src/policy.rs:32`).
   - Worker verifies project path containment, updates local job state in `${stateDir}/jobs/<job-id>.json`, and executes agent commands through `opencode serve`.

## 5. Persistence, consistency, retries, and recovery boundaries

AIBridge separates persistence into distinct durable stores with explicit invariants:

| Store | Implementation | Location | Invariant |
|---|---|---|---|
| Ingress outbox | SQLite (WAL mode, `synchronous=FULL`) | `AIBRIDGE_INGRESS_OUTBOX` | Commit-before-202: HTTP 202 requires committed WAL row (`router/src/outbox.rs:5`) |
| Job event store | SQLite `SqliteEventStore` (`SqliteJobEventLog`) | `${stateDir}/events.sqlite` | Append-only v3 `job_events` table, monotonic sequences, one-time `*.events.jsonl` import (ADRs 0003, 0018) |
| Jobs store | `JsonFileJobStore` | `${stateDir}/jobs/${job.id}.json` | Atomic write via temporary file (`.job-<pid>-<uuid>.tmp` rename, `src/jobs/store.ts:127-134`) |
| Dispatch ledger | `FileDispatchLedger` | `${stateDir}/dispatch-ledger.json` | Cross-process lockfile (`0600`), atomic rename, idempotent `seq`-ordered status & immutable terminal reports |
| Wake outbox | SQLite `WakeOutboxStore` | `${stateDir}/wake_outbox.db` | Durable orchestrator wake queue with receipts, deduplication, and `recoverStale()` on flush (ADR 0019) |
| Project memory handoffs | `FileMemoryRepository` (`handoff-writer.ts`) | `${stateDir}/memory/` | Redacted, fixed-shape handoff records persisted idempotently on `/report` |

### Profile directory resolution

Local state directories are resolved via `resolveProfilePaths` (`src/host/paths.ts:95-113`):
- Configuration: `${XDG_CONFIG_HOME:-~/.config}/aibridge/<profile>/`
- Data: `${XDG_DATA_HOME:-~/.local/share}/aibridge/<profile>/`
- Secrets: `${XDG_DATA_HOME:-~/.local/share}/aibridge/<profile>/secrets/`
- State: `${XDG_STATE_HOME:-~/.local/state}/aibridge/<profile>/`
- Jobs: `${stateDir}/jobs/<job-id>.json`

### Retries, backoff, and recovery

- **Outbox retry policy (`router/src/policy.rs:21-29`):**
  - Maximum delivery attempts: 8 (`MESH_OUTBOX_MAX_ATTEMPTS = 8`).
  - Exponential backoff schedule: `[1s, 2s, 4s, 8s, 16s, 32s, 64s, 128s, 300s]` (`DELIVERY_BACKOFF_MS`).
  - Backoff ceiling: 300,000 ms (5 minutes).
  - Jitter: Full jitter drawn uniformly in `0..=backoff_delay_ms(attempts)`.
- **Claim lease recovery:** Stale claims with leases older than 30,000 ms (`MESH_OUTBOX_CLAIM_LEASE_MS`) are automatically released by `recover_stale` for redelivery.
- **Job execution & `worker_lost` timeouts:** Configured via `timeouts.default_job_seconds` (`src/config/schemas.ts:335`; populated with `1800` seconds / 30 minutes by `aibr init` / `aibr setup` in `src/cli/setup-wizard.ts:1343`, not a Zod `.default()`) and `timeouts.worker_lost_seconds` (requester-side watchdog, default 300 seconds in `src/jobs/worker-lost-watchdog.ts`). Expired jobs are transitioned to terminal status and reported; silent active dispatches are marked `worker_lost` without automatic retries.
- **Callback retry attempts:** Configured via `timeouts.callback_retry_attempts` (`src/config/schemas.ts:336`; populated with `3` by `aibr init` / `aibr setup` in `src/cli/setup-wizard.ts:1344`, not a Zod `.default()`).

## 6. Authentication and authorization path

```text
Request ──► Bearer Check ──► Allowed Sources ──► Project Allowlist ──► Safety Floor
            (Token == Env)   (Agent in config)   (Canonical path)      (Immutable core)
```

1. **Authentication modes (`src/config/schemas.ts:24,311`):**
   - Configured via `security.auth_mode`: enum `["bearer-token", "none"]`, defaulting to `"bearer-token"`.
   - Bearer token is loaded from `AIBRIDGE_BEARER_TOKEN` (`router/src/config.rs:34`). The router verifies tokens in constant time to prevent timing side channels (`router/src/auth.rs`).
2. **Caller authorization (`src/config/schemas.ts:46-50,313`):**
   - Senders must match an entry in `security.allowed_sources`. Each allowed source specifies permitted capabilities and whether plan approval is required.
3. **Operator credentials (`src/bridge.ts:132`):**
   - Sourced from `AIBRIDGE_OPERATOR_TOKEN`.
   - Authorizes the operator routes (`aibr approve`, reject, `aibr stop --all-jobs`) and reading any job. If absent, operator-privileged actions fail closed.
4. **OpenCode daemon authentication (`src/cli.ts:1324-1334,1363-1366,1562-1577`):**
   - Sourced from `OPENCODE_SERVER_PASSWORD` environment variable.
   - Fallback: reads password directly from `${secretsDir}/opencode_password`.
5. **Secret scrubbing and redaction:**
   - Secret redaction pipelines (`src/security/`, `src/memory/redaction/`) scrub sensitive tokens, passwords, and private keys before logging, state serialization, or diagnostics bundle export.
6. **Per-runtime capability profiles & signed status events:**
   - Worker capability profiles require explicit `claude`, `codex`, or `opencode` sections (`authorizeCapabilityForRuntime()` fails closed with `403` when the active runtime section is missing or empty). `POST /jobs/events` requires Ed25519 request signatures (`RequestIdentityGuard` with `{ requireSigned: true }`) and enforces `403 peer_mismatch` against the recorded worker peer on both `POST /jobs/events` and `POST /report`.

## 7. Supported limits and platform assumptions

### Numerical and operational limits

| Parameter | Limit | Enforcing Anchor |
|---|---|---|
| HTTP request body ceiling | 1 MiB (1,048,576 bytes) | `src/server/app.ts:80`, `router/src/validate.rs:72` |
| Maximum inflight requests | 64 concurrent | `router/src/routes.rs:279` |
| Router process memory cap | 32 MiB (`MemoryMax=32M`) | `router/src/validate.rs:70` |
| Outbox delivery attempts | 8 attempts | `router/src/policy.rs:29` |
| Outbox backoff ceiling | 300,000 ms (5 minutes) | `router/src/policy.rs:26` |
| Outbox claim lease duration | 30,000 ms | `router/src/policy.rs:32` |
| Peer discovery probe timeout | 2000 ms per peer | `src/cli/setup-step-widgets.ts:999` |
| Default job duration timeout | 1800 seconds (30 minutes; populated by `aibr init` / `aibr setup`, not Zod `.default()`) | `src/config/schemas.ts:335`, `src/cli/setup-wizard.ts:1343` |
| Callback delivery retries | 3 attempts (populated by `aibr init` / `aibr setup`, not Zod `.default()`) | `src/config/schemas.ts:336`, `src/cli/setup-wizard.ts:1344` |

### Toolchain versions

- **Rust Minimum Supported Rust Version (MSRV):** Rust 1.94 (`router/Cargo.toml:18`).
- **Rust CI and release pinned toolchain:** Rust 1.99.0 (`rust-toolchain.toml:15`). In `.github/workflows/ci.yml` the `verify` job installs no toolchain of its own: its `cargo` steps resolve the pin through rustup. The `router` job (formerly `.github/workflows/milestone-7.yml`; it runs only when router-related paths change on a pull request, always on push to main) and `.github/workflows/publish.yml:57` pin `toolchain: 1.99.0` explicitly.
- **JavaScript / TypeScript runtime:** Bun 1.3.14 pinned (`.github/workflows/ci.yml:23`, `.github/workflows/publish.yml:30`).

### Platform build matrix

Five binary targets are compiled by `scripts/build-matrix.sh:31-37`:
1. `x86_64-unknown-linux-musl`
2. `aarch64-unknown-linux-musl`
3. `x86_64-unknown-linux-gnu`
4. `x86_64-apple-darwin`
5. `aarch64-apple-darwin`

### Platform assumptions

- **Operating system:** Linux (systemd with glibc or musl) or macOS (Darwin 64-bit arm64/x64).
- **Network infrastructure:** Tailscale daemon running locally (`/var/run/tailscaled.sock` or `tailscale` CLI in PATH).
- **Supervision:** Headless sessions require `tmux` in system PATH (`scripts/tmux-start.sh`).

## 8. External dependencies and known limitations

### External dependencies

1. **Tailscale:** Provides private WireGuard mesh networking. `aibr-router` requires an active Tailscale IP on the interface named by `bridge.host`.
2. **Worker Runtimes (`claude`, `codex`, `opencode`):** Worker execution requires `claude` (`>= 2.1.x`), `codex` (`>= 0.180.0`), and/or `opencode` (`opencode serve` on `127.0.0.1:4096`) installed on `PATH`, as probed by `src/runtime/discovery.ts`. Orchestrator nodes require an orchestrator CLI (`claude`, `agy`, `codex`, or `opencode`) connected via `aibr mcp serve`.
3. **SQLite 3:** Embedded statically in `aibr-router` (via `rusqlite`) and in the engine (via `bun:sqlite`).
4. **tmux:** Default terminal multiplexer for background session persistence.

### Known limitations and discrepancies

1. **`aibr-router` CLI arguments:** The router binary implements only `--preflight` and `--init-store` arguments (`router/src/main.rs:95-108`). It has no `--version` mode and rejects unrecognized arguments with exit code 78 (`EX_CONFIG`).
2. **Diagnostics bundle router version probe:** Because `aibr-router` lacks `--version`, `aibr bundle` diagnostics probe (`src/diagnostics/bundle.ts:47-58`) fails to obtain a version string and records `routerVersion: null`.
3. **Arm64 GNU Linux platform packaging:** The platform package `@nyugennguyen/aibridge-linux-arm64-gnu` is defined in `src/host/binaries.ts:24-27,96-99`, but `scripts/build-matrix.sh:31-37` does not compile `aarch64-unknown-linux-gnu` (it builds `aarch64-unknown-linux-musl`).
4. **Setup wizard port 4095 probe:** Setup step network probing (`src/cli/setup-step-widgets.ts:127`) defaults to checking port 4095 as an old router probe default; in production, no service binds 4095. Bridge binds 8787 and OpenCode binds 4096.
5. **Historical recovery runbooks:** The operational runbook at [`Docs/archive/failure-modes-and-recovery.md`](../archive/failure-modes-and-recovery.md) documents an intended recovery surface (`aibr db`, `aibr sessions`, `aibr lease`) that is not implemented in the current CLI. It is retained as a historical design record.

## 9. Source files and tests validating architectural claims

| Architectural Claim | Source File Reference | Validating Test Reference |
|---|---|---|
| Ingress bind preflight & address validation | `router/src/bind.rs:5-8`, `router/src/config.rs:146-148` | `router/tests/bind.rs`, `tests/unit/host/preflight.test.ts` |
| Ingress body ceiling (1 MiB) & inflight cap (64) | `router/src/validate.rs:72`, `router/src/routes.rs:279-291`, `src/server/app.ts:145` | `router/tests/bounds.rs`, `tests/unit/server/route-boundary.test.ts` |
| Commit-before-202 WAL persistence | `router/src/outbox.rs:5-13`, `router/src/routes.rs:10-21` | `router/tests/crash_matrix.rs` |
| Outbox delivery retries & backoff schedule | `router/src/policy.rs:21-29` | `router/tests/backoff.rs`, `tests/unit/mesh/outbox/backoff-parity.test.ts`, `tests/unit/mesh/outbox/policy.test.ts` |
| Bearer token authentication & security | `router/src/auth.rs`, `src/config/schemas.ts:24,311`, `src/bridge.ts:127-132` | `router/tests/auth.rs`, `tests/integration/auth-mode.test.ts`, `tests/unit/security/auth-provider.test.ts` |
| Secret redaction and scrubbing | `src/security/`, `src/memory/redaction/` | `tests/security/redaction-audit.test.ts`, `tests/security/canary-token-audit.test.ts` |
| Jobs file store atomic persistence | `src/jobs/store.ts:96-143`, `src/host/paths.ts:100-118` | `tests/unit/jobs/manager.test.ts` |
| Router CLI modes & argument validation | `router/src/main.rs:95-117` | `router/tests/cli_modes.rs` |
| Support bundle diagnostic router version probe | `src/diagnostics/bundle.ts:47-58` | `tests/unit/diagnostics/bundle.test.ts` |
| Platform packages & binary resolution | `src/host/binaries.ts:21-28`, `scripts/build-matrix.sh:31-37` | `tests/unit/host/binaries.test.ts` |
| Toolchain pinning & compilation matrix | `router/Cargo.toml:18`, `rust-toolchain.toml`, `.github/workflows/ci.yml` | `tests/unit/release/ci-workflow.test.ts` |
