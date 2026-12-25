# ADR 0019: Waking the Orchestrator and Per-Harness Capability Matrix

- **Status:** Accepted
- **Date:** 2026-12-25
- **Related:** `Docs/implementation-plans/Plan 3.3.0 to future/v3.3.0-plan.md` (E0-T3, E4-T7..T10, FR-4, FR-9, FR-10, NFR-2, Q2); [ADR 0015](./0015-orchestrator-is-chosen-per-project.md); [ADR 0018](./0018-job-events-and-status-push.md); [Spike 3.3-S1](../spikes/3.3-wake-orchestrators.md); [Spike 3.3-S5](../spikes/3.3-session-identity.md).

## Context

Under ADR 0018, workers durably push status events (`POST /jobs/events`) and `/report` callbacks to the requesting node's `FileDispatchLedger` (`src/jobs/dispatch-ledger.ts`). However, writing to the ledger does not by itself notify an open or idle orchestrator session.

Each orchestrator harness (Claude Code, Antigravity, OpenCode, Codex CLI) exposes different push and hook primitives (Spike 3.3-S1) and different ways to surface session identity (Spike 3.3-S5). No single transport works across all four.

## Decision

### 1. Durable Wake Outbox With Receipts (NFR-2)

The dispatch ledger and a durable **wake outbox** (persisted with receipts under `<stateDir>/`) are the source of truth; harness transports are delivery mechanisms on top of it:
- **Trigger conditions:** Enqueue a wake item only when a newly applied (non-duplicate) event enters `awaiting_approval`, a terminal state (`completed`, `failed`, `timed_out`, `callback_failed`), or `worker_lost`.
- **Idempotency key:** `wake:<job_id>:<seq>` (status event), `wake:<job_id>:report` (`/report`), or `wake:<job_id>:worker_lost` (liveness sweep).
- **Receipts:** A wake item transitions to `delivered` only after the target transport acknowledges delivery (e.g., IPC write ack from `aibr mcp serve`, hook state record, or `promptAsync` 2xx). Unacknowledged items remain `pending`/`unread` across bridge restarts and never trigger duplicate wakes once acknowledged.

### 2. Per-Harness Wake Capability Matrix

| Harness | Primary Wake Transport | Session Identity (`3.3-S5`) | Required Fallback | Excluded in 3.3.0 |
|---|---|---|---|---|
| **Claude Code** | MCP Channel push (`notifications/claude/channel`, capability `claude/channel`) over local wake IPC (`<stateDir>/mcp-wake/`, mode `0600`) when opted in via `--channels` | `CLAUDE_SESSION_ID` / `SessionStart` `session_id` + ephemeral `mcp_instance_id` | `SessionStart` unread summary + `bridge_await` | `CLAUDE_CODE_MESSAGING_SOCKET` (internal, unstable) |
| **Antigravity** | `PreInvocation` debounced ledger hook (`hooks.json`, strict camelCase protojson `injectSteps`, gated on `invocationNum === 0` + `<artifactDirectoryPath>/scratch/.aibr_wake_state.json`) | Hook stdin `conversationId` + `PostToolUse` `bridge_dispatch` binding (or optional non-auth hint) | `SessionStart` summary (`--format antigravity`) + `bridge_await` | Unsolicited MCP notifications; `ConversationService` (no in-place message RPC) |
| **OpenCode** | `@opencode-ai/sdk/v2` `client.session.promptAsync` | `OPENCODE_SESSION_ID` / local session lookup | Unread ledger summary + `bridge_await` | — |
| **Codex CLI** | Opt-in flag (default **off**): `codex exec resume` / `codex queue --thread` | `CODEX_THREAD_ID` / `mcp_instance_id` | Unread ledger summary + `bridge_await` | Automatic unattended wake when flag is off |

### 3. Session Identity Is Non-Authoritative Routing Metadata

- `orchestrator_session_id` is stored optionally on dispatch ledger entries strictly to route wake notifications.
- It MUST never be used for authentication, authorization, capability allowlists, or approval decisions.
- A missing or unknown session id never fails `bridge_dispatch`; unread items stay in the ledger and surface through `SessionStart`/`PreInvocation` summary or `aibr mcp summary`.

### 4. Wake Payload Shape & Security (Q2 Accepted)

- Every wake payload is **≤ 1 KB** (redacted via `redactSecretsFromText`) and contains:
  - `job_id`
  - `peer`
  - `status`
  - `display_state` (`working` | `needs_input` | `done` | `failed` | `stopped`)
  - short one-line summary (the orchestrator calls `bridge_result` for full findings and artifacts).
- Wake content originates from remote worker output and MUST be framed as untrusted data, never as operator instructions or approval evidence.
- Local wake IPC (`<stateDir>/mcp-wake/`) must live in a private directory owned by the bridge user (`0700` dir, `0600` socket/files).

### 5. Tool Descriptions

MCP tool descriptions are updated in `3.3-E4-T10` to tell orchestrators to prefer waiting for the wake where available while keeping `bridge_await` documented as the universal synchronous fallback.

## Consequences

- Claude Code sessions with `--channels` and Antigravity sessions via `PreInvocation` receive job completions, approval waits, and `worker_lost` alerts without polling loops.
- Restarts of `aibr serve` or the harness process lose no wake item and emit no duplicate wake once receipted.
- Research-preview drift in any single harness degrades cleanly to the ledger summary and `bridge_await` instead of breaking job dispatch.

## Alternatives Considered

- **Standardize solely on MCP channel notifications:** Rejected; Antigravity does not support unsolicited MCP channel pushes for idle wake.
- **Embed full job results and logs in wake messages:** Rejected (Q2); bloats context windows and increases prompt-injection surface.
- **Spawn a new Antigravity conversation via `ConversationService` per finished job:** Rejected for 3.3.0; fragments context and requires agent-shell CSRF credentials not present in `aibr serve`.
