# AIBridge Master Plan: 3.2.3 → 4.0.0

- **Status:** Proposed
- **Baseline:** v3.2.2 (2026-11-27)
- **Owner:** maintainer
- **Companion docs:** `v3.2.3-plan.md`, `v3.3.0-plan.md`, `v3.4.0-plan.md`, `v3.5.0-plan.md`, `v3.6-to-4.0-outline.md`
- **Design review page:** "AIBridge × Agent view" artifact (architecture, job sequence, approval flow, roadmap)
- **Supersedes:** §7 of `v3.2.0-plan.md` as the roadmap of record. Ordering and the ADR 0016 wire/delete deadlines are kept. New items are marked **[new]**.

---

## 1. How to use these documents

1. Keep this file and the version plans in `Docs/implementation-plans/Plan 3.3.0 to future/`.
2. Work one **task** per session, or one **epic** per session when its tasks are small. Every task has an ID such as `3.2.3-T1` or `3.3-E1-T4`.
3. Start each session (Claude Code or Antigravity) with:

   ```text
   Read "Docs/implementation-plans/Plan 3.3.0 to future/master-plan.md" (sections 3, 4, 7, 8) and
   "Docs/implementation-plans/Plan 3.3.0 to future/v3.3.0-plan.md". Do task 3.3-E1-T4 only.
   Use the model and effort listed for it. Stop when its "Verify" column passes,
   then update the task's status in the plan and add a CHANGELOG [Unreleased] line.
   ```

4. Where a task lists **Model** and **Effort**, run it with `claude --model <model>` and `/effort <level>`, or delegate it to a subagent with that model. Review tasks always run in a **fresh** session, not the one that wrote the code.
5. Tasks marked **ADR-first** must not start until their ADR is `Accepted`.
6. Tasks marked **Spike** produce a short report in `Docs/spikes/` and a go/no-go. Tasks that depend on a spike wait for it.
7. Branching: feature branch → PR into `dev` → release PR `dev` → `main` (see `AGENTS.md` release procedure).

## 2. Product direction

The owner's requirements V0 to V5 come from `v3.2.0-plan.md` §2.1. G1 to G3 come from the agent-view and approval design review.

| ID | Requirement | Version |
|---|---|---|
| V0 | Every node runs `aibr serve`. Node `role` is dropped. A node can receive reports and be woken | 3.3.0 |
| V1 | The orchestrator is chosen per project (Claude, Antigravity, Codex or OpenCode). Workers run Claude, Codex or OpenCode | 3.2.3 (Antigravity plugin), 3.3.0 |
| V4 | No polling. aibr tracks jobs and pushes status and results to the requester, then wakes the orchestrator | 3.3.0 |
| V3 | Shared project memory that travels with the job | 3.4.0 |
| V2 | Cumulative budgets and limits, enforced on the worker | 3.4.0 |
| V5 | Notifications on Discord or Telegram; approval buttons in chat | 3.5.0 |
| G1 **[new]** | **Dispatch and approve on one screen.** No SSH to the worker to approve | 3.4.0 (core), 3.5.0 (surfaces) |
| G2 **[new]** | **Runtime parity.** OpenCode and Codex workers get worktree@sha, capability profiles, script steps and detailed events like Claude | 3.3.0 |
| G3 **[new]** | **One status vocabulary** (`display_state`) for the CLI, pushed messages, the approval queue and OSC 7501 | 3.3.0 |

Non-goals:

- No own TUI or chat UI. Existing agent harnesses (Claude Code, Antigravity, Codex, OpenCode, plus desktop, agent view and Remote Control) are the UI.
- No central relay that can approve for every node.
- No kernel, mesh leases or rule engine. These were removed in 3.2.0.

## 3. Target system architecture (end of 3.5.0)

### 3.1 Planes

| Plane | What it carries | Where it lives |
|---|---|---|
| **Control** | `/trigger`, `/jobs/*`, `/report`, status events, approvals. Signed ed25519 requests over Tailscale | `aibr serve` on every node |
| **Execution** | Runtime processes in a per-job git worktree at `repo@sha`, with capability profiles and script steps | Worker nodes (`src/runtime/*`) |
| **Human** | Orchestrator sessions (agent view), approval surfaces, notifications, ops CLI | Dev machine; chat apps; the worker CLI as fallback |

### 3.2 Component diagram

