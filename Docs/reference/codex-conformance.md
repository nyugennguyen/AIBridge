# Codex CLI Conformance Reference

> **Status:** Current
> **Applies to:** AIBridge 3.3.0
> **Owner:** Maintainers

This document captures the verified `codex-cli 0.180.0` (`@openai/codex@0.180.0`) contract implemented by AIBridge's Codex runtime adapter ([`src/runtime/codex-adapter.ts`](../../src/runtime/codex-adapter.ts)) and driver ([`src/runtime/codex-driver.ts`](../../src/runtime/codex-driver.ts)), based on the credential-free probe in [Spike 3.3-S2](../spikes/3.3-codex-cli.md) and [ADR 0020](../adr/0020-unified-job-runner-and-capability-profiles.md).

## CLI Invocation Contract (`codex-cli 0.180.0`)

### Initial Turn (`codex exec`)

```text
codex exec --json -C <dir> -s <sandbox> [--skip-git-repo-check] [--ignore-user-config] [--ignore-rules] [-m <model>] [--approvals-reviewer <user|auto-review>] [--approve-for-me] <prompt>
```

| Flag | When emitted | Purpose |
|---|---|---|
| `--json` | Always | Streams newline-delimited JSON (JSONL) events to stdout. |
| `-C, --cd <dir>` | Always | Working root directory resolved for the job (or its pinned worktree). |
| `-s, --sandbox <mode>` | Always | One of `read-only`, `workspace-write`, or `danger-full-access`. |
| `--skip-git-repo-check` | When `<dir>/.git` does not exist | Allows running outside a Git repository. |
| `--ignore-user-config` | When `launchProfile` is active (`ignoreUserConfig !== false`; always `true` in `buildCodexLaunchProfile`) | Ignores `$CODEX_HOME/config.toml` while preserving `CODEX_HOME` for auth. |
| `--ignore-rules` | When `launchProfile` is active (`ignoreRules !== false`; always `true` in `buildCodexLaunchProfile`) | Ignores user and project execpolicy `.rules` files. |
| `-m, --model <model>` | When `dispatchEnvelope.model` is set | Overrides the model for the run. |
| `--approvals-reviewer <reviewer>` | When `profile.codex.approvals_reviewer` is set | Reviewer selection (`user` or `auto-review`; CLI also accepts `auto_review`). |
| `--approve-for-me` | Only when `approveForMe === true` **and** `sandbox !== "read-only"` | Automatic approval review using `workspace-write`. |

Worker runs spawn with `detached: true` on POSIX so `interrupt` (`SIGINT`) and `terminate` (`SIGTERM` -> `SIGKILL`) signal the full process group.

### Removed, Deprecated, and Restricted Flags

- **Removed in `codex-cli 0.180.0`:** `--full-auto` and `-a` / `--ask-for-approval` are no longer present in `codex exec --help`. Do not emit them.
- **Deprecated:** `-c` / `--config <key=value>` is deprecated; prefer dedicated CLI flags.
- **Operator-only / never default:** `--dangerously-bypass-approvals-and-sandbox` is never emitted by AIBridge.
- **Session persistence:** `--ephemeral` is omitted so `codex exec resume` can continue the thread.

## Fail-Closed Profiles & `read-only` + `--approve-for-me` Mutual Exclusion

Capability profiles are validated against `codexCapabilitySectionSchema` in [`src/config/schemas.ts`](../../src/config/schemas.ts):

- `buildCodexLaunchProfile()` fails closed if the requested capability profile has no explicit `codex` section (legacy top-level `allow`/`deny`/`max_turns` apply only to `claude`, never `codex`).
- In `codex-cli 0.180.0`, `--approve-for-me` forces the `workspace-write` sandbox. To prevent silent privilege escalation, AIBridge enforces mutual exclusion in **both** layers:
  - [`buildCodexLaunchProfile()`](../../src/runtime/codex-driver.ts) forces `approveForMe: false` whenever `section.sandbox === "read-only"`.
  - [`CodexRuntimeAdapter`](../../src/runtime/codex-adapter.ts) only appends `--approve-for-me` when `profile.approveForMe === true && profile.sandbox !== "read-only"`.

## NDJSON Event Mapping

Stdout is parsed line-by-line (ANSI-stripped via `LineStreamSplitter` and `safeParseJsonLine`). Secrets are redacted from emitted text and stderr tails via `redactSecretsFromText()`.

| Codex JSONL event | Adapter behavior (`CodexRuntimeAdapter`) | Driver `JobEventInput` (`jobEventFromCodexRuntime`) |
|---|---|---|
| `thread.started` (legacy aliases: `thread.created`, `session.created`) | Stores `thread_id` (or `session_id`) as `providerSessionId` and `reference.adapterMetadata.handle`; emits `working` lifecycle event (`"Codex thread initialized"`). | `message` |
| `item.started` with `item.type === "command_execution"` | Emits `working` lifecycle event `"Tool call: command_execution (<command>)"` (redacted, truncated to 200 chars). | `tool` |
| `item.completed` with `item.type === "command_execution"` | Emits `working` lifecycle event `"Tool result: command_execution (exit <code>)"`. | `tool` |
| `item.completed` with `item.type === "agent_message"` | Updates `lastAgentMessage` (redacted) and emits `working` lifecycle event `"Message: <text>"` (truncated to 500 chars). | `message` |
| `item.completed` with `item.type === "reasoning"` | Emits `working` lifecycle event `"Reasoning: <text>"` (redacted, truncated to 300 chars). | `message` |
| `turn.completed` (legacy alias: `result`) | Records `usage.{input_tokens,cached_input_tokens,output_tokens}` in `CodexRunUsage`; builds `AgentResult` using `event.summary` / `event.message` / `lastAgentMessage`; emits `result_available`. | `result` |
| `turn.failed` / `error` | Records redacted message in `errors`, sets `AgentResult` with `outcome: "failed"`, emits `result_available`. | `result` |
| Other event types (e.g. `turn.started`) | Emits `working` lifecycle event `"Codex event: <type>"`. | `message` |

