# Antigravity as Orchestrator

> **Status:** Current  
> **Applies to:** AIBridge 3.2.3+  
> **Owner:** Maintainers  

The AIBridge Antigravity plugin lets an Antigravity session (CLI, IDE, or Antigravity 2.0) on your workstation hand work (integration tests, bug reproduction, log reading, fixes on a branch) to remote AIBridge worker nodes, then read the results and continue locally. The plugin bundles an MCP server config (`mcp_config.json`), the `aibridge-dispatch` skill, safety rules (`rules/AGENTS.md`), and a `SessionStart` summary hook.

## Install

Prerequisites: Antigravity CLI (`agy`) on `PATH`, `aibr` on `PATH`, and an AIBridge profile with at least one enrolled peer in `agents[]`.

```bash
aibr plugin install antigravity
aibr plugin status antigravity
```

`aibr plugin install antigravity` checks `agy --version`, verifies `agy plugin help`, and installs the native plugin bundled inside the npm package (`plugins/antigravity/aibridge`) into user scope (`~/.gemini/config/plugins/aibridge`). It is idempotent (if already installed, it refreshes the plugin) and never edits `~/.gemini*` files directly. `aibr plugin uninstall antigravity` removes it.

The automated installer also supports `install.sh --role orchestrator --with-antigravity-plugin` (and `--without-antigravity-plugin`), and prompts automatically on `orchestrator` and `both` nodes when `agy` is on `PATH`.

Exit codes: `2` means `agy` is not installed; `3` means Antigravity CLI is too old for `agy plugin` and manual copy instructions are printed instead.

For project-scoped discovery without installing globally, copy or symlink `plugins/antigravity/aibridge` into `.agents/plugins/aibridge` in your repository.

## Configure

Antigravity does not use Claude's `userConfig` prompt, so `mcp_config.json` runs `aibr mcp serve` directly. Profile resolution order is `--profile` (if passed), then `AIBR_PROFILE`, then the only profile on disk; with several profiles and none selected, set `AIBR_PROFILE` in your shell or Antigravity environment.

The MCP server reads `config.json` (own `agent_id`, `bridge.public_url`, `agents[]`) and the bearer token in `<data>/aibridge/<profile>/secrets/bearer_token` at call time (a per-peer token written by `aibr enroll join` in `secrets/peers/<id>.bearer_token` takes precedence). When the profile has a node key (created by pairing), every request is signed with it; see the [Pairing Guide](pairing.md). Tokens and key material are never placed in tool output or errors.

## Use

Tools exposed to the model: `bridge_peers`, `bridge_dispatch`, `bridge_status`, `bridge_result`, `bridge_await` (at most 120 s per call; the skill loops), `bridge_events` (a job's status changes, messages, tool use and result, a page at a time) and `bridge_cancel` (ends a job this node dispatched: `failed`, `cancelled by requester`). There is deliberately no approve, reject or stop-all tool: approval and the node-wide kill switch stay with the operator (ADR 0015).

`bridge_events` and `bridge_cancel` need signed requests: the worker only shows and cancels the jobs whose verified signer dispatched them, so this machine must be paired with the worker (`aibr enroll`) and the worker must have `security.request_signing` set to `optional` or `required`. A worker running an older aibr answers `not_supported`.

Typical flow, driven by the `aibridge-dispatch` skill:

1. `bridge_peers` to see reachable peers and their capabilities.
2. Push the branch; include branch and commit sha in the prompt.
3. `bridge_dispatch`, then `bridge_await` in a loop, then `bridge_result`.
4. Read the findings and fix locally.

A dispatch denied with `approval_required` must not be retried: ask the operator to approve it with the operator CLI on the worker.

Each session starts with a short summary (at most five lines: peer reachability and running jobs) injected via `aibr mcp summary --format antigravity` (strict camelCase `injectSteps` protojson), with a 5 second timeout; failures are silent.
