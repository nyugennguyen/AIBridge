# OpenCode as Orchestrator

> **Status:** Current  
> **Applies to:** AIBridge 3.3.0  
> **Owner:** Maintainers  

The AIBridge OpenCode integration lets an OpenCode session on your workstation hand work (integration tests, bug reproduction, log reading, fixes on a branch) to remote AIBridge worker nodes, then read the results and continue locally. It registers `aibr mcp serve` in OpenCode's MCP configuration and installs the `aibridge-dispatch` skill.

## Install

Prerequisites: OpenCode CLI (`opencode`) on `PATH`, `aibr` on `PATH`, and an AIBridge profile with at least one enrolled peer in `agents[]`.

```bash
aibr plugin install opencode [--scope user|project]
aibr plugin status opencode [--scope user|project]
aibr plugin uninstall opencode [--scope user|project]
```

`aibr plugin install opencode` checks `opencode --version`, registers `aibr mcp serve` with OpenCode, and copies `plugins/aibridge/skills/aibridge-dispatch/SKILL.md` into the selected scope (`user` by default):

- `--scope user`: runs `opencode mcp add --global aibridge -- <aibr> mcp serve` and installs `~/.config/opencode/skills/aibridge-dispatch/SKILL.md`
- `--scope project`: runs `opencode mcp add aibridge -- <aibr> mcp serve` and installs `<cwd>/.opencode/skills/aibridge-dispatch/SKILL.md`

`aibr plugin status opencode [--scope user|project]` checks `opencode mcp list` for `aibridge` and verifies whether `SKILL.md` exists in that scope.

`aibr plugin uninstall opencode [--scope user|project]` removes only the `mcp.aibridge` key from `~/.config/opencode/opencode.json` (`user`) or `<cwd>/opencode.json` (`project`) — leaving all other OpenCode settings intact — and deletes the scoped `aibridge-dispatch` skill directory.

Rejected flags and exit codes:

- Exit `2`: `opencode` is not found on `PATH`.
- Exit `64` (usage error): `--scope local` (only `user` and `project` are supported), `--marketplace github` (only `bundled` is supported), and `--deny-secrets` (supported only for `claude`).

## Configure

OpenCode runs `<aibr> mcp serve` directly without a `userConfig` prompt. Profile resolution order is `--profile` (if passed), then `AIBR_PROFILE`, then the only profile on disk; when multiple profiles exist, set `AIBR_PROFILE` in your shell or environment so the MCP server can select the profile.

In `config.json`, declare OpenCode as a project's orchestrator using `projects[].orchestrator`:

```json
{
  "projects": [
    {
      "id": "my-project",
      "path": "/path/to/repo",
      "capabilities": ["investigate"],
      "orchestrator": { "kind": "opencode" }
    }
  ]
}
```

The MCP server reads `config.json` (own `agent_id`, `bridge.public_url`, `agents[]`) and the bearer token in `<data>/aibridge/<profile>/secrets/bearer_token` at call time (a per-peer token written by `aibr enroll join` in `secrets/peers/<id>.bearer_token` takes precedence). When the profile has a node key (created by pairing), every request is signed with it; see the [Pairing Guide](pairing.md). Tokens and key material are never placed in tool output or errors.

## Use

Tools exposed to the model: `bridge_peers`, `bridge_dispatch`, `bridge_status`, `bridge_result`, `bridge_await` (at most 120 s per call; the skill loops), `bridge_events` (a job's status changes, messages, tool use and result, a page at a time), and `bridge_cancel` (ends a job this node dispatched: `failed`, `cancelled by requester`). There is deliberately no approve, reject, or stop-all tool: approval and the node-wide kill switch stay with the operator ([ADR 0015](../adr/0015-orchestrator-is-chosen-per-project.md)).

`bridge_events` and `bridge_cancel` require signed requests: the worker only shows and cancels jobs whose verified signer dispatched them, so this machine must be paired with the worker (`aibr enroll`) and the worker must have `security.request_signing` set to `optional` or `required`. A worker running an older `aibr` answers `not_supported`.

Typical flow, driven by the `aibridge-dispatch` skill:

1. `bridge_peers` to see reachable peers and their capabilities.
2. Push the branch; include branch and commit sha in the prompt.
3. `bridge_dispatch`, then `bridge_await` in a loop, then `bridge_result`.
4. Read the findings and fix locally.

A dispatch denied with `approval_required` must not be retried: ask the operator to approve it with the operator CLI on the worker.

When session routing (`OPENCODE_SESSION_ID` or local session lookup) is available, wake notifications use OpenCode's `session.promptAsync` API ([ADR 0019](../adr/0019-orchestrator-wake-and-harness-matrix.md)). `aibr mcp summary` (at most five lines of peer reachability and unread/running jobs, 5 s timeout, silent on failure) and `bridge_await` serve as the universal fallback.
