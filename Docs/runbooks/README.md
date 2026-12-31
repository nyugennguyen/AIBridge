# Operational Runbooks & User Guides

> **Moved:** The operational runbooks and user guide have been consolidated into canonical documentation organized around user needs:
>
> - **Getting Started:** [`Docs/getting-started.md`](../getting-started.md)
> - **Configuration Guide:** [`Docs/guides/configuration.md`](../guides/configuration.md)
> - **Integrations Guide:** [`Docs/guides/integrations.md`](../guides/integrations.md)
> - **Deployment & Service Operations:** [`Docs/operations/deployment.md`](../operations/deployment.md)
> - **Monitoring & Diagnostics:** [`Docs/operations/monitoring.md`](../operations/monitoring.md)
> - **Operational Troubleshooting:** [`Docs/operations/troubleshooting.md`](../operations/troubleshooting.md)
> - **Security Model:** [`Docs/security/security-model.md`](../security/security-model.md)
> - **CLI Reference:** [`Docs/reference/cli-reference.md`](../reference/cli-reference.md)
> - **Documentation Hub:** [`Docs/README.md`](../README.md)

## Runbooks & orchestrator guides

- [`claude-dev-staging.md`](claude-dev-staging.md) — operator runbook for an orchestrator on dev (Claude Code, Antigravity, Codex, or OpenCode) dispatching to a worker (staging) running `claude`, `codex`, or `opencode`: install, pairing, signed requests & status pushes, operator approval, kill switch, audit, rotation, per-runtime capability profiles, troubleshooting.
- [`Docs/guides/claude-code-orchestrator.md`](../guides/claude-code-orchestrator.md) — installing and using the Claude Code plugin (`aibr plugin install claude`).
- [`Docs/guides/antigravity-orchestrator.md`](../guides/antigravity-orchestrator.md) — installing and using the native Antigravity plugin (`aibr plugin install antigravity`).
- [`Docs/guides/codex-orchestrator.md`](../guides/codex-orchestrator.md) — configuring `aibr mcp serve` and the `aibridge-dispatch` skill in Codex CLI (`aibr plugin install codex`).
- [`Docs/guides/opencode-orchestrator.md`](../guides/opencode-orchestrator.md) — configuring `aibr mcp serve` and the `aibridge-dispatch` skill in OpenCode (`aibr plugin install opencode`).
- [`tailscale-policy.example.hujson`](tailscale-policy.example.hujson) — Tailscale policy example for the `tag:aibr-dev` / `tag:aibr-staging` setup.
