import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import type { BridgeConfig, ReportCallback } from "../../../src/config/types.js"
import type { DispatchLedgerEntry } from "../../../src/jobs/dispatch-ledger.js"
import {
  createProjectMemoryRepository,
  writeReportHandoffToMemory,
} from "../../../src/memory/handoff-writer.js"
import type { MemoryRepository } from "../../../src/memory/ports.js"
import { MAX_SUMMARY_CHARACTERS } from "../../../src/memory/summarization.js"
import { projectIdSchema } from "../../../src/orchestration/identifiers.js"

const NOW = "2026-12-27T11:30:00.000Z"

const tempDirs: string[] = []

async function makeStateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "aibridge-handoff-writer-"))
  tempDirs.push(dir)
  return dir
}

function makeConfig(projects: BridgeConfig["projects"] = [{ id: "app-main", path: "/srv/apps/aibridge", capabilities: ["testing"] }]): BridgeConfig {
  return {
    agent_id: "worker-vps",
    role: "worker",
    bridge: { host: "127.0.0.1", port: 8787, public_url: "http://worker-vps.tailnet:8787", ingress_mode: "engine" },
    runtime: { kind: "claude" },
    security: {
      auth_mode: "bearer-token",
      allowed_sources: [{ source_agent_id: "dev-main", capabilities: ["testing"], requires_plan_approval: [] }],
    },
    permissions: { default_response: "reject", allow_tools: ["read"], require_plan_approval_for_tools: [] },
    projects,
    agents: [{ id: "dev-main", url: "http://dev-main.tailnet:8787", capabilities: ["development"] }],
    timeouts: { default_job_seconds: 60, callback_retry_attempts: 1 },
    planning: { plan_annotator_enabled: false, require_approval_for: [] },
  }
}

function makeReport(overrides: Partial<ReportCallback> = {}): ReportCallback {
  return {
    job_id: "job-1234",
    source_agent_id: "worker-vps",
    target_agent_id: "dev-main",
    status: "completed",
    summary: "Ran targeted tests and confirmed health endpoint responds 200.",
    findings: [],
    artifacts: [],
    started_at: "2026-12-27T11:25:00.000Z",
    completed_at: "2026-12-27T11:29:00.000Z",
    ...overrides,
  }
}

