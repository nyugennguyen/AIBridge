# ADR 0020: One Runner for All Runtimes, and Per-Runtime Capability Profiles

- **Status:** Accepted
- **Date:** 2026-12-25
- **Related:** `Docs/implementation-plans/Plan 3.3.0 to future/v3.3.0-plan.md` (E0-T1, E2-T1..T10, G2, Q1); [ADR 0005](./0005-claude-code-runtime-adapter.md); [ADR 0006](./0006-codex-runtime-adapter.md); [ADR 0013](./0013-operator-approval-ledger.md); [ADR 0015](./0015-orchestrator-is-chosen-per-project.md); [ADR 0016](./0016-keep-selected-unwired-code-with-deadlines.md); [Spike 3.3-S2](../spikes/3.3-codex-cli.md); [Spike 3.3-S3](../spikes/3.3-opencode-parity.md).

## Context

In 3.2.x, only the Claude Code runtime (`src/runtime/claude-job-runner.ts`, 1,116 lines) gets full job isolation and lifecycle controls: git worktree checkout at `repo@sha`, `pre`/`script`/`post` deterministic steps, per-job process-group tracking (`RuntimeProcessTracker`), concurrency slots, timeouts, cancel, kill switch, restart reconciliation, redaction, and rich `JobEventLog` events.

OpenCode (`src/opencode/launch.ts`, `src/server/routes/opencode-dispatch.ts`) launches directly against `project_dir` with no worktree, no script steps, no tool/message events, and its own separate dispatch path. Codex (`src/runtime/codex-adapter.ts`) is unwired (ADR 0016 deadline 3.3.0) and carries flag/event mismatches against `codex-cli 0.180.0` (Spike 3.3-S2).

## Decision

### 1. Unified `JobRunner` (`src/runtime/job-runner.ts`)

Extract the runtime-independent orchestration core out of `src/runtime/claude-job-runner.ts` into `JobRunner`. `JobRunner` owns:
- **Workspace isolation:** git worktree at `repo@sha` via `RepoWorkspaceManager`. Non-git-worktree mode is **not** kept for OpenCode or Codex (Q1 accepted: refuse with a clear error).
- **Pipeline steps:** `pre`, optional deterministic `script` (replacing the LLM), and `post` via `ScriptRunner`.
- **Process lifecycle & safety:** `RuntimeProcessTracker` registration (process group leader), `limits.max_concurrent_jobs` concurrency slots, timeouts, requester/operator cancel, kill switch (`stopAll`), and restart reconciliation hooks.
- **Evidence & redaction:** secret redaction (`redactSecretsFromText`) and `JobEventLog` emission (`status`, `message`, `tool`, `result`).

### 2. `RuntimeDriver` Interface (`src/runtime/driver.ts`)

Each runtime implements a narrow `RuntimeDriver` contract:

```ts
export type WorkerRuntimeKind = "claude" | "codex" | "opencode"

export interface DriverRunHandle {
  readonly runtimeSessionId?: string
  readonly pid?: number
  readonly pgid?: number
  events(): AsyncIterable<JobEventInput>
  interrupt(): Promise<void>
  terminate(): Promise<void>
  result(): Promise<RuntimeJobResult>
}

export interface RuntimeDriver {
  readonly kind: WorkerRuntimeKind
  launch(input: DriverLaunchInput): Promise<DriverRunHandle>
}
```

- **ClaudeDriver:** wraps `ClaudeCodeRuntimeAdapter` (existing flags, `--setting-sources user`, `--strict-mcp-config`, safety floor deny list `CLAUDE_SAFETY_FLOOR_DENY`).
- **CodexDriver:** wraps `codex exec --json` with the Spike 3.3-S2 fixes for `codex-cli 0.180.0`:
  - match `thread.started` (`thread_id`) for `resume`, not `thread.created`;
  - extract final summary from the latest `item.completed` (`item.type === "agent_message"`, `item.text`);
  - map `command_execution` → `tool`, `agent_message` → `message`, and `turn.completed.usage` → `RuntimeJobUsage`;
  - handle `turn.failed` / `error` events;
  - use `codex exec resume --json <thread_id> <prompt>` for follow-ups (never stdin writes);
  - pass `--ignore-user-config --ignore-rules` for isolation, run detached in its own process group (`detached: true`), and sanitize env while explicitly allowlisting configured auth vars (`OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_HOME`).
