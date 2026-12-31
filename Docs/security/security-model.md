# Security Model & Architecture

> **Status:** Current  
> **Applies to:** AIBridge 3.3.0  
> **Owner:** Maintainers  

AIBridge implements a layered, fail-closed security architecture designed for coordinating untrusted and semi-autonomous AI agents across private Tailscale networks. Every node runs a bridge (`aibr serve`) so peers exchange signed dispatches, status events, and terminal reports without relying on polling or unauthenticated callbacks.

---

## 1. Core Security Invariants

AIBridge enforces nine inviolable security invariants across all execution modes:

1. **Tailnet or Loopback Network Boundary:**
   - **Router mode (`aibr-router`):** Binds exclusively to provisioned Tailscale IPv4 addresses (`100.64.0.0/10`). Layer-1 bind preflight inspects OS network interfaces and terminates immediately with exit code `78` (`EX_CONFIG`) if wildcard (`0.0.0.0`, `::`) or public interfaces are targeted.
   - **Orchestrator-only engine nodes (`accept_jobs: false`):** Always run `aibr serve`, enforced at startup by `assertOrchestratorBindSafe()` (`src/security/bind-policy.ts`, error code `orchestrator_unsafe_bind`), which allows only loopback (`localhost`, `127.0.0.0/8`, `::1`) or Tailscale addresses (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) and refuses wildcard, LAN, or public binds. They answer `POST /trigger` with `409 node_not_accepting_jobs` while continuing to accept signed `POST /report` and `POST /jobs/events`.
2. **Loopback Execution Boundary:** When used, the local OpenCode runtime (`opencode serve`) is bound strictly to `127.0.0.1:4096`. It is never accessible from the physical LAN or Tailscale mesh.
3. **Two-Tier Polyglot Validation (Router Mode):** The native Rust ingress router (`aibr-router`) serves strictly as a structural gate and admission queue. The execution worker daemon (`aibr worker`) independently parses and enforces semantic authorization checks, project allowlists, and plan approvals. Router mode only supports legacy OpenCode without `capability_profiles`, `accept_jobs: false`, `codex`, `projects[].runtime`, or `security.request_signing` (`!= "off"`).
4. **Commit Before 202 (`SF-08`):** Router mode emits `HTTP 202 Accepted` **only** after committing admitted requests to SQLite WAL (`ingress_outbox.db`, `synchronous=FULL`). Requester-side `/report` and `/jobs/events` persist to `dispatch-ledger.json` before returning `202`.
5. **Humans Approve Jobs:** A job that needs approval waits for an operator on the worker (`aibr approve`, operator credential, same-host caller; [ADR 0013](../adr/0013-operator-approval-ledger.md)). No peer, agent, or trigger field (such as `metadata.plan_status`) can approve it.
6. **Constant-Time Bearer Verification:** Bearer token authentication compares tokens using constant-time comparison (`subtle.timingSafeEqual` in TypeScript, `subtle::ConstantTimeEq` in Rust) to eliminate timing side-channel attacks.
7. **Cryptographic Node Identity & Peer Binding:** Nodes pair via one-time codes (`aibr enroll`, [ADR 0012](../adr/0012-request-signing-and-pairing.md)) and authenticate peer traffic with ed25519 signatures and replay nonces. `POST /jobs/events` requires signatures unconditionally (`requireSigned: true`), and both `/jobs/events` and `/report` verify the signer matches the job's dispatched peer (`403 peer_mismatch`).
8. **Automated Secret Redaction:** Prompts, transcripts, stderr buffers, event logs, wake summaries, bearer credentials, and private paths are scrubbed via `redactSecretsFromText` with `knownSecrets` across runtime runners, event storage, and diagnostic bundles (`aibr bundle`).
9. **Project & Worktree Containment:** Target directories must match canonical entries in `config.projects` (resolved via `realpathSync`), and multi-runtime jobs execute inside per-job `repo@sha` git worktrees managed by `RepoWorkspaceManager`.

---

## 2. Trust Boundaries & Assumptions

### Every Node Is a Bridge (V0, [ADR 0015](../adr/0015-orchestrator-is-chosen-per-project.md))

