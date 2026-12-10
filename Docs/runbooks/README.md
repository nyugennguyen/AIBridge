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

## Runbooks kept here

- [`claude-dev-staging.md`](claude-dev-staging.md) — operator runbook for a Claude Code (or Antigravity) orchestrator (dev) dispatching to a Claude Code worker (staging): install, pairing, signed requests, operator approval, kill switch, audit, rotation, capability profiles, troubleshooting.
- [`Docs/guides/antigravity-orchestrator.md`](../guides/antigravity-orchestrator.md) — installing and using the native Antigravity plugin (`aibr plugin install antigravity`).
- [`tailscale-policy.example.hujson`](tailscale-policy.example.hujson) — Tailscale policy example for the `tag:aibr-dev` / `tag:aibr-staging` setup.