`formatCodexUsageLine()` appends the usage line to the terminal driver summary when absent:

```text
[codex] session=<thread_id> input_tokens=<n> cached_input_tokens=<n> output_tokens=<n>
```

If the process exits `0` without a structured `turn.completed` / `result` event, outcome degrades to `unknown`.

## Follow-Up Prompt Contract (`codex exec resume --json`)

`codex exec` runs one prompt per process. Follow-ups sent through `CodexRuntimeAdapter.prompt()` never write to `stdin`; they spawn a new process:

```text
codex exec resume --json [--ignore-user-config --ignore-rules] [--skip-git-repo-check] <thread_id> <prompt>
```

- `<thread_id>` comes from `active.reference.adapterMetadata.handle`, populated by the initial `thread.started` event.
- **`-s` / `--sandbox` is deliberately omitted:** `codex exec resume` in `codex-cli 0.180.0` does not accept `-s/--sandbox`; resumed threads inherit the sandbox and settings saved when the thread was created.
- The resumed child replaces the tracked active process handle and inherits the same sanitized environment allowlist and process-group ownership.

## Environment Allowlist (`CODEX_PROVIDER_ENV_KEYS`)

Defined in [`src/runtime/sanitizer.ts`](../../src/runtime/sanitizer.ts) and passed to `sanitizeChildProcessEnv()` for both `exec` and `exec resume`:

```ts
export const CODEX_PROVIDER_ENV_KEYS: readonly string[] = ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_HOME"]
```

Non-sensitive variables (e.g. `PATH`, `HOME`) pass through normally. Sensitive AIBridge/host variables matching `SENSITIVE_KEY_PATTERN` (such as `AIBRIDGE_BEARER_TOKEN` and `AIBRIDGE_OPERATOR_TOKEN`) are stripped.

## Fake-CLI Conformance Suite

Credential-free tests verify protocol conformance offline:

- [`tests/unit/runtime/codex-adapter.test.ts`](../../tests/unit/runtime/codex-adapter.test.ts): Version probe, timeout degradation, `unknown` vs `succeeded` vs `failed` result normalization, `SIGINT`/`SIGTERM` signaling, `unsupported_capability` for `respond()`, direct argv generation, shared `describeAdapterConformance` suite, and an optional credential-free binary smoke check.
- [`tests/unit/runtime/codex-driver.test.ts`](../../tests/unit/runtime/codex-driver.test.ts): Fail-closed `buildCodexLaunchProfile()`, `read-only` + `approve_for_me` suppression, `JobRunner` replay of the fixture (tool/message events, usage summary, env sanitization), `turn.failed` secret redaction, and `codex exec resume --json` follow-up argv (with empty `stdin`).
- [`tests/contracts/runtime/fixtures/codex-exec-events.ndjson`](../../tests/contracts/runtime/fixtures/codex-exec-events.ndjson): Canonical `codex-cli 0.180.0` JSONL stream fixture covering `thread.started`, `turn.started`, `reasoning`, `command_execution`, `agent_message`, and `turn.completed.usage`.

Run the unit conformance suite with:

```bash
bunx vitest run tests/unit/runtime/codex-adapter.test.ts tests/unit/runtime/codex-driver.test.ts
```

## Live Verification (`AIBR_LIVE_CODEX=1`)

[`tests/live/codex-cli.live.test.ts`](../../tests/live/codex-cli.live.test.ts) spawns the real `codex` CLI against a fresh temporary Git repository and is skipped unless `AIBR_LIVE_CODEX=1` is set. It requires an authenticated Codex login or API key (`OPENAI_API_KEY`, `CODEX_API_KEY`, or `CODEX_HOME`).

| Environment variable | Required | Default | Purpose |
|---|---|---|---|
| `AIBR_LIVE_CODEX` | Yes (`1`) | unset (skipped) | Enables the live Codex test suite. |
| `AIBR_LIVE_CODEX_BIN` | No | `codex` | Path or command name for the Codex CLI binary. |
| `AIBR_LIVE_CODEX_MODEL` | No | CLI default | Model override passed via `-m`. |

```bash
AIBR_LIVE_CODEX=1 bunx vitest run tests/live/codex-cli.live.test.ts
```

Example with overrides:

```bash
AIBR_LIVE_CODEX=1 AIBR_LIVE_CODEX_BIN=codex AIBR_LIVE_CODEX_MODEL=o3-mini bunx vitest run tests/live/codex-cli.live.test.ts
```

What the live suite verifies:

1. `codex --version` prints the installed version and `codex exec --help` exposes `--json`, `--cd`, `--sandbox`, `--skip-git-repo-check`, `--ignore-user-config`, `--ignore-rules`, `--model`, `--approvals-reviewer`, and `--approve-for-me`.
2. `read-only` execution via `createCodexDriver()` emits events, completes with summary and `providerSessionId`, and never passes `--approve-for-me`.
3. `workspace-write` execution writes a file inside the temporary Git repository.
4. Follow-up delivery via `CodexRuntimeAdapter.prompt()` spawns `codex exec resume --json` (without `-s`/`--sandbox`) and recalls state from the first turn.