```
┌─────────────────────────────────────────┐       Tailnet (WireGuard)       ┌──────────────────────────────────────────┐
│  Orchestrator Node (accept_jobs: false) │ ──── signed POST /trigger ────▶ │  Worker Node (accept_jobs: true)         │
│  aibr serve (Tailscale / loopback only) │                                 │  aibr serve (engine) OR aibr-router      │
│  - POST /trigger -> 409                 │ ◀── signed POST /jobs/events ── │  - auth + signature + allowed_sources    │
│    node_not_accepting_jobs              │ ◀── signed POST /report ─────── │  - fail-closed capability profile check  │
│  - Mandatory ed25519 on /jobs/events    │                                 │  - repo@sha git worktree isolation       │
│  - Peer-bound FileDispatchLedger        │                                 │  - claude / codex / opencode / script    │
│  - Durable wake_outbox.db + UDS IPC     │                                 └──────────────────────────────────────────┘
│  - worker_lost watchdog                 │
└───────────────────┬─────────────────────┘
                    │ Local only (0700 dir / 0600 .sock, .json)
                    ▼
┌─────────────────────────────────────────┐
│  Local Orchestrator Harness             │
│  - Claude MCP wake IPC (16 KB NDJSON)   │
│  - Antigravity zero-network hooks       │
│  - OpenCode loopback prompt_async       │
│  - Codex resume (opt-in, OFF default)   │
└─────────────────────────────────────────┘
```

In optional **router mode** (`bridge.ingress_mode: "router"`), the worker listener is split into:
- **Tier 1 (`aibr-router`, Rust):** Structural parsing, constant-time bearer auth, and WAL commit to `ingress_outbox.db` before returning `202`.
- **Tier 2 (`aibr worker`, TypeScript):** 30s claim lease, semantic authorization, project containment, plan approval verification, and loopback dispatch to OpenCode (`127.0.0.1:4096`).

### Two-Way Enrollment (`aibr enroll join`)

When an orchestrator joins a worker via `aibr enroll join <code>` (`src/pairing/service.ts`):
- **Pre-consumption `callback_url` validation:** On the worker's `POST /enroll`, `callback_url` is validated **before** the one-time code is consumed or the peer key is pinned. It must parse as `http:` or `https:`, target a Tailscale or loopback host (`isTailscaleOrLoopbackHost`), and must not match the worker's own `bridge.public_url` or `opencode.base_url` origins (`400 pairing.callback_url_invalid`).
- **Least-privilege reverse grant:** On the joining node, `applyJoinToProfile()` writes the worker into `security.allowed_sources` with `capabilities: []` so the worker can deliver `/report` and `/jobs/events`, never invoke `/trigger`.
- **One-way proof:** `POST /enroll` verifies ed25519 proof-of-possession against the presented public key before consuming the code; the joining node verifies the worker's `key_id` and response signature before pinning or saving `secrets/peers/<worker>.bearer_token` (`0600`).

### Reachability vs. Authentication
> **Reachability is not authentication. Reachability confers zero trust.**

A Tailscale network connection proves that packets can route to a given IP address. It does **not** prove identity, enrollment, project authorization, or approval.
- An unauthenticated `/health` probe only verifies that an HTTP listener answered.
- The `agent_id` returned by a peer on `/health` is a self-reported label, never proof of identity.
- Inbound `/trigger` and `/report` enforce bearer auth (unless `auth_mode: "none"`), configured `security.request_signing`, and membership in `security.allowed_sources`; `/jobs/events` always requires a valid ed25519 signature.

---

## 3. Event Push & Report Peer Binding (ADR 0018)

Worker status pushes (`POST /jobs/events`) and terminal reports (`POST /report`) follow [ADR 0018](../adr/0018-job-events-and-status-push.md):