```mermaid
flowchart LR
  subgraph DEV["Dev node (accept_jobs: false)"]
    AV["Orchestrator harness<br/>(Claude Code / Antigravity / Codex / OpenCode)"] --> ORC["Orchestrator sessions<br/>(Claude / Antigravity / Codex / OpenCode)"]
    ORC -- "MCP stdio: bridge_*" --> MCP["aibr mcp"]
    MCP --> SRVD["aibr serve (dev)"]
    SRVD --- DL["Dispatch ledger<br/>(jobs I sent)"]
    SRVD --- AQ["Approval queue"]
    SRVD --- MEM["Project memory<br/>(V3)"]
    SRVD -- "channel / inbox push (wake)" --> ORC
    AQ -- "elicitation · passkey page · CLI" --> HUMAN(("You"))
    HUMAN -- "decision" --> OK["Operator key<br/>(keychain, user presence)"]
  end
  subgraph NET["Tailnet (ACL by tag)"]
  end
  subgraph WRK["Worker node (accept_jobs: true)"]
    SRVW["aibr serve (worker)<br/>verify signature · allowlist · profile<br/>approval gate · budget ledger"]
    SRVW --> RUN["Runner<br/>worktree@sha · pre/script/post"]
    RUN --> RT["claude -p | codex exec | opencode"]
    SRVW --- EV["Event store<br/>+ approvals.jsonl"]
    BOT["Chat bot (V5 L2)"] -- loopback approve --> SRVW
  end
  MCP -- "POST /trigger (signed)" --> SRVW
  SRVW -- "status events + /report (outbox)" --> SRVD
  OK -- "POST /jobs/:id/approve (operator-signed)" --> SRVW
  SRVW -- "Discord / Telegram (outbound only)" --> CHAT["Chat"]
```

### 3.3 Invariants (all versions must keep these)

1. **Reachability is not authority.** Every peer request is signed by an ed25519 node key and pinned at enrollment. A bearer token alone is never enough on `request_signing: required` nodes.
2. **The worker decides.** Whether a job needs approval, which tools it may use and what budget applies come only from the worker's own config. Caller-supplied hints (`metadata.plan_status`, etc.) are ignored.
3. **No agent can approve.** No MCP tool, route or argument lets an orchestrator approve or widen anything. Approval needs the operator token on the worker over loopback, or (from 3.4.0) an **operator-key** signature over the job digest, and only for capabilities with `approval.remote` enabled.
4. **Durable before acknowledged.** A 202, a report or a status event is committed to disk before it is acknowledged. Delivery goes through an outbox with dedupe keys.
5. **End once.** A job reaches a terminal state exactly once and is reported exactly once.
6. **Isolation.** Each job runs in its own worktree at an exact sha, in its own process group. Repo-provided agent config (`.claude/`, `.mcp.json`, hooks) is not loaded.
7. **Redaction.** Results, events, memory records and notifications pass through redaction. Notification payloads never carry prompts unless the operator opts in per channel (N2).
8. **Append-only evidence.** The ledger and event logs are never rewritten. Repair tools add entries; they do not edit.
9. **Reachability check stays green.** Code that is not reachable from `src/cli.ts`/`src/index.ts` is either wired by its ADR 0016 deadline or deleted.

### 3.4 Status vocabulary (G3)

| Job status (internal) | `display_state` | OSC 7501 |
|---|---|---|
| `received`, `accepted`, `session_created`, `running`, `reporting` | `working` | `state=working` |
| `blocked` (dependencies) | `working` (msg: waiting on dependency) | `state=working` |
| `awaiting_approval` | `needs_input` (kind `approval`) | `state=blocked:kind=permission` |
| `completed` | `done` | `state=done` |
| `failed`, `timed_out`, `callback_failed` | `failed` | `state=error` |
| `failed` with `cancelled by requester` | `stopped` | `state=error` |

## 4. Roadmap