function makeLedgerEntry(overrides: Partial<DispatchLedgerEntry> = {}): DispatchLedgerEntry {
  return {
    job_id: "job-1234",
    peer: "worker-vps",
    project: "/srv/apps/aibridge",
    orchestrator_session_id: "sess-abc-1",
    last_status: "running",
    last_event_seq: 2,
    read: false,
    dispatched_at: "2026-12-27T11:24:00.000Z",
    updated_at: "2026-12-27T11:28:00.000Z",
    ...overrides,
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("writeReportHandoffToMemory", () => {
  it("persists a fixed-shape handoff record under <stateDir>/memory", async () => {
    const stateDir = await makeStateDir()
    const memoryRepository = createProjectMemoryRepository(stateDir, { now: () => NOW })
    const result = await writeReportHandoffToMemory({
      report: makeReport(),
      config: makeConfig(),
      ledgerEntry: makeLedgerEntry(),
      memoryRepository,
      now: () => new Date(NOW),
    })

    expect(result.ok).toBe(true)
    expect(result.duplicate).toBeUndefined()
    expect(result.memoryId).toMatch(/^memory\.[0-9a-f]{40}$/)

    const recordsPath = join(stateDir, "memory", "records.jsonl")
    const raw = await readFile(recordsPath, "utf8")
    const stored = JSON.parse(raw.trim()) as {
      memoryId: string
      projectId: string
      kind: string
      scope: { kind: string; runId: string; taskId: string }
      author: { kind: string; nodeId: string }
      createdAt: string
      payload: { content: string; detail: Record<string, unknown>; artifactReferences?: string[] }
    }

    expect(stored.memoryId).toBe(result.memoryId)
    expect(stored.projectId).toBe("app-main")
    expect(stored.kind).toBe("handoff")
    expect(stored.scope).toEqual({ kind: "task", runId: "sess-abc-1", taskId: "job-1234" })
    expect(stored.author).toEqual({ kind: "node", nodeId: "worker-vps" })
    expect(stored.createdAt).toBe("2026-12-27T11:29:00.000Z")
    expect(stored.payload.content).toBe("Ran targeted tests and confirmed health endpoint responds 200.")
    expect(stored.payload.detail).toMatchObject({
      toRoleId: "dev-main",
      fromActorLabel: "node:worker-vps",
    })
    expect(stored.payload.artifactReferences).toBeUndefined()
  })

  it("redacts secrets in summary, error, and artifact paths before persisting", async () => {
    const stateDir = await makeStateDir()
    const memoryRepository = createProjectMemoryRepository(stateDir, { now: () => NOW })
    const fakeOpenAiKey = "sk-proj-AbCdEf1234567890GhIjKlMnOpQrStUvWxYz1234567890"
    const fakeGithubToken = "ghp_1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    const fakeTailscaleKey = "tskey-auth-kAbCdEf12345-0123456789ABCDEFGHIJKLMNOP"

    const reportWithError = {
      ...makeReport({
        summary: `Failed using ${fakeOpenAiKey} and ${fakeGithubToken}`,
        artifacts: [{ type: "log", path: `/var/logs/${fakeTailscaleKey}/run.log` }],
      }),
      error: `Auth rejected for ${fakeTailscaleKey}`,
    } as ReportCallback

    const result = await writeReportHandoffToMemory({
      report: reportWithError,
      config: makeConfig(),
      ledgerEntry: makeLedgerEntry(),
      memoryRepository,
      now: () => new Date(NOW),
    })

    expect(result.ok).toBe(true)
    const raw = await readFile(join(stateDir, "memory", "records.jsonl"), "utf8")
    expect(raw).not.toContain(fakeOpenAiKey)
    expect(raw).not.toContain(fakeGithubToken)
    expect(raw).not.toContain(fakeTailscaleKey)
    expect(raw).toContain("[REDACTED]")

    const stored = JSON.parse(raw.trim()) as { redaction: { status: string } }
    expect(stored.redaction.status).toBe("redacted")
  })

  it("returns duplicate: true idempotently on repeated /report delivery", async () => {
    const stateDir = await makeStateDir()
    const memoryRepository = createProjectMemoryRepository(stateDir, { now: () => NOW })
    const config = makeConfig()
    const report = makeReport()
    const ledgerEntry = makeLedgerEntry()

    const first = await writeReportHandoffToMemory({ report, config, ledgerEntry, memoryRepository })
    const second = await writeReportHandoffToMemory({ report, config, ledgerEntry, memoryRepository })

    expect(first.ok).toBe(true)
    expect(first.memoryId).toBeDefined()
    expect(second).toEqual({ ok: true, duplicate: true })

    const lines = (await readFile(join(stateDir, "memory", "records.jsonl"), "utf8"))
      .split("\n")
      .filter((line) => line.trim().length > 0)
    expect(lines).toHaveLength(1)
  })

  it("maps matched config project paths to project.id and falls back to opaque hashed id for unmatched paths", async () => {
    const stateDir = await makeStateDir()
    const memoryRepository = createProjectMemoryRepository(stateDir, { now: () => NOW })
    const config = makeConfig([{ id: "matched-proj", path: "/srv/apps/matched", capabilities: ["testing"] }])

    const matched = await writeReportHandoffToMemory({
      report: makeReport({ job_id: "job-matched" }),
      config,
      ledgerEntry: makeLedgerEntry({ job_id: "job-matched", project: "/srv/apps/matched/." }),
      memoryRepository,
    })
    expect(matched.ok).toBe(true)

    const unmatchedPath = "/tmp/unregistered/workspace with spaces"
    const unmatched = await writeReportHandoffToMemory({
      report: makeReport({ job_id: "job-unmatched" }),
      config,
      ledgerEntry: makeLedgerEntry({ job_id: "job-unmatched", project: unmatchedPath }),
      memoryRepository,
    })
    expect(unmatched.ok).toBe(true)

    const matchedRecord = await memoryRepository.getRaw(matched.memoryId!)
    const unmatchedRecord = await memoryRepository.getRaw(unmatched.memoryId!)
    expect(matchedRecord?.projectId).toBe("matched-proj")
    expect(unmatchedRecord?.projectId).toMatch(/^project-[0-9a-f]{12}$/)
    expect(projectIdSchema.safeParse(unmatchedRecord?.projectId).success).toBe(true)
    expect(unmatchedRecord?.projectId).not.toContain("/")
  })

  it("handles artifact paths containing slashes in sourceReferences and bounds long summaries", async () => {
    const stateDir = await makeStateDir()
    const memoryRepository = createProjectMemoryRepository(stateDir, { now: () => NOW })
    const longSummary = "a".repeat(MAX_SUMMARY_CHARACTERS + 500)

    const result = await writeReportHandoffToMemory({
      report: makeReport({
        summary: longSummary,
        artifacts: [
          { type: "patch", path: "src/memory/handoff-writer.ts" },
          { type: "log", path: "/tmp/aibridge/out/job-1234.log" },
          { type: "log", path: "/tmp/aibridge/out/job-1234.log" },
        ],
      }),
      config: makeConfig(),
      ledgerEntry: makeLedgerEntry(),
      memoryRepository,
    })

    expect(result.ok).toBe(true)
    const raw = await readFile(join(stateDir, "memory", "records.jsonl"), "utf8")
    const stored = JSON.parse(raw.trim()) as {
      sourceReferences: Array<{ namespace: string; id: string }>
      payload: { content: string; artifactReferences?: string[] }
    }

    expect(stored.payload.content.length).toBe(MAX_SUMMARY_CHARACTERS)
    expect(stored.payload.artifactReferences).toBeUndefined()
    expect(stored.sourceReferences).toContainEqual({
      namespace: "handoff.reference",
      id: "patch:src/memory/handoff-writer.ts",
    })
    expect(stored.sourceReferences).toContainEqual({
      namespace: "handoff.reference",
      id: "log:/tmp/aibridge/out/job-1234.log",
    })
  })

  it("never throws when the repository rejects or throws", async () => {
    const rejectingRepo = {
      append: async () => ({
        ok: false as const,
        error: {
          category: "storage" as const,
          code: "memory.store_io",
          message: "disk full",
          retryable: true,
        },
      }),
    } as unknown as MemoryRepository

    const rejectedResult = await writeReportHandoffToMemory({
      report: makeReport(),
      config: makeConfig(),
      memoryRepository: rejectingRepo,
    })
    expect(rejectedResult).toEqual({ ok: false, error: "disk full" })

    const throwingRepo = {
      append: async () => {
        throw new Error("boom")
      },
    } as unknown as MemoryRepository

    const thrownResult = await writeReportHandoffToMemory({
      report: makeReport(),
      config: makeConfig(),
      memoryRepository: throwingRepo,
    })
    expect(thrownResult).toEqual({ ok: false, error: "boom" })
  })
})