- **Mandatory signing on `/jobs/events`:** `src/server/routes/job-events-ingest.ts` passes `{ requireSigned: true }` to `requestIdentity.check()` regardless of whether `security.request_signing` is `"off"`, `"optional"`, or `"required"`. Unsigned requests or bridges without an identity guard fail with `401 signature_required`. Verified signer identity must match `source_agent_id` (`403 identity.source_mismatch`), with replay protection (`InMemoryNonceGuard`) and pinned-key verification (`403` for unknown/revoked/mismatched keys).
- **Least-privilege source check:** Both routes require `source_agent_id` to exist in `security.allowed_sources`; `capabilities: []` suffices and confers zero `/trigger` permission.
- **Peer binding before side effects:** Both `POST /jobs/events` (`dispatchLedger.applyEvent`) and `POST /report` (`dispatchLedger.applyReportChecked`) verify `existing.peer === source_agent_id` **before** mutating state, writing memory handoffs, or enqueueing wakes. Any mismatch returns `403 peer_mismatch`.
- **Monotonic sequencing & unknown jobs:** `/jobs/events` drops duplicate or out-of-order events with `seq <= last_event_seq` (and rejects `seq === 0` once `last_event_seq > 0`), and returns `404 unknown_job` for dispatches absent from the ledger.
- **Immutable terminal state ("end once"):** Terminal statuses (`completed`, `failed`, `timed_out`, `callback_failed`, `worker_lost`) reject conflicting transitions unconditionally. Existing `last_report` records are immutable (preserving `read`). Post-terminal `handoff` events apply only when `kind === "handoff"`, `status === existing.last_status`, and `seq > existing.last_event_seq`. `onReportApplied` wake enqueueing fires only when `applied && !created`.

---

## 4. Multi-Runtime `JobRunner` & Capability Profiles (ADR 0020)

All worker runtimes (`claude`, `codex`, `opencode`) execute through the unified `JobRunner` inside per-job `repo@sha` git worktrees ([ADR 0020](../adr/0020-unified-job-runner-and-capability-profiles.md)).

### Fail-Closed Capability Authorization
- `authorizeCapabilityForRuntime()` (`src/config/schemas.ts`) requires an explicit per-runtime section for LLM capabilities:
  - `claude`: accepts `profile.claude` or legacy 3.2.x top-level `allow`/`deny`/`max_turns`.
  - `codex`: requires `profile.codex` (explicit `sandbox`).
  - `opencode`: requires non-empty `profile.opencode` with at least one of `agent`, `allow_tools`, `deny_tools`, or `permissions`.
- Deterministic `script`-only profiles (`profile.script` set) execute on any runtime without an LLM section.
- Missing profiles fail with `403 capability_profile_missing`; profiles lacking a policy for the effective runtime fail with `403 capability_runtime_unsupported`.
- On `POST /trigger`, `opencode` and `codex` non-script jobs require `repo` (`400 repo_required`) whenever `config.repositories` is non-empty.

### Per-Runtime Containment & Process Safety
- **Claude Code (`src/runtime/claude-driver.ts`):** `CLAUDE_SAFETY_FLOOR_DENY` is hardcoded and unconditionally unioned into `disallowedTools` (and stripped from `allowedTools`), blocking `.env*`, `~/.ssh/**`, `~/.aws/**`, `~/.gnupg/**`, `~/.netrc`, `~/.claude/.credentials.json`, `~/.config/aibridge/**`, `~/.local/share/aibridge/**`, `~/.local/state/aibridge/**`, `Edit(~/.claude/**)`, and `Bash(curl|wget|ssh|scp|sudo *)`. Defaults keep `setting_sources: ["user"]` and `strict_mcp_config: true`.
- **OpenCode (`src/runtime/opencode-driver.ts`):** Strips any caller-supplied `external_directory` rule and appends mandatory `EXTERNAL_DIRECTORY_DENY_RULE` (`permission: "external_directory", pattern: "*", action: "deny"`). `permission.asked`/`permission.v2.asked` events extract `patterns` and enforce glob matching with `deny > ask > allow` precedence and fail-closed rejection (`ask` allows only when `operatorApproved === true`, never `metadata.plan_status`). SSE event mapping fails closed when `sessionID` does not match the job session.
- **Codex CLI (`src/runtime/codex-adapter.ts`):**
  - Launches with `--ignore-user-config --ignore-rules` when a launch profile is applied, and never passes `--approve-for-me` on `read-only` sandboxes (since `codex-cli 0.180.0` forces `workspace-write`).
  - Spawns in a detached POSIX process group; `terminate()` signals `-pid` (`pid > 1`) with `SIGTERM` and escalates to `SIGKILL` after grace period, and `exit` sends `SIGKILL` to `-pid` when `terminateRequested` is set before untracking.
  - Verifies resolved launch directories against canonicalized (`realpathSync`) `allowedProjectRoots` (configured projects plus active worktrees).
  - Refuses `codex exec resume` while `!active.isExited`, guards stream/exit/error listeners by `active.process === child`, and buffers up to 16 KB raw stderr, redacting the full buffer before slicing the 4 KB tail.