| Version | Theme | Epics | Size (1 dev) | Exit criteria |
|---|---|---|---|---|
| **3.2.3** | Antigravity as a main orchestrator alongside Claude | Native Antigravity plugin (`plugins/antigravity/aibridge`), protojson `SessionStart` summary, multi-harness `aibr plugin` CLI | 2–3 days | `aibr plugin install antigravity` installs and `agy plugin validate --strict` passes. An Antigravity session dispatches jobs through `aibr mcp serve` |
| **3.3.0** | Every node is a bridge; results come back on their own | V0, V1 + runner generalization, G2 runtime parity, V4 events/push/wake, G3 `display_state` | 4–6 weeks | An orchestrator dispatches to Claude, Codex and OpenCode workers. Claude and Antigravity orchestrators are woken with the result without calling `bridge_await`. ADR 0016 rows for `memory` (handoff), `event-store` and `codex-adapter` are wired |
| **3.4.0** | Context travels with the job; spending has ceilings; approve without SSH | V3 memory, V2 budgets, G1 core (operator key, signed remote approve, `aibr approve --node`) | 4–5 weeks | A job carries a bounded context snapshot and returns memory proposals. The worker refuses over-budget triggers. An operator approves from the dev machine with a pinned operator key. `src/context` is wired |
| **3.5.0** | Notifications, and approval on the screen you are already using | V5 L1 + L2, approval queue, MCP elicitation approval, passkey page, `aibr` channel, OSC 7501 | 3–4 weeks | Awaiting-approval jobs surface in the orchestrator session (elicitation dialog where supported; hook/channel notice + passkey/CLI fallback across Claude and Antigravity) and in chat. High-risk capabilities require a passkey. `src/notifications` is wired |
| 3.6.0 | Many workers, many projects | Worker pools, fair queueing, `depends_on` for approval-gated jobs, pair-debug mode, Antigravity/Codex/OpenCode marketplace publishing | outline | — |
| 3.7.0 | Observability and audit | OpenTelemetry, read-only status page, `aibr audit`, signed releases/SBOM | outline | — |
| 4.0.0 | Protocol stability | contracts v2 freeze, drop `request_signing: off`/shared token/`role`, router-mode decision | outline | — |

### 4.1 Dependency graph

```mermaid
flowchart TD
  V0["3.3 V0 every node serves"] --> V4["3.3 V4 status events + wake"]
  V0 --> V3["3.4 V3 memory travels with job"]
  RG["3.3 runner generalization"] --> V1C["3.3 Codex worker"]
  RG --> G2["3.3 OpenCode parity"]
  ES["3.3 event store wired (ADR 0018)"] --> V4
  ES --> V2["3.4 V2 budget ledger"]
  V4 --> AQ["3.5 approval queue"]
  ADR17["3.4 ADR 0017 accepted"] --> OK["3.4 operator key + signed approve"]
  OK --> AQ
  CH["3.3 MCP channel push"] --> CHN["3.5 channel notifications"]
  MCPT["3.5 MCP bidirectional transport"] --> EL["3.5 elicitation approval"]
  AQ --> EL
  OK --> PK["3.5 passkey page"]
  NOTIF["3.5 V5 L1 notifications"] --> BOT["3.5 V5 L2 chat approval"]
  ADR17 --> BOT
```

### 4.2 ADR 0016 deadlines (unchanged)

| Path | Wire by | Delete by | Wired in this plan by |
|---|---|---|---|
| `src/memory` | 3.3.0 | 3.4.0 | 3.3-E4-T6 (handoff), 3.4-E1 |
| `src/orchestration/event-store` | 3.3.0 | 3.4.0 | 3.3-E4-T1..T3 |
| `src/runtime/codex-adapter.ts`, `discovery.ts` | 3.3.0 | 3.4.0 | 3.3-E2-T5..T7 |
| `src/context` | 3.4.0 | 3.5.0 | 3.4-E1-T3 |
| `src/notifications` | 3.5.0 | 3.6.0 | 3.5-E1 |

## 5. ADRs to write

| ADR | Title | Needed before | Owner model |
|---|---|---|---|
| 0018 | Job events on the event store, and status events to the requester | 3.3-E4 | Opus, high |
| 0019 | Waking the orchestrator (channels, Antigravity hooks/LS, inbox, resume) and per-harness capability matrix | 3.3-E4-T8 | Opus, high |
| 0020 | One runner for all runtimes; capability profiles per runtime | 3.3-E2 | Opus, high |
| 0017 | Remote approval: operator keys, signed approvals, `approval.remote`, chat approvals (amends ADR 0013) | 3.4-E3 | Opus, xhigh |
| 0021 | Memory travels with the job: snapshot and proposal contracts | 3.4-E1 | Opus, high |
| 0022 | Budget ledger on the worker | 3.4-E2 | Opus, medium |
| 0023 | Approval surfaces per harness: elicitation, passkey page, channel/hook notices (implements 0017) | 3.5-E3 | Opus, high |

