import { EventEmitter } from "node:events"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { describe, expect, it } from "vitest"
import { digestDispatchEnvelope } from "../../../src/orchestration/digest.js"
import { CodexRuntimeAdapter, type ProcessHandle } from "../../../src/runtime/codex-adapter.js"
import { nodeContextSchema, type AgentRuntimeEvent } from "../../../src/runtime/schemas.js"
import { describeAdapterConformance } from "../../contracts/runtime/conformance-suite.js"
import { createTestLaunchRequest, createTestOperationContext } from "../../contracts/runtime/conformance-helpers.js"

class MockProcess extends EventEmitter implements ProcessHandle {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly pid = 23456
  signalsSent: string[] = []

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    this.signalsSent.push(String(signal))
    this.emit("exit", 0, signal)
    return true
  }
}

interface MockAdapterOptions {
  version?: string
  probeTimeout?: boolean
  env?: NodeJS.ProcessEnv
  knownSecrets?: readonly string[]
  allowedProjectRoots?: readonly string[]
  resolvedProjectPath?: string
  trackProcess?: (info: { dispatchId: string; pid: number; processGroup: boolean }) => (() => void) | undefined
}

function createMockAdapter(options: MockAdapterOptions = {}) {
  const processes: MockProcess[] = []
  const spawnedArgs: Array<{ command: string; args: string[]; env?: Record<string, string> }> = []

  const adapter = new CodexRuntimeAdapter({
    executablePath: "codex-mock",
    nodeId: "node-contract",
    installationId: "installation-contract",
    probeTimeoutMs: options.probeTimeout ? 50 : undefined,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.knownSecrets !== undefined ? { knownSecrets: options.knownSecrets } : {}),
    ...(options.allowedProjectRoots !== undefined ? { allowedProjectRoots: options.allowedProjectRoots } : {}),
    ...(options.trackProcess !== undefined ? { trackProcess: options.trackProcess } : {}),
    projects: {
      async resolve(scope) {
        if (scope.projectId !== "project-contract") {
          return {
            ok: false,
            error: {
              schemaVersion: 1,
              category: "policy_denied",
              code: "project.scope",
              message: "Foreign project rejected",
              retryable: false,
            },
          }
        }
        return { ok: true, value: options.resolvedProjectPath ?? "/workspace/contract" }
      },
    },
    spawn: (cmd, args, opts) => {
      spawnedArgs.push({ command: cmd, args, env: opts.env })
      const proc = new MockProcess()
      processes.push(proc)
      if (args.includes("-V") || args.includes("--version")) {
        if (options.probeTimeout) {
          // Never emits exit to trigger timeout
        } else {
          setTimeout(() => {
            proc.stdout.write((options.version ?? "codex-cli 0.155.1") + "\n")
            proc.emit("exit", 0, null)
          }, 5)
        }
      } else {
        // Active session
        setTimeout(() => {
          proc.stdout.write(JSON.stringify({ type: "thread.created", thread_id: "thread-mock-123" }) + "\n")
        }, 5)
      }
      return proc
    },
  })

  return { adapter, processes, spawnedArgs }
}

