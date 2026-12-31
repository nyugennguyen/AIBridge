/**
 * Two-node integration test on loopback (3.3-E1-T9):
 *   - Node A (orchestrator-only): accept_jobs: false, request_signing: "required"
 *   - Node B (worker):            accept_jobs: true,  request_signing: "required"
 *
 * Exercises real loopback HTTP listeners, two-way pairing, signed dispatch from
 * Node A to Node B, signed /report delivery back to Node A's FileDispatchLedger,
 * ledger-first bridge_result, and 409 node_not_accepting_jobs if Node B tries
 * to trigger Node A.
 */
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it } from "vitest"
import { CallbackReporter } from "../../src/callback/reporter.js"
import { runEnrollCommand } from "../../src/cli/enroll.js"
import { bridgeConfigSchema } from "../../src/config/schemas.js"
import { effectiveRuntimeKind } from "../../src/config/schemas.js"
import type { BridgeConfig } from "../../src/config/types.js"
import { resolveProfilePaths } from "../../src/host/paths.js"
import { readConfig, writeConfig } from "../../src/host/profile-store.js"
import { FileDispatchLedger } from "../../src/jobs/dispatch-ledger.js"
import { JobManager } from "../../src/jobs/manager.js"
import { createTerminalJobReporter } from "../../src/jobs/report.js"
import { JsonFileJobStore } from "../../src/jobs/store.js"
import { BridgeTools, defaultBridgeToolDeps } from "../../src/mcp/bridge-tools.js"
import type { OpencodeEvent } from "../../src/opencode/types.js"
import { FilePeerStore } from "../../src/pairing/peer-store.js"
import { createPairingAcceptor } from "../../src/pairing/service.js"
import { createProfileRequestSigner, signedRequestHeaders } from "../../src/pairing/signer.js"
import { loadOrCreateNodeKey } from "../../src/pairing/files.js"
import { createRequestIdentityGuard } from "../../src/pairing/verifier.js"
import { JobRunner } from "../../src/runtime/job-runner.js"
import { createOpencodeDriver } from "../../src/runtime/opencode-driver.js"
import { createApp } from "../../src/server/app.js"
import { FakeOpencodeClient, FakeTaskGraphSyncer, testConfig } from "./fixtures.js"

const TOKEN = "tok-two-node-loopback-0123456789abcdef"
const closers: Array<() => Promise<unknown>> = []

afterEach(async () => {
  while (closers.length > 0) {
    await closers.pop()!().catch(() => undefined)
  }
})

