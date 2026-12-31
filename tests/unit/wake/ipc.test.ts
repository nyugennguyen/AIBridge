import { spawnSync } from "node:child_process"
import { chmod, lstat, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  listWakeIpcRegistrations,
  sendWakeViaIpc,
  startWakeIpcServer,
  wakeIpcDir,
  type WakeIpcEnvelope,
} from "../../../src/wake/ipc.js"

const tempDirs: string[] = []

async function makeTempStateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "aibr-wake-ipc-"))
  tempDirs.push(dir)
  return dir
}

function makeEnvelope(overrides: Partial<WakeIpcEnvelope> = {}): WakeIpcEnvelope {
  return {
    wake_id: "wake-1",
    payload: {
      job_id: "job-123",
      peer: "staging",
      status: "completed",
      display_state: "done",
      summary: "All checks passed",
      untrusted_worker_output: true,
    },
    ...overrides,
  }
}

async function sendRawLine(socketPath: string, payload: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let buf = ""
    socket.on("connect", () => {
      socket.write(payload)
    })
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8")
      const idx = buf.indexOf("\n")
      if (idx !== -1) {
        const line = buf.slice(0, idx)
        socket.destroy()
        resolve(JSON.parse(line) as Record<string, unknown>)
      }
    })
    socket.on("error", reject)
  })
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe("wake local IPC", () => {
  it("creates wake dir with 0700 and socket/registration files with 0600", async () => {
    const stateDir = await makeTempStateDir()
    const handle = await startWakeIpcServer({
      stateDir,
      sessionId: "sess-abc",
      cwd: "/workspace/repo",
      onWake: () => {},
    })

    try {
      const dir = wakeIpcDir(stateDir)
      const regPath = join(dir, `${handle.registration.mcp_instance_id}.json`)

      expect((await stat(dir)).mode & 0o777).toBe(0o700)
      expect((await stat(handle.registration.socket_path)).mode & 0o777).toBe(0o600)
      expect((await stat(regPath)).mode & 0o777).toBe(0o600)

      expect(handle.registration.pid).toBe(process.pid)
      expect(handle.registration.session_id).toBe("sess-abc")
      expect(handle.registration.cwd).toBe("/workspace/repo")

      const listed = await listWakeIpcRegistrations(stateDir)
      expect(listed).toEqual([handle.registration])
    } finally {
      await handle.close()
    }
  })

  it("delivers wake envelope and receives ok ack", async () => {
    const stateDir = await makeTempStateDir()
    const received: WakeIpcEnvelope[] = []
    const handle = await startWakeIpcServer({
      stateDir,
      onWake: async (envelope) => {
        received.push(envelope)
      },
    })

    try {
      const envelope = makeEnvelope()
      const res = await sendWakeViaIpc(handle.registration, envelope)
      expect(res).toEqual({ ok: true, wake_id: "wake-1" })
      expect(received).toEqual([envelope])
    } finally {
      await handle.close()
    }
  })

  it("returns error ack for invalid json, invalid envelope, oversized payload, and handler errors", async () => {
    const stateDir = await makeTempStateDir()
    const handle = await startWakeIpcServer({
      stateDir,
      onWake: async () => {
        throw new Error("channel unavailable")
      },
    })

    try {
      const badJson = await sendRawLine(handle.registration.socket_path, "{not-json\n")
      expect(badJson).toEqual({ ok: false, error: "invalid json" })

      const badShape = await sendRawLine(
        handle.registration.socket_path,
        `${JSON.stringify({ wake_id: "w", payload: { job_id: "j" } })}\n`,
      )
      expect(badShape.ok).toBe(false)
      expect(String(badShape.error)).toContain("invalid envelope")

      const oversized = await sendRawLine(handle.registration.socket_path, `${"x".repeat(17 * 1024)}\n`)
      expect(oversized).toEqual({ ok: false, error: "payload too large" })

      const handlerErr = await sendWakeViaIpc(handle.registration, makeEnvelope())
      expect(handlerErr).toEqual({ ok: false, error: "channel unavailable" })
    } finally {
      await handle.close()
    }
  })

  it("prunes stale dead-PID, missing-socket, and corrupt registration entries", async () => {
    const stateDir = await makeTempStateDir()
    const handle = await startWakeIpcServer({
      stateDir,
      onWake: () => {},
    })

    try {
      const dir = wakeIpcDir(stateDir)
      const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"])
      const deadPid = exited.pid ?? 999999

      const deadJson = join(dir, "dead-entry.json")
      const deadSock = join(dir, "dead-entry.sock")
      await writeFile(
        deadJson,
        JSON.stringify({
          mcp_instance_id: "dead-entry",
          pid: deadPid,
          cwd: "/tmp",
          socket_path: deadSock,
          registered_at: new Date().toISOString(),
        }),
        { mode: 0o600 },
      )
      await writeFile(deadSock, "", { mode: 0o600 })
      await chmod(deadSock, 0o600)

      const missingSockJson = join(dir, "missing-sock.json")
      await writeFile(
        missingSockJson,
        JSON.stringify({
          mcp_instance_id: "missing-sock",
          pid: process.pid,
          cwd: "/tmp",
          socket_path: join(dir, "missing-sock.sock"),
          registered_at: new Date().toISOString(),
        }),
        { mode: 0o600 },
      )

      const corruptJson = join(dir, "corrupt.json")
      await writeFile(corruptJson, "{corrupt", { mode: 0o600 })

      const listed = await listWakeIpcRegistrations(stateDir)
      expect(listed).toEqual([handle.registration])

      await expect(stat(deadJson)).rejects.toMatchObject({ code: "ENOENT" })
      await expect(stat(deadSock)).rejects.toMatchObject({ code: "ENOENT" })
      await expect(stat(missingSockJson)).rejects.toMatchObject({ code: "ENOENT" })
      await expect(stat(corruptJson)).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await handle.close()
    }
  })

  it("close is idempotent and unlinks both socket and registration", async () => {
    const stateDir = await makeTempStateDir()
    const handle = await startWakeIpcServer({
      stateDir,
      onWake: () => {},
    })

    const regPath = join(wakeIpcDir(stateDir), `${handle.registration.mcp_instance_id}.json`)
    await handle.close()
    await handle.close()

    await expect(stat(handle.registration.socket_path)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(stat(regPath)).rejects.toMatchObject({ code: "ENOENT" })
    expect(await listWakeIpcRegistrations(stateDir)).toEqual([])
  })

  it("rejects symlinked mcp-wake directory, registration json, and socket paths", async () => {
    const stateDir = await makeTempStateDir()
    const realDir = await makeTempStateDir()
    const dir = wakeIpcDir(stateDir)
    await symlink(realDir, dir)

    await expect(startWakeIpcServer({ stateDir, onWake: () => {} })).rejects.toThrow(/symlink/)
    await expect(listWakeIpcRegistrations(stateDir)).rejects.toThrow(/symlink/)

    // Fresh stateDir with real mcp-wake directory: test symlinked .json and .sock.
    const cleanStateDir = await makeTempStateDir()
    const handle = await startWakeIpcServer({ stateDir: cleanStateDir, onWake: () => {} })
    try {
      const cleanDir = wakeIpcDir(cleanStateDir)
      const targetJson = join(realDir, "target.json")
      await writeFile(targetJson, JSON.stringify({ ...handle.registration, mcp_instance_id: "sym-json" }))
      const symJsonPath = join(cleanDir, "sym-json.json")
      await symlink(targetJson, symJsonPath)

      const symSockPath = join(cleanDir, "sym-sock.sock")
      await symlink(handle.registration.socket_path, symSockPath)
      const symSockRegPath = join(cleanDir, "sym-sock.json")
      await writeFile(
        symSockRegPath,
        JSON.stringify({
          mcp_instance_id: "sym-sock",
          pid: process.pid,
          cwd: "/tmp",
          socket_path: symSockPath,
          registered_at: new Date().toISOString(),
        }),
        { mode: 0o600 },
      )

      const listed = await listWakeIpcRegistrations(cleanStateDir)
      expect(listed).toEqual([handle.registration])
      await expect(lstat(symJsonPath)).rejects.toMatchObject({ code: "ENOENT" })
      await expect(lstat(symSockRegPath)).rejects.toMatchObject({ code: "ENOENT" })

      // sendWakeViaIpc also rejects a symlinked socket path directly.
      const reSymSock = join(cleanDir, "direct-sym.sock")
      await symlink(handle.registration.socket_path, reSymSock)
      const sendRes = await sendWakeViaIpc(
        { ...handle.registration, socket_path: reSymSock },
        makeEnvelope(),
      )
      expect(sendRes.ok).toBe(false)
      if (!sendRes.ok) {
        expect(sendRes.error).toMatch(/symlink|Unix socket/)
      }
    } finally {
      await handle.close()
    }
  })
})
