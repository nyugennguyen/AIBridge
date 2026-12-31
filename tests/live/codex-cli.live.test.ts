/**
 * Live harness for the Codex CLI runtime adapter & driver (3.3-E2-T6).
 *
 * Spawns the REAL `codex` CLI through `createCodexDriver` and
 * `CodexRuntimeAdapter`. It requires an OpenAI/Codex account or API key
 * (`OPENAI_API_KEY`, `CODEX_API_KEY`, or an existing `CODEX_HOME` login), so it
 * only runs when `AIBR_LIVE_CODEX=1`:
 *
 *   AIBR_LIVE_CODEX=1 bunx vitest run tests/live/codex-cli.live.test.ts
 *
 * Optional overrides:
 *   AIBR_LIVE_CODEX_BIN    executable (default: `codex` from PATH)
 *   AIBR_LIVE_CODEX_MODEL  `-m` / `--model` value (default: CLI default)
 *
 * Self-contained at runtime: `beforeAll` creates a fresh temp directory
 * initialized as a Git repository and `afterAll` removes it.
 */
import { spawn as defaultSpawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { BridgeConfig, CapabilityProfile } from "../../src/config/types.js"
import type { JobEventInput } from "../../src/jobs/events.js"
import { JobManager } from "../../src/jobs/manager.js"
import type { JobRecord } from "../../src/jobs/types.js"
import {
  CodexRuntimeAdapter,
  type ProcessHandle,
  type SpawnFunction,
} from "../../src/runtime/codex-adapter.js"
import {
  buildCodexLaunchProfile,
  createCodexDriver,
} from "../../src/runtime/codex-driver.js"
import type { AgentRuntimeEvent, RuntimeSession } from "../../src/runtime/schemas.js"
import {
  createTestLaunchRequest,
  createTestOperationContext,
  createTestPromptRequest,
} from "../contracts/runtime/conformance-helpers.js"
import { InMemoryJobStore, testConfig, validTrigger } from "../integration/fixtures.js"

const LIVE = process.env.AIBR_LIVE_CODEX === "1"
const CODEX_BIN = process.env.AIBR_LIVE_CODEX_BIN ?? "codex"
const MODEL = process.env.AIBR_LIVE_CODEX_MODEL
const RUN_TIMEOUT_MS = 150_000
const TEST_TIMEOUT_MS = 180_000

/** Flags verified against `codex-cli 0.180.0` (`codex exec --help`). */
const REQUIRED_EXEC_FLAGS = [
  "--json",
  "--cd",
  "--sandbox",
  "--skip-git-repo-check",
  "--ignore-user-config",
  "--ignore-rules",
  "--model",
  "--approvals-reviewer",
  "--approve-for-me",
] as const

interface RecordedSpawn {
  readonly cmd: string
  readonly args: string[]
}

function createRecordingSpawn(recorded: RecordedSpawn[]): SpawnFunction {
  const ownsProcessGroups = process.platform !== "win32"
  return (cmd, args, opts) => {
    recorded.push({ cmd, args: [...args] })
    return defaultSpawn(cmd, args, {
      ...opts,
      detached: opts.detached ?? ownsProcessGroups,
    }) as unknown as ProcessHandle
  }
}

function initGitRepo(directory: string): void {
  const runGit = (args: string[]) => {
    const res = spawnSync("git", args, { cwd: directory, encoding: "utf8" })
    if (res.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed (status ${String(res.status)}): ${res.stderr || res.stdout}`)
    }
  }
  runGit(["init"])
  runGit(["config", "user.email", "aibr-live@example.com"])
  runGit(["config", "user.name", "AIBridge Live Test"])
  writeFileSync(join(directory, "README.md"), "# AIBridge Codex live test\n", "utf8")
  runGit(["add", "README.md"])
  runGit(["commit", "-m", "chore: initial live test commit"])
}

function buildLiveConfig(repoDir: string): BridgeConfig {
  const { opencode: _opencode, ...rest } = testConfig()
  const profiles: Record<string, CapabilityProfile> = {
    ro: {
      requires_approval: false,
      // Deliberately set approve_for_me: true to prove read-only suppresses it.
      codex: { sandbox: "read-only", approve_for_me: true },
    },
    rw: {
      requires_approval: false,
      codex: { sandbox: "workspace-write", approve_for_me: true },
    },
  }
  return {
    ...rest,
    runtime: {
      kind: "codex",
      executable: CODEX_BIN,
      ...(MODEL ? { model: MODEL } : {}),
    },
    projects: [{ id: "app", path: repoDir, capabilities: ["ro", "rw"] }],
    capability_profiles: profiles,
    planning: { plan_annotator_enabled: false, require_approval_for: [] },
  }
}

async function pollUntilTerminal(
  adapter: CodexRuntimeAdapter,
  session: RuntimeSession,
  commandId: string,
): Promise<{ events: AgentRuntimeEvent[]; terminal: AgentRuntimeEvent }> {
  const op = createTestOperationContext(commandId, {
    projectId: session.projectId,
    nodeId: session.nodeId,
    dispatchId: session.dispatchId,
    runId: session.runId,
  })
  const events: AgentRuntimeEvent[] = []
  const deadline = Date.now() + RUN_TIMEOUT_MS
  for (;;) {
    let last: AgentRuntimeEvent | undefined
    for await (const item of adapter.observe(session, op)) {
      if (!item.ok) throw new Error(`observe failed: ${item.error.code}: ${item.error.message}`)
      events.push(item.value)
      last = item.value
    }
    if (last?.type === "lifecycle" && ["completed", "failed", "unknown"].includes(last.state)) {
      return { events, terminal: last }
    }
    if (Date.now() > deadline) {
      await adapter.terminate(session, op)
      throw new Error(`codex did not finish within ${RUN_TIMEOUT_MS}ms; last state: ${JSON.stringify(last)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

describe.skipIf(!LIVE)("Codex CLI (live)", () => {
  let repoDir = ""
  let runCounter = 0

  beforeAll(() => {
    repoDir = mkdtempSync(join(tmpdir(), "aibr-live-codex-"))
    initGitRepo(repoDir)

    const version = spawnSync(CODEX_BIN, ["--version"], { encoding: "utf8" })
    // Printed on purpose: a CLI upgrade that breaks the protocol should be traceable to a version.
    console.log(
      `[live] ${CODEX_BIN} --version → ${(version.stdout ?? "").trim() || `(failed: ${version.error ?? version.stderr})`}`,
    )
    console.log(`[live] model=${MODEL ?? "(default)"} repoDir=${repoDir}`)

    const help = spawnSync(CODEX_BIN, ["exec", "--help"], { encoding: "utf8" })
    expect(help.status).toBe(0)
    const helpOutput = help.stdout ?? ""
    const missing = REQUIRED_EXEC_FLAGS.filter((flag) => !helpOutput.includes(flag))
    expect(missing).toEqual([])
  })

  afterAll(() => {
    if (repoDir) rmSync(repoDir, { recursive: true, force: true })
  })

  it(
    "runs a read-only prompt via createCodexDriver, emits events, reports summary/usage, and never passes --approve-for-me",
    async () => {
      runCounter += 1
      const config = buildLiveConfig(repoDir)
      const launchProfile = buildCodexLaunchProfile(config, "ro")
      expect(launchProfile.sandbox).toBe("read-only")
      expect(launchProfile.approveForMe).toBe(false)
      expect(launchProfile.ignoreUserConfig).toBe(true)
      expect(launchProfile.ignoreRules).toBe(true)

      const spawns: RecordedSpawn[] = []
      const driver = createCodexDriver({
        config,
        nodeId: config.agent_id,
        pollIntervalMs: 250,
        adapterOptions: {
          executablePath: CODEX_BIN,
          spawn: createRecordingSpawn(spawns),
        },
      })

      const jobs = new JobManager(new InMemoryJobStore())
      const job = await jobs.createJob(
        validTrigger({
          job_id: `codex_live_ro_${runCounter}`,
          project_dir: repoDir,
          capability: "ro",
          prompt: "Reply with the single word PONG.",
        }) as JobRecord["trigger"],
      )

      const now = Date.now()
      const handle = await driver.launch({
        config,
        job,
        profile: config.capability_profiles!.ro!,
        cwd: repoDir,
        inWorktree: false,
        timeoutSeconds: Math.floor(RUN_TIMEOUT_MS / 1000),
        deadlineMs: now + RUN_TIMEOUT_MS,
        clock: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        getStopReason: () => undefined,
      })

      const events: JobEventInput[] = []
      for await (const event of handle.events()) {
        events.push(event)
      }
      const outcome = await handle.result()
      console.log(`[live] ro outcome: ${JSON.stringify(outcome)}`)

      expect(spawns).toHaveLength(1)
      const spawnArgs = spawns[0]!.args
      expect(spawnArgs).toContain("exec")
      expect(spawnArgs).toContain("--json")
      expect(spawnArgs).toContain("-s")
      expect(spawnArgs).toContain("read-only")
      expect(spawnArgs).toContain("--ignore-user-config")
      expect(spawnArgs).toContain("--ignore-rules")
      expect(spawnArgs).not.toContain("--approve-for-me")

      expect(events.length).toBeGreaterThan(0)
      expect(outcome.state).toBe("completed")
      expect(outcome.summary.toUpperCase()).toContain("PONG")
      expect(outcome.usage?.providerSessionId).toBeTruthy()
    },
    TEST_TIMEOUT_MS,
  )

  it(
    "writes a file inside the temp repo under workspace-write",
    async () => {
      runCounter += 1
      const config = buildLiveConfig(repoDir)
      const targetName = "codex-live-proof.txt"
      const targetPath = join(repoDir, targetName)
      const spawns: RecordedSpawn[] = []

      const driver = createCodexDriver({
        config,
        nodeId: config.agent_id,
        pollIntervalMs: 250,
        adapterOptions: {
          executablePath: CODEX_BIN,
          spawn: createRecordingSpawn(spawns),
        },
      })

      const jobs = new JobManager(new InMemoryJobStore())
      const job = await jobs.createJob(
        validTrigger({
          job_id: `codex_live_rw_${runCounter}`,
          project_dir: repoDir,
          capability: "rw",
          prompt: `Create a file named ${targetName} in the current directory containing the exact text "hello from codex live". Do not modify any other file.`,
        }) as JobRecord["trigger"],
      )

      const now = Date.now()
      const handle = await driver.launch({
        config,
        job,
        profile: config.capability_profiles!.rw!,
        cwd: repoDir,
        inWorktree: false,
        timeoutSeconds: Math.floor(RUN_TIMEOUT_MS / 1000),
        deadlineMs: now + RUN_TIMEOUT_MS,
        clock: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        getStopReason: () => undefined,
      })

      for await (const _event of handle.events()) {
        // drain event queue
      }
      const outcome = await handle.result()
      console.log(`[live] rw outcome: ${JSON.stringify(outcome)}`)

      expect(spawns).toHaveLength(1)
      expect(spawns[0]!.args).toContain("workspace-write")
      expect(outcome.state).toBe("completed")
      expect(existsSync(targetPath)).toBe(true)
      expect(readFileSync(targetPath, "utf8").toLowerCase()).toContain("hello")
    },
    TEST_TIMEOUT_MS,
  )

  it(
    "delivers a follow-up prompt via CodexRuntimeAdapter.prompt() using codex exec resume --json",
    async () => {
      runCounter += 1
      const config = buildLiveConfig(repoDir)
      const spawns: RecordedSpawn[] = []

      const adapter = new CodexRuntimeAdapter({
        executablePath: CODEX_BIN,
        nodeId: "node-contract",
        installationId: "installation-contract",
        projects: { resolve: async () => ({ ok: true, value: repoDir }) },
        launchProfile: () => buildCodexLaunchProfile(config, "ro"),
        spawn: createRecordingSpawn(spawns),
      })

      const request = await createTestLaunchRequest({
        commandId: `live-codex-resume-${runCounter}`,
        dispatchId: `dispatch-live-codex-resume-${runCounter}`,
        runtimeKind: "codex",
        prompt: "Remember the codeword BLUEBERRY. Reply with the single word ACK.",
        ...(MODEL ? { model: MODEL } : {}),
      })
      const launched = await adapter.launch(request)
      if (!launched.ok) throw new Error(`launch failed: ${launched.error.code}: ${launched.error.message}`)
      const session = launched.value

      const turn1 = await pollUntilTerminal(adapter, session, `live-codex-obs-1-${runCounter}`)
      expect(turn1.terminal.type === "lifecycle" && turn1.terminal.state).toBe("completed")
      const threadId = adapter.usageFor(session.sessionId)?.providerSessionId
      expect(threadId).toBeTruthy()

      const prompted = await adapter.prompt(
        session,
        createTestPromptRequest(
          session,
          "What was the codeword I asked you to remember? Reply with only that word.",
          `live-codex-prompt-${runCounter}`,
        ),
      )
      expect(prompted.ok).toBe(true)

      expect(spawns).toHaveLength(2)
      const resumeArgs = spawns[1]!.args
      expect(resumeArgs).toContain("exec")
      expect(resumeArgs).toContain("resume")
      expect(resumeArgs).toContain("--json")
      expect(resumeArgs).toContain("--ignore-user-config")
      expect(resumeArgs).toContain("--ignore-rules")
      expect(resumeArgs).toContain(threadId!)
      expect(resumeArgs).not.toContain("-s")
      expect(resumeArgs).not.toContain("--sandbox")

      const turn2 = await pollUntilTerminal(adapter, session, `live-codex-obs-2-${runCounter}`)
      expect(turn2.terminal.type === "lifecycle" && turn2.terminal.state).toBe("completed")
      console.log(`[live] resume usage: ${JSON.stringify(adapter.usageFor(session.sessionId))}`)

      const result = await adapter.collectResult(
        session,
        createTestOperationContext(`live-codex-collect-${runCounter}`, {
          projectId: session.projectId,
          nodeId: session.nodeId,
          dispatchId: session.dispatchId,
          runId: session.runId,
        }),
      )
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.value.outcome).toBe("succeeded")
        expect(result.value.summary.toUpperCase()).toContain("BLUEBERRY")
      }
    },
    TEST_TIMEOUT_MS,
  )
})