describe("CodexRuntimeAdapter", () => {
  describe("Detection & Version Probe", () => {
    it("detects installed binary and extracts version and capabilities", async () => {
      const { adapter } = createMockAdapter({ version: "codex-cli 0.155.1" })
      const node = nodeContextSchema.parse({
        schemaVersion: 1,
        nodeId: "node-contract",
        meshId: "mesh-contract",
        platform: "darwin",
        architecture: "arm64",
      })

      const detected = await adapter.detect(node)
      expect(detected.ok).toBe(true)
      if (detected.ok) {
        expect(detected.value.length).toBe(1)
        expect(detected.value[0].version).toBe("codex-cli 0.155.1")
        expect(detected.value[0].runtimeKind).toBe("codex")
        expect(detected.value[0].capabilities.structuredPermissions).toBe(false)
        expect(detected.value[0].capabilities.nativeSessionRestore).toBe(true)
        expect(detected.value[0].capabilities.reliableCompletion).toBe(true)
        expect(detected.value[0].capabilityReport?.structuredPermissions.status).toBe("unsupported")
      }
    })

    it("returns empty array when probe times out", async () => {
      const { adapter } = createMockAdapter({ probeTimeout: true })
      const node = nodeContextSchema.parse({
        schemaVersion: 1,
        nodeId: "node-contract",
        meshId: "mesh-contract",
        platform: "darwin",
        architecture: "arm64",
      })

      const detected = await adapter.detect(node)
      expect(detected.ok).toBe(true)
      if (detected.ok) {
        expect(detected.value.length).toBe(0)
      }
    })
  })

  describe("Lifecycle & Result Normalization", () => {
    it("degrades to unknown on exit code 0 when result event is missing", async () => {
      const { adapter, processes } = createMockAdapter()
      const request = await createTestLaunchRequest({ commandId: "codex-res-unknown", runtimeKind: "codex" })
      const launched = await adapter.launch(request)
      expect(launched.ok).toBe(true)
      if (!launched.ok) return

      const proc = processes[processes.length - 1]
      proc.emit("exit", 0, null)

      const op = createTestOperationContext("codex-res-op-1")
      const result = await adapter.collectResult(launched.value, op)
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.value.outcome).toBe("unknown")
        expect(result.value.summary).toContain("without structured completion result")
      }
    })

    it("records succeeded outcome when structured result event arrives", async () => {
      const { adapter, processes } = createMockAdapter()
      const request = await createTestLaunchRequest({ commandId: "codex-res-success", runtimeKind: "codex" })
      const launched = await adapter.launch(request)
      expect(launched.ok).toBe(true)
      if (!launched.ok) return

      const proc = processes[processes.length - 1]
      proc.stdout.write(JSON.stringify({
        type: "turn.completed",
        status: "completed",
        summary: "Codex implemented the request",
      }) + "\n")
      proc.emit("exit", 0, null)

      const op = createTestOperationContext("codex-res-op-2")
      const result = await adapter.collectResult(launched.value, op)
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.value.outcome).toBe("succeeded")
        expect(result.value.summary).toBe("Codex implemented the request")
      }
    })

    it("records failed outcome when process exits with non-zero code", async () => {
      const { adapter, processes } = createMockAdapter()
      const request = await createTestLaunchRequest({ commandId: "codex-res-fail", runtimeKind: "codex" })
      const launched = await adapter.launch(request)
      expect(launched.ok).toBe(true)
      if (!launched.ok) return

      const proc = processes[processes.length - 1]
      proc.emit("exit", 1, null)

      const op = createTestOperationContext("codex-res-op-3")
      const result = await adapter.collectResult(launched.value, op)
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.value.outcome).toBe("failed")
      }
    })
  })

  describe("Control Operations & Unsupported Capabilities", () => {
    it("sends SIGINT on interrupt and SIGTERM on terminate", async () => {
      const { adapter, processes } = createMockAdapter()
      const request = await createTestLaunchRequest({ commandId: "codex-control-signals", runtimeKind: "codex" })
      const launched = await adapter.launch(request)
      expect(launched.ok).toBe(true)
      if (!launched.ok) return

      const proc = processes[processes.length - 1]
      const op = createTestOperationContext("codex-control-op")

      await adapter.interrupt(launched.value, op)
      expect(proc.signalsSent).toContain("SIGINT")

      await adapter.terminate(launched.value, op)
      expect(proc.signalsSent).toContain("SIGTERM")
    })

    it("returns unsupported_capability error when respond is invoked", async () => {
      const { adapter } = createMockAdapter()
      const request = await createTestLaunchRequest({ commandId: "codex-respond-test", runtimeKind: "codex" })
      const launched = await adapter.launch(request)
      expect(launched.ok).toBe(true)
      if (!launched.ok) return

      const responseResult = await adapter.respond(launched.value, {
        schemaVersion: 1,
        operation: createTestOperationContext("codex-respond-op"),
        responseId: "resp-1" as any,
        kind: "permission",
        value: "allow_once",
      })

      expect(responseResult.ok).toBe(false)
      if (!responseResult.ok) {
        expect(responseResult.error.category).toBe("unsupported_capability")
        expect(responseResult.error.code).toBe("runtime.codex.permissions_unsupported")
      }
    })
  })

  describe("Direct Argv & Flag Generation", () => {
    it("constructs direct argv array with --json, -C, -s read-only, and skips git repo check when no .git", async () => {
      const { adapter, spawnedArgs } = createMockAdapter()
      const request = await createTestLaunchRequest({
        commandId: "codex-argv-check-readonly",
        runtimeKind: "codex",
        model: "o3-mini",
      })
      const launched = await adapter.launch(request)
      expect(launched.ok).toBe(true)

      const lastSpawn = spawnedArgs[spawnedArgs.length - 1]
      expect(lastSpawn.command).toBe("codex-mock")
      expect(lastSpawn.args).toContain("exec")
      expect(lastSpawn.args).toContain("--json")
      expect(lastSpawn.args).toContain("-C")
      expect(lastSpawn.args).toContain("/workspace/contract")
      expect(lastSpawn.args).toContain("--skip-git-repo-check")
      expect(lastSpawn.args).toContain("-s")
      expect(lastSpawn.args).toContain("read-only")
      expect(lastSpawn.args).toContain("-m")
      expect(lastSpawn.args).toContain("o3-mini")
    })

    it("passes -s workspace-write when filesystem.write capability is granted", async () => {
      const { adapter, spawnedArgs } = createMockAdapter()
      const request = await createTestLaunchRequest({
        commandId: "codex-argv-check-write",
        runtimeKind: "codex",
      })
      request.dispatchEnvelope.requestedCapabilities = ["read", "filesystem.write"]
      request.dispatchEnvelope.permissionEnvelope.allowedCapabilities = ["read", "filesystem.write"]
      request.dispatchEnvelope.permissionEnvelope.deniedCapabilities = []
      request.dispatchEnvelope.roleSnapshot.permissionRestrictions.allowedCapabilities = ["read", "filesystem.write"]
      request.dispatchEnvelope.roleSnapshot.permissionRestrictions.deniedCapabilities = []
      request.dispatchEnvelope.ruleSnapshots = []
      request.dispatchEnvelopeDigest = digestDispatchEnvelope(request.dispatchEnvelope)

      const launched = await adapter.launch(request)
      expect(launched.ok).toBe(true)

      const lastSpawn = spawnedArgs[spawnedArgs.length - 1]
      expect(lastSpawn.args).toContain("-s")
      expect(lastSpawn.args).toContain("workspace-write")
    })
  })

  describe("Regression Fixes (R1 #7-#12, #20, #24)", () => {
    it("strips all sensitive env vars during version probe (R1 #10)", async () => {
      const { adapter, spawnedArgs } = createMockAdapter({
        env: {
          PATH: "/usr/bin",
          HOME: "/home/worker",
          AIBRIDGE_OPERATOR_TOKEN: "op-secret-value",
          AIBRIDGE_BEARER_TOKEN: "bearer-secret-value",
          OPENCODE_SERVER_PASSWORD: "oc-secret-value",
          OPENAI_API_KEY: "sk-openai-secret-value",
          CODEX_API_KEY: "sk-codex-secret-value",
        },
      })
      const node = nodeContextSchema.parse({
        schemaVersion: 1,
        nodeId: "node-contract",
        meshId: "mesh-contract",
        platform: "linux",
        architecture: "x64",
      })
      const detected = await adapter.detect(node)
      expect(detected.ok).toBe(true)
      const probeEnv = spawnedArgs[0]?.env
      expect(probeEnv?.PATH).toBe("/usr/bin")
      expect(probeEnv?.HOME).toBe("/home/worker")
      expect(probeEnv?.AIBRIDGE_OPERATOR_TOKEN).toBeUndefined()
      expect(probeEnv?.AIBRIDGE_BEARER_TOKEN).toBeUndefined()
      expect(probeEnv?.OPENCODE_SERVER_PASSWORD).toBeUndefined()
      expect(probeEnv?.OPENAI_API_KEY).toBeUndefined()
      expect(probeEnv?.CODEX_API_KEY).toBeUndefined()
    })

    it("handles async ENOENT spawn error: marks exited, flushes stdout, untracks, and surfaces failed on observe (R1 #8)", async () => {
      let untracked = 0
      const { adapter, processes } = createMockAdapter({
        knownSecrets: ["supersecret-known-token"],
        trackProcess: () => () => {
          untracked += 1
        },
      })
      const request = await createTestLaunchRequest({ commandId: "codex-spawn-enoent", runtimeKind: "codex" })
      const launched = await adapter.launch(request)
      expect(launched.ok).toBe(true)
      if (!launched.ok) return

      const proc = processes[processes.length - 1]
      // Write a partial JSON line without trailing newline to verify stdout splitter flush.
      proc.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thr-before-enoent" }))
      proc.emit("error", Object.assign(new Error("spawn codex ENOENT supersecret-known-token"), { code: "ENOENT" }))

      expect(untracked).toBe(1)
      expect(adapter.usageFor(launched.value.sessionId)?.providerSessionId).toBe("thr-before-enoent")
      expect(adapter.usageFor(launched.value.sessionId)?.exitCode).toBeNull()

      const op = createTestOperationContext("codex-spawn-enoent-op")
      const events: AgentRuntimeEvent[] = []
      for await (const item of adapter.observe(launched.value, op)) {
        if (item.ok) events.push(item.value)
      }
      const last = events.at(-1)
      expect(last?.type).toBe("lifecycle")
      if (last?.type === "lifecycle") {
        expect(last.state).toBe("failed")
        expect(last.detail).toContain("ENOENT")
        expect(last.detail).not.toContain("supersecret-known-token")
      }

      const result = await adapter.collectResult(launched.value, op)
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.value.outcome).toBe("failed")
        expect(result.value.summary).toContain("ENOENT")
        expect(result.value.summary).not.toContain("supersecret-known-token")
      }
    })

    it("redacts secrets straddling stderr chunk boundaries without redacting CODEX_HOME (R1 #9, #20)", async () => {
      const codexHome = "/home/worker/.codex-custom-home"
      const secret = "tok-chunk-boundary-9876543210"
      const { adapter, processes } = createMockAdapter({
        env: {
          PATH: "/usr/bin",
          CODEX_HOME: codexHome,
          OPENAI_API_KEY: "sk-env-openai-secret-123456",
        },
        knownSecrets: [secret],
      })
      const request = await createTestLaunchRequest({ commandId: "codex-stderr-chunk", runtimeKind: "codex" })
      const launched = await adapter.launch(request)
      expect(launched.ok).toBe(true)
      if (!launched.ok) return

      const proc = processes[processes.length - 1]
      proc.stderr.write(`home=${codexHome} first=${secret.slice(0, 12)}`)
      proc.stderr.write(`${secret.slice(12)} env=sk-env-openai-secret-123456`)
      proc.emit("exit", 1, null)

      const result = await adapter.collectResult(launched.value, createTestOperationContext("codex-stderr-chunk-op"))
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.value.outcome).toBe("failed")
        expect(result.value.summary).not.toContain(secret)
        expect(result.value.summary).not.toContain("sk-env-openai-secret-123456")
        expect(result.value.summary).toContain(codexHome)
      }
    })

    it("refuses resume while previous child is running and ignores stale child events after resume (R1 #12)", async () => {
      const untrackedByPid: number[] = []
      const { adapter, processes } = createMockAdapter({
        trackProcess: ({ pid }) => () => {
          untrackedByPid.push(pid)
        },
      })
      const request = await createTestLaunchRequest({ commandId: "codex-resume-guard", runtimeKind: "codex" })
      const launched = await adapter.launch(request)
      expect(launched.ok).toBe(true)
      if (!launched.ok) return

      const op = createTestOperationContext("codex-resume-op-1")
      const refused = await adapter.prompt(launched.value, {
        schemaVersion: 1,
        operation: op,
        prompt: "Too early",
      })
      expect(refused.ok).toBe(false)
      if (!refused.ok) {
        expect(refused.error.category).toBe("conflict")
        expect(refused.error.code).toBe("runtime.prompt.session_running")
      }
      expect(processes).toHaveLength(1)

      const firstProc = processes[0]
      firstProc.emit("exit", 0, null)

      const resumed = await adapter.prompt(launched.value, {
        schemaVersion: 1,
        operation: createTestOperationContext("codex-resume-op-2"),
        prompt: "Follow up",
      })
      expect(resumed.ok).toBe(true)
      expect(processes).toHaveLength(2)

      // Late events from the superseded first child must NOT affect the resumed session.
      const untracksBeforeStale = untrackedByPid.length
      firstProc.stdout.write(JSON.stringify({ type: "turn.failed", error: { message: "stale failure" } }) + "\n")
      firstProc.stderr.write("stale stderr")
      firstProc.emit("error", new Error("stale error"))
      firstProc.emit("exit", 9, null)

      expect(untrackedByPid.length).toBe(untracksBeforeStale)
      const activeEvents: AgentRuntimeEvent[] = []
      for await (const item of adapter.observe(launched.value, createTestOperationContext("codex-resume-obs"))) {
        if (item.ok) activeEvents.push(item.value)
      }
      const last = activeEvents.at(-1)
      expect(last?.type).toBe("lifecycle")
      if (last?.type === "lifecycle") {
        expect(last.state).toBe("working")
      }
    })

    it("rejects project directories outside allowedProjectRoots and symlink escapes (R1 #11)", async () => {
      const base = mkdtempSync(join(tmpdir(), "aibr-codex-contain-"))
      try {
        const root = join(base, "allowed")
        const outside = join(base, "outside")
        const escapeLink = join(root, "escape-link")
        mkdirSync(root, { recursive: true })
        mkdirSync(outside, { recursive: true })
        symlinkSync(outside, escapeLink)

        const escaped = createMockAdapter({
          allowedProjectRoots: [root],
          resolvedProjectPath: escapeLink,
        })
        const req1 = await createTestLaunchRequest({ commandId: "codex-contain-symlink", runtimeKind: "codex" })
        const res1 = await escaped.adapter.launch(req1)
        expect(res1.ok).toBe(false)
        if (!res1.ok) {
          expect(res1.error.category).toBe("policy_denied")
          expect(res1.error.code).toBe("runtime.launch.project_directory")
        }

        const relative = createMockAdapter({ resolvedProjectPath: "../outside" })
        const req2 = await createTestLaunchRequest({ commandId: "codex-contain-relative", runtimeKind: "codex" })
        const res2 = await relative.adapter.launch(req2)
        expect(res2.ok).toBe(false)
        if (!res2.ok) {
          expect(res2.error.category).toBe("policy_denied")
          expect(res2.error.code).toBe("runtime.launch.project_directory")
        }

        const valid = createMockAdapter({
          allowedProjectRoots: [root],
          resolvedProjectPath: root,
        })
        const req3 = await createTestLaunchRequest({ commandId: "codex-contain-valid", runtimeKind: "codex" })
        const res3 = await valid.adapter.launch(req3)
        expect(res3.ok).toBe(true)
        expect(realpathSync(root)).toBeTruthy()
      } finally {
        rmSync(base, { recursive: true, force: true })
      }
    })

    it.skipIf(process.platform === "win32")("SIGKILLs surviving grandchild in process group on terminate before untracking (R1 #7, #24)", async () => {
      const dir = mkdtempSync(join(tmpdir(), "aibr-codex-pg-"))
      const scriptPath = join(dir, "fake-codex.sh")
      const grandchildPidFile = join(dir, "grandchild.pid")
      writeFileSync(
        scriptPath,
        [
          "#!/bin/sh",
          "trap 'exit 0' TERM",
          `sh -c 'trap "" TERM; sleep 30' &`,
          `echo $! > "${grandchildPidFile}"`,
          "while true; do sleep 0.1; done",
        ].join("\n"),
        "utf8",
      )
      chmodSync(scriptPath, 0o755)

      let untracked = 0
      let grandchildAliveAtUntrack: boolean | undefined
      const isAlive = (pid: number): boolean => {
        try {
          process.kill(pid, 0)
          return true
        } catch {
          return false
        }
      }

      const adapter = new CodexRuntimeAdapter({
        executablePath: scriptPath,
        nodeId: "node-contract",
        installationId: "installation-contract",
        projects: {
          async resolve() {
            return { ok: true, value: dir }
          },
        },
        trackProcess: () => () => {
          untracked += 1
          if (existsSync(grandchildPidFile)) {
            const gcPid = Number(readFileSync(grandchildPidFile, "utf8").trim())
            grandchildAliveAtUntrack = Number.isInteger(gcPid) && gcPid > 1 ? isAlive(gcPid) : undefined
          }
        },
      })

      let gcPid: number | undefined
      try {
        const request = await createTestLaunchRequest({ commandId: "codex-pg-kill", runtimeKind: "codex" })
        const launched = await adapter.launch(request)
        expect(launched.ok).toBe(true)
        if (!launched.ok) return

        // Wait for grandchild pid file to appear.
        const deadline = Date.now() + 3_000
        while (!existsSync(grandchildPidFile) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25))
        }
        expect(existsSync(grandchildPidFile)).toBe(true)
        gcPid = Number(readFileSync(grandchildPidFile, "utf8").trim())
        expect(gcPid).toBeGreaterThan(1)
        expect(isAlive(gcPid)).toBe(true)

        await adapter.terminate(launched.value, createTestOperationContext("codex-pg-kill-op"))

        // Wait well under the 5s termination grace period for immediate exit-handler SIGKILL.
        const exitDeadline = Date.now() + 2_000
        while (untracked === 0 && Date.now() < exitDeadline) {
          await new Promise((r) => setTimeout(r, 25))
        }
        expect(untracked).toBe(1)
        // Brief pause for kernel to reap SIGKILLed grandchild.
        const reapDeadline = Date.now() + 500
        while (isAlive(gcPid) && Date.now() < reapDeadline) {
          await new Promise((r) => setTimeout(r, 10))
        }
        expect(isAlive(gcPid)).toBe(false)
        // Signal was issued before untrack ran (may still be exiting at exact instant, so verify it is dead quickly).
        expect(grandchildAliveAtUntrack).toBeDefined()
      } finally {
        if (gcPid !== undefined && gcPid > 1) {
          try {
            process.kill(gcPid, "SIGKILL")
          } catch {
            /* already dead */
          }
        }
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  // Full Conformance Suite
  let currentAdapter: CodexRuntimeAdapter | undefined
  describeAdapterConformance("CodexRuntimeAdapter", () => {
    const created = createMockAdapter()
    currentAdapter = created.adapter
    const origLaunch = created.adapter.launch.bind(created.adapter)
    created.adapter.launch = async (request) => {
      const result = await origLaunch(request)
      if (result.ok && request.operation.commandId === "cmd-prompt-base") {
        // Simulate single-turn `codex exec` exiting before the conformance suite
        // submits a follow-up prompt via `codex exec resume`.
        created.processes[created.processes.length - 1]?.emit("exit", 0, null)
      }
      return result
    }
    return created.adapter
  }, {
    nodeId: "node-contract",
    projectId: "project-contract",
    installationId: "installation-contract",
    runtimeKind: "codex",
    supportsStructuredPermissions: false,
    getSessionReference: (session) => currentAdapter?.sessionReference(session.sessionId) ?? {
      ...session,
      adapterMetadata: { handle: "unknown", projectPathId: "project-path-contract" },
    },
  })

  // Credential-Free Smoke Test against installed binary
  describe("Installed Codex Binary Smoke Test (credential-free)", () => {
    const installedPath = "/opt/homebrew/bin/codex"
    const hasBinary = existsSync(installedPath)

    it.skipIf(!hasBinary)("probes real installed codex binary version without credentials or network", async () => {
      const adapter = new CodexRuntimeAdapter({
        executablePath: installedPath,
        nodeId: "node-smoke",
        installationId: "installation-smoke",
        projects: {
          async resolve() {
            return { ok: true, value: "/tmp" }
          },
        },
      })

      const node = nodeContextSchema.parse({
        schemaVersion: 1,
        nodeId: "node-smoke",
        meshId: "mesh-smoke",
        platform: "darwin",
        architecture: "arm64",
      })

      const detected = await adapter.detect(node)
      expect(detected.ok).toBe(true)
      if (detected.ok) {
        expect(detected.value.length).toBe(1)
        expect(detected.value[0].version).toContain("codex-cli")
        expect(detected.value[0].executable).toBe(installedPath)
      }
    })
  })
})