- **OpenCodeDriver:** uses `@opencode-ai/sdk/v2` (Spike 3.3-S3):
  - create sessions with `query.directory = worktreePath` and `event.subscribe({ directory: worktreePath })`;
  - pass static `body.permission` ruleset (always denying `external_directory`), `body.tools` boolean map, and optional `body.agent` / `body.model` / `body.system`;
  - keep handling SSE `permission.asked` / `permission.v2.asked` using `operatorApproved` only (never `metadata.plan_status`, ADR 0013);
  - map `message.part.updated` (`ToolPart` → `tool`, `TextPart` → `message`), `session.error` → failure, `session.status`/`session.idle` → completion, and `Session.cost`/`tokens` → `RuntimeJobUsage`;
  - abort via `client.session.abort()` on cancel/timeout/stop.

### 3. Per-Runtime Capability Profile Schema

Extend `capabilityProfileSchema` additively in 3.3.0:

```ts
// Common fields (all runtimes)
{
  timeout_s?: number,
  max_budget_usd?: number,       // placeholder enforced in 3.4.0 (V2)
  requires_approval?: boolean,   // default false (ADR 0013)
  script?: string,
  pre?: string[],
  post?: string[],
  model?: string,
  append_system_prompt?: string,

  // Legacy 3.2.x Claude aliases (honoured for runtime "claude" ONLY)
  allow?: string[],
  deny?: string[],
  max_turns?: number,

  // Explicit per-runtime sections
  claude?: {
    allow?: string[],
    deny?: string[],
    max_turns?: number,
    permission_mode?: "dontAsk" | "acceptEdits" | "plan",
  },
  codex?: {
    sandbox: "read-only" | "workspace-write" | "danger-full-access",
    approvals_reviewer?: "user" | "auto-review" | "auto_review",
    approve_for_me?: boolean,
  },
  opencode?: {
    agent?: string,
    allow_tools?: string[],
    deny_tools?: string[],
    permissions?: Array<{ permission: string; pattern: string; action: "allow" | "ask" | "deny" }>,
  },
}
```

- **Fail-closed refusal:** When launching a job on effective runtime `R`:
  - Deterministic `script`-only capabilities (with `script` set) are allowed on any runtime without an LLM section.
  - Otherwise, if the profile has no section for `R` (where top-level `allow`/`deny`/`max_turns` count as an implicit `claude` section only when `R === "claude"`), `/trigger` MUST refuse with **`403 capability_runtime_unsupported`**. It never falls back to running unrestricted.
  - Legacy top-level `allow`/`deny`/`max_turns` are never translated or applied to `codex` or `opencode`.

### 4. Effective Runtime Selection

A node selects its effective runtime per job as:

```text
effectiveRuntime = project.runtime?.kind ?? config.runtime.kind
```

Router mode (`bridge.ingress_mode: "router"`) refuses `claude`, `codex`, and any `projects[].runtime` override until/unless the router drain path supports them.

## Consequences

- Claude, Codex, and OpenCode workers share one isolation, script, cancel, reconcile, and event pipeline (G2).
- Existing 3.2.x Claude profiles continue to load and behave identically.
- Adding a fourth runtime in the future requires one `RuntimeDriver` and one profile section rather than duplicating the runner.
- `src/runtime/codex-adapter.ts` and `src/runtime/discovery.ts` become reachable, closing their ADR 0016 3.3.0 deadlines.

## Alternatives Considered

- **Separate runners per runtime (`claude-job-runner`, `codex-job-runner`, `opencode-job-runner`):** Rejected; duplicates worktree, process cleanup, timeout, cancel, and redaction logic and guarantees parity drift.
- **Auto-translate Claude permission rules (`Bash(git *)`) to Codex/OpenCode:** Rejected; subtle syntax mismatches fail open and create security holes.
- **Keep non-worktree mode for OpenCode:** Rejected (Q1); every worker job must run against a pinned `repo@sha` worktree.