- **CLI version probes (`src/runtime/discovery.ts`, `codex-adapter.ts`, `claude-adapter.ts`):** Execute with `sanitizeChildProcessEnv(env, [])` (empty secret allowlist).
- **Router-mode config rejections (`src/config/schemas.ts`):** `bridge.ingress_mode: "router"` fails validation when `accept_jobs: false`, `runtime.kind !== "opencode"` (including `codex`), `projects[].runtime` overrides exist, `capability_profiles` is non-empty, or `security.request_signing !== "off"`.

---

## 5. Orchestrator Wake IPC, Hooks & Watchdog (ADR 0019)

Orchestrator wake notifications follow [ADR 0019](../adr/0019-orchestrator-wake-and-harness-matrix.md) and treat all worker-supplied fields as untrusted input:

- **Local UDS IPC (`src/wake/ipc.ts`):** Each live `aibr mcp serve` listens under `<stateDir>/mcp-wake/` (`0o700` directory) with `<id>.sock` (`0o600`) and atomic `<id>.json` registration files (`0o600`). `lstat()` rejects symlinks across the directory, `.json` files, and `.sock` paths (including immediately before `createConnection`). Registrations must be direct children of `mcp-wake/`, stale PIDs/sockets are pruned, and NDJSON lines are capped at 16 KB (`MAX_IPC_LINE_BYTES = 16 * 1024`).
- **Untrusted worker output framing (`src/wake/payload.ts`):** Every IPC envelope sets `untrusted_worker_output: true`. Serialized JSON payloads and formatted text notices (`[untrusted worker output] ...`) are secret-redacted via `redactSecretsFromText`, collapsed to single-line text, and code-point-aligned capped at `1024` UTF-8 bytes (`WAKE_PAYLOAD_MAX_BYTES`). Worker-supplied `approve_hint` values are dropped unless they strictly match `^aibr approve [A-Za-z0-9._:-]+(?: --profile [a-z0-9-]+)?$` (max 512 chars).
- **Antigravity local hooks (`src/wake/antigravity-hook.ts`):** `aibr mcp pre-invocation` and `aibr mcp post-tool-use` perform zero network calls (local file I/O only).
  - `PreInvocation` reads via `FileDispatchLedger.listReadOnly()` (no mkdir, lockfile, legacy import, or quarantine), runs only when `invocationNum === 0`, labels items as untrusted remote worker output (summary ≤ 480 chars, item ≤ 1024 bytes), and debounces seen keys atomically (`0o600`) in `<artifactDirectoryPath>/scratch/.aibr_wake_state.json` (fallback `<ledgerDir>/ag-wake-state.json`).
  - `PostToolUse` binds non-authoritative `orchestrator_session_id` metadata only when currently unset via `FileDispatchLedger.bindSessionId()`, serialized by the cross-process lockfile.