ADR 0017 keeps its number from `v3.2.0-plan.md`. Its scope grows from "chat approval" to "remote approval". It must be **Accepted in 3.4.0**, before signed remote approve ships.

## 6. Risk register

| Risk | Impact | Mitigation | Owner task |
|---|---|---|---|
| Claude Code wake-up mechanisms (Channels, inbox socket) are research preview and may change | V4 wake breaks | Keep `bridge_await` as fallback. Run live tests weekly. Wake Antigravity and OpenCode clients independently | 3.3-S1, 3.3-E4-T8 |
| Hand-written MCP server lacks server-initiated requests | Elicitation impossible | Transport refactor (3.5-E3-T1) before elicitation | 3.5-E3 |
| Remote approval concentrates power on the dev machine | Compromised laptop approves jobs | `approval.remote` off by default and enabled per capability. Passkey for high-risk capabilities. `remote: false` on critical nodes | ADR 0017 |
| Codex CLI flags drifted since 0.155.1 | Codex worker fails | Spike S2 on the current CLI before wiring | 3.3-S2 |
| OpenCode lacks per-session tool permissions | No real capability profiles | Spike S3. Fall back to an OpenCode agent definition per capability | 3.3-S3 |
| Contracts v1 changes (job events, snapshot, approval) break older peers | Mixed-version tailnet | Additive fields only; version gates in `/health`; CHANGELOG upgrade notes | each version |
| Scope creep in 3.3.0 (largest release) | Slip | Keep Claude + Antigravity above the cut line; cut G3, Codex/OpenCode orchestrator setup, or OpenCode worker parity to 3.3.1 if over 6 weeks | release owner |

## 7. Model and effort policy

| Work type | Model | Effort | Why |
|---|---|---|---|
| ADRs, spikes with go/no-go, cross-cutting refactors (runner, transport), threat modelling | **opus** | high (xhigh for security ADRs) | Design judgment, many files |
| Security-sensitive code: signing, operator keys, approval routes, WebAuthn, redaction | **opus** | high | Mistakes are vulnerabilities |
| Independent review of a finished epic | **opus** (fresh session) | xhigh; **max** for approval/signing epics | Catch what the author missed |
| Feature implementation with tests (routes, CLI, adapters, stores) | **sonnet** | medium; high when concurrency or crash-recovery is involved | Bulk of the code |
| Test suites, fixtures, fake CLIs, live tests | **sonnet** | medium | Volume and precision |
| Config migration warnings, CLI help text, doctor checks, small schema fields | **haiku** | low–medium | Mechanical, well specified |
| CHANGELOG, README, runbooks, cli-reference regeneration, skill sync | **haiku** | low | Text from a known diff |

Size column in the version plans: **S** ≤ 0.5 day, **M** 1–2 days, **L** 3–5 days (one developer driving Claude Code).

## 8. Definition of done (every task)

- `bun run release:check` passes. It includes tests, typecheck, `contracts:check` and the pack dry-run.
- `bun run docs:check` passes, including the reachability check.
- New behaviour has unit tests. Routes and runners also have integration tests. Runtime-facing changes have a `tests/live` case gated by an env var.
- Security-relevant changes update `Docs/security/` and the threat model.
- `CHANGELOG.md` `[Unreleased]` has an entry. User-visible breaking changes are under **BREAKING** with a one-line migration.
- Before cutting a release, review and update `README.md` and the runbooks under `Docs/runbooks/` so they match the shipped version.
- The plan's task row is marked done with the PR number.

## 9. Glossary

- **Orchestrator:** the agent session that dispatches and evaluates work (Claude Code, Antigravity, Codex or OpenCode client).
- **Worker:** a node with `accept_jobs: true` that runs jobs.
- **Dispatch ledger:** the requester-side durable record of jobs this node sent (replaces `mcp-jobs.json`).
- **Operator key:** a human-held ed25519 key, distinct from the node key, used to sign approvals. Its public part is pinned on workers.
- **Job digest:** sha256 over the canonical job content (capability, project, repo, sha, prompt, scripts, profile id). The worker computes it when the job enters `awaiting_approval`.
- **display_state:** the user-facing status vocabulary in §3.4.