describe("two-node loopback flow: orchestrator-only + worker (3.3-E1-T9)", () => {
  it("enrolls both directions, dispatches signed, delivers signed /report to dispatch ledger, and refuses reverse /trigger", async () => {
    const root = await mkdtemp(join(tmpdir(), "aibr-two-node-"))
    const orchEnv = { HOME: join(root, "orch-home") }
    const workerEnv = { HOME: join(root, "worker-home") }
    const orchPaths = resolveProfilePaths("orch", orchEnv)
    const workerPaths = resolveProfilePaths("worker", workerEnv)
    const orchConfigPath = join(orchPaths.configDir, "config.json")
    const workerConfigPath = join(workerPaths.configDir, "config.json")

    const orchConfig: BridgeConfig = {
      ...testConfig(),
      agent_id: "orch-node",
      accept_jobs: false,
      role: "worker",
      bridge: { host: "127.0.0.1", port: 8787, public_url: "http://127.0.0.1:8787", ingress_mode: "engine" },
      security: { auth_mode: "bearer-token", request_signing: "required", allowed_sources: [] },
      agents: [],
      projects: [],
    }
    const workerConfig: BridgeConfig = {
      ...testConfig(),
      agent_id: "worker-node",
      accept_jobs: true,
      role: "worker",
      bridge: { host: "127.0.0.1", port: 8788, public_url: "http://127.0.0.1:8788", ingress_mode: "engine" },
      security: { auth_mode: "bearer-token", request_signing: "required", allowed_sources: [] },
      agents: [],
    }
    await writeConfig(orchConfigPath, orchConfig as unknown as Record<string, unknown>)
    await writeConfig(workerConfigPath, workerConfig as unknown as Record<string, unknown>)

    const orchLive = bridgeConfigSchema.parse(await readConfig(orchConfigPath))
    const workerLive = bridgeConfigSchema.parse(await readConfig(workerConfigPath))
    const orchLedger = new FileDispatchLedger(orchPaths.stateDir)
    const orchPeers = new FilePeerStore(orchPaths.stateDir)
    const workerPeers = new FilePeerStore(workerPaths.stateDir)

    const workerReporter = new CallbackReporter({
      attempts: 1,
      baseDelayMs: 1,
      agents: workerLive.agents,
      signer: createProfileRequestSigner({ stateDir: workerPaths.stateDir, agentId: workerLive.agent_id }),
    })

    const orchApp = createApp({
      config: orchLive,
      bearerToken: TOKEN,
      jobManager: new JobManager(new JsonFileJobStore(join(orchPaths.stateDir, "jobs"))),
      opencodeClient: new FakeOpencodeClient(),
      callbackReporter: new CallbackReporter({ attempts: 1, baseDelayMs: 1 }),
      monitorSession: async () => undefined,
      taskGraphSyncer: new FakeTaskGraphSyncer(),
      requestIdentity: createRequestIdentityGuard({ mode: "required", peers: orchPeers }),
      dispatchLedger: orchLedger,
    })

    class LoopbackOpencodeClient extends FakeOpencodeClient {
      override async subscribeEvents(): Promise<AsyncIterable<OpencodeEvent>> {
        return (async function* () {
          yield {
            type: "message.part.updated",
            properties: { sessionID: "ses_1", part: { type: "text", text: "two-node loop succeeded" } },
          }
          yield { type: "session.idle", properties: { sessionID: "ses_1" } }
        })()
      }
    }
    const workerOpencode = new LoopbackOpencodeClient()
    const workerJobManager = new JobManager(new JsonFileJobStore(join(workerPaths.stateDir, "jobs")))
    const workerTaskGraphSyncer = new FakeTaskGraphSyncer()
    const workerReportTerminalJob = createTerminalJobReporter({
      jobManager: workerJobManager,
      callbackReporter: workerReporter,
      agentId: workerLive.agent_id,
      bearerToken: TOKEN,
    })
    const workerJobRunner = new JobRunner({
      config: workerLive,
      jobManager: workerJobManager,
      taskGraphSyncer: workerTaskGraphSyncer,
      reportTerminalJob: workerReportTerminalJob,
      drivers: { opencode: createOpencodeDriver({ client: workerOpencode, pollIntervalMs: 10 }) },
      resolveRuntime: (job) => effectiveRuntimeKind(workerLive, job.trigger.project_dir),
    })

    const workerApp = createApp({
      config: workerLive,
      bearerToken: TOKEN,
      jobManager: workerJobManager,
      opencodeClient: workerOpencode,
      callbackReporter: workerReporter,
      reportTerminalJob: workerReportTerminalJob,
      jobRunner: workerJobRunner,
      monitorSession: async () => undefined,
      taskGraphSyncer: workerTaskGraphSyncer,
      requestIdentity: createRequestIdentityGuard({ mode: "required", peers: workerPeers }),
      pairing: createPairingAcceptor({
        config: workerLive,
        configPath: workerConfigPath,
        stateDir: workerPaths.stateDir,
        bearerToken: TOKEN,
      }),
    })

    await orchApp.listen({ host: "127.0.0.1", port: 0 })
    closers.push(() => orchApp.close())
    await workerApp.listen({ host: "127.0.0.1", port: 0 })
    closers.push(() => workerApp.close())

    const orchPort = (orchApp.server.address() as AddressInfo).port
    const workerPort = (workerApp.server.address() as AddressInfo).port
    const orchUrl = `http://127.0.0.1:${orchPort}`
    const workerUrl = `http://127.0.0.1:${workerPort}`
    orchLive.bridge.port = orchPort
    workerLive.bridge.port = workerPort
    orchLive.bridge.public_url = orchUrl
    workerLive.bridge.public_url = workerUrl
    await writeConfig(orchConfigPath, orchLive as unknown as Record<string, unknown>)
    await writeConfig(workerConfigPath, workerLive as unknown as Record<string, unknown>)

    // 1. Two-way enrollment over real loopback HTTP.
    const issueOut: string[] = []
    expect(
      await runEnrollCommand(["issue", "--profile", "worker", "--capabilities", "testing"], {
        env: workerEnv,
        fetch,
        now: Date.now,
        write: (t) => issueOut.push(t),
      }),
    ).toBe(0)
    const code = /aibr1-[A-Za-z0-9_-]+/.exec(issueOut.join(""))?.[0]
    expect(code).toBeDefined()

    expect(
      await runEnrollCommand(["join", code!, "--profile", "orch"], {
        env: orchEnv,
        fetch,
        now: Date.now,
        write: () => undefined,
      }),
    ).toBe(0)

    // Sync worker's live allowed_sources into orch's live config (normally loaded on restart).
    const orchDisk = bridgeConfigSchema.parse(await readConfig(orchConfigPath))
    orchLive.security.allowed_sources.splice(0, orchLive.security.allowed_sources.length, ...orchDisk.security.allowed_sources)
    expect(orchLive.security.allowed_sources).toEqual([
      { source_agent_id: "worker-node", capabilities: [], requires_plan_approval: [] },
    ])
    expect(workerLive.agents).toEqual([{ id: "orch-node", url: orchUrl, capabilities: [] }])

    // 2. Dispatch from Node A (orchestrator-only) -> Node B (worker).
    const tools = new BridgeTools({ ...defaultBridgeToolDeps(), env: orchEnv, fetch }, "orch")
    const dispatchRes = await tools.call("bridge_dispatch", {
      target: "worker-node",
      capability: "testing",
      project_dir: "/srv/apps/app",
      prompt: "Run loopback verification.",
    })
    expect(dispatchRes.isError).toBeUndefined()
    const dispatched = JSON.parse(dispatchRes.content[0]!.text) as { job_id: string; status: string }
    expect(dispatched.status).toBe("accepted")

    // 3. Wait for Node B's signed /report to land in Node A's dispatch ledger.
    let entry = await orchLedger.get(dispatched.job_id)
    for (let i = 0; i < 40 && entry?.last_report === undefined; i += 1) {
      await new Promise((r) => setTimeout(r, 25))
      entry = await new FileDispatchLedger(orchPaths.stateDir).get(dispatched.job_id)
    }
    expect(entry?.last_status).toBe("completed")
    expect(entry?.last_report?.summary).toBe("two-node loop succeeded")
    expect(entry?.read).toBe(false)

    // 4. bridge_result returns directly from ledger and marks read=true.
    const resultRes = await tools.call("bridge_result", { job_id: dispatched.job_id, target: "worker-node" })
    const resultBody = JSON.parse(resultRes.content[0]!.text) as { summary: string; source?: string }
    expect(resultBody.summary).toBe("two-node loop succeeded")
    expect(resultBody.source).toBe("ledger")
    expect((await new FileDispatchLedger(orchPaths.stateDir).get(dispatched.job_id))?.read).toBe(true)

    // 5. Reverse /trigger from worker -> orchestrator-only node is refused with 409 node_not_accepting_jobs.
    const workerKey = await loadOrCreateNodeKey(workerPaths.stateDir)
    const reverseBody = {
      job_id: "rev_1",
      source_agent_id: "worker-node",
      target_agent_id: "orch-node",
      capability: "testing",
      project_dir: "/srv/apps/app",
      prompt: "Should be refused.",
      callback_url: `${workerUrl}/report`,
      timeout_seconds: 60,
    }
    const reverseRes = await fetch(`${orchUrl}/trigger`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TOKEN}`,
        ...signedRequestHeaders({
          key: workerKey,
          agentId: "worker-node",
          method: "POST",
          url: `${orchUrl}/trigger`,
          body: reverseBody,
          now: Date.now(),
        }),
      },
      body: JSON.stringify(reverseBody),
    })
    expect(reverseRes.status).toBe(409)
    expect((await reverseRes.json()) as { code: string }).toMatchObject({ code: "node_not_accepting_jobs" })
  })
})