- **Opt-in `wake.codex_resume_enabled` (`src/wake/dispatcher.ts`):** OFF by default — Codex wakes acknowledge as `transport: "ledger_only"` (`reason: "codex_resume_disabled"`). When explicitly enabled, `sessionId` must match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` (preventing leading-`-` CLI flag injection; invalid ids fail terminally), env is filtered to `CODEX_PROVIDER_ENV_KEYS`, and execution is killed via `SIGKILL` after `10_000ms`.
- **Durable wake outbox (`src/wake/outbox.ts`):** Persists wake rows in `wake_outbox.db` with idempotent `wake_id` keys (`wake:<job_id>:terminal`, `wake:<job_id>:awaiting_approval:<seq>`, `wake:<job_id>:worker_lost`) and `project_dir`. `flushDue()` runs `recoverStale(nowMs())` on every cycle so rapid restarts do not strand `sending` rows.
- **`worker_lost` watchdog (`src/jobs/worker-lost-watchdog.ts`):** Monitors only active non-terminal statuses (`accepted`, `session_created`, `running`; default silence threshold `300s`, sweep interval `30_000ms`). Timestamps from `last_event_at` (falling back to `dispatched_at` when missing, unparseable, or in the future) are clamped to `<= currentMs` so worker clock skew or forged future timestamps cannot suppress `worker_lost` transitions.

---

## 6. Durable State, Secret Isolation & Profile Permissions

AIBridge strictly separates configuration files from secret credentials and durable state:

- **`config.json` (`0600`)**: Topology, capability profiles, and allowlists; contains no tokens.
- **`bearer_token` (`0600`) & `secrets/peers/<worker>.bearer_token` (`0600`)**: Stored under an owner-only directory (`0700`) and loaded into memory at startup.
- **`dispatch-ledger.json` (`0600`)**: Written via atomic temp-file (`0o600`) + rename under a cross-process lockfile (`${filePath}.lock`, `wx`, `0o600`, 5s stale recovery, 6s timeout). Quarantined to `.unreadable` only on `SyntaxError`/`ZodError`, never transient I/O errors.
- **`events.sqlite`**: SQLite v3 job event store (`SqliteEventStore` / `SqliteJobEventLog`). All text is redacted via `redactSecretsFromText(text, knownSecrets)` before insertion; legacy `*.events.jsonl` files are imported once at startup.
- **`wake_outbox.db`**: Durable SQLite wake queue whose parent directory is created with `0o700`.
- **`knownSecrets` redaction**: `bearerToken`, `operatorToken`, and `OPENCODE_SERVER_PASSWORD` (plus `OPENAI_API_KEY`/`CODEX_API_KEY` inside `codex-adapter`, explicitly excluding path-valued `CODEX_HOME`) are threaded through `SqliteJobEventLog`, `JobManager`, `RepoWorkspaceManager` (which also strips URL userinfo and redacts `git` stderr), `JobRunner`, `ClaudeJobRunner`, `codex-adapter`, and `opencode-driver`.

---

## 7. Known Residual & Deferred Risks (v3.3.0)

The independent Wave 6 security reviews documented in [`Docs/implementation-reports/v3.3.0-wave6-review.md`](../implementation-reports/v3.3.0-wave6-review.md) track the following deferred medium/low hardening items for follow-up releases:

- **Unbound `POST /enroll` `agent_id` (R2 #14):** Replacing an existing peer pin is not yet gated by explicit issue-time `agent_id` binding or a re-enroll flag.
- **File mode tightening (R2 #15):** Explicit `0700`/`0600` enforcement on `<stateDir>`, SQLite databases (`events.sqlite`, `wake_outbox.db`, `egress_outbox.db`), and memory JSONL files, plus closing the `umask` window on Unix socket creation.
- **Handoff `knownSecrets` plumbing (R2 #13):** Passing `knownSecrets` into `writeReportHandoffToMemory` and `FileDispatchLedger`, redacting `artifacts[].type`/`path`, and constraining `reportCallbackSchema.sha` to hex.
- **Additional Wave 6 follow-ups:** Confirming the empty/omitted `repositories` ergonomics exception (Q1), OpenCode driver SSE/abort lifecycle races (R1 #14), re-authorizing stale config on approval/relaunch (R1 #15), IPv6 hex validation in `bind-policy.ts`, and disabling single-live-session fallback when both `target_session_id` and `cwd` mismatch in `wake/dispatcher.ts`.

---

## 8. Historical Security References

For the initial threat model and contract audit prepared during Milestone 0, refer to:
- [`Docs/security/milestone-0-threat-model.md`](milestone-0-threat-model.md)

