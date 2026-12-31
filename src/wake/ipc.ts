import { randomUUID } from "node:crypto"
import { chmod, lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { createConnection, createServer, type Server, type Socket } from "node:net"
import { dirname, join, resolve } from "node:path"
import { z } from "zod"

const MAX_IPC_LINE_BYTES = 16 * 1024
const DEFAULT_SEND_TIMEOUT_MS = 2000

/**
 * Registration record written by each live `aibr mcp serve` process under
 * `<stateDir>/mcp-wake/<mcp_instance_id>.json` (`0600`).
 */
export const wakeIpcRegistrationSchema = z.object({
  mcp_instance_id: z.string().min(1),
  pid: z.number().int().positive(),
  session_id: z.string().min(1).optional(),
  cwd: z.string().min(1),
  socket_path: z.string().min(1),
  registered_at: z.string().min(1),
})
export type WakeIpcRegistration = z.infer<typeof wakeIpcRegistrationSchema>

/**
 * Newline-delimited envelope sent from `aibr serve` to a live MCP server over
 * the local Unix domain socket. Worker output is always flagged untrusted.
 */
export const wakeIpcEnvelopeSchema = z.object({
  wake_id: z.string().min(1),
  payload: z.object({
    job_id: z.string().min(1),
    peer: z.string().min(1),
    status: z.string().min(1),
    display_state: z.string().min(1),
    summary: z.string(),
    untrusted_worker_output: z.literal(true),
  }),
})
export type WakeIpcEnvelope = z.infer<typeof wakeIpcEnvelopeSchema>

const wakeIpcAckSchema = z.object({
  ok: z.boolean(),
  wake_id: z.string().optional(),
  error: z.string().optional(),
})

export interface StartWakeIpcServerOptions {
  readonly stateDir: string
  readonly sessionId?: string
  readonly cwd?: string
  readonly onWake: (envelope: WakeIpcEnvelope) => Promise<void> | void
}

export interface WakeIpcServerHandle {
  readonly registration: WakeIpcRegistration
  readonly close: () => Promise<void>
}

export type WakeIpcSendResult =
  | { readonly ok: true; readonly wake_id?: string }
  | { readonly ok: false; readonly error: string }

/** Directory holding per-instance wake Unix sockets and registration files. */
export function wakeIpcDir(stateDir: string): string {
  return join(stateDir, "mcp-wake")
}

async function assertNotSymlinkDir(dir: string): Promise<void> {
  const info = await lstat(dir)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`wake IPC directory must not be a symlink: ${dir}`)
  }
}

async function ensureWakeIpcDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await assertNotSymlinkDir(dir)
  await chmod(dir, 0o700)
}

async function writeFileAtomic0600(targetPath: string, content: string): Promise<void> {
  const dir = dirname(targetPath)
  const tmpPath = join(dir, `.wake-${process.pid}-${randomUUID()}.tmp`)
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 })
    await chmod(tmpPath, 0o600)
    await rename(tmpPath, targetPath)
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined)
    throw error
  }
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT"
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM indicates the process exists but is owned by a different user.
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function isDirectChildPath(dir: string, candidate: string): boolean {
  return dirname(resolve(candidate)) === resolve(dir)
}

async function listenOnUnixSocket(server: Server, socketPath: string): Promise<void> {
  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error) => {
      server.removeListener("listening", onListening)
      rejectListen(error)
    }
    const onListening = () => {
      server.removeListener("error", onError)
      resolveListen()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(socketPath)
  })
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return
  await new Promise<void>((resolveClose) => {
    server.close(() => resolveClose())
  })
}

function writeAck(socket: Socket, ack: { ok: boolean; wake_id?: string; error?: string }): void {
  if (socket.destroyed || !socket.writable) return
  socket.write(`${JSON.stringify(ack)}\n`)
}

/**
 * Start a local Unix-domain wake IPC server for an `aibr mcp serve` process.
 * Creates `<stateDir>/mcp-wake` (`0700`), binds `<id>.sock` (`0600`), and
 * atomically writes `<id>.json` (`0600`).
 */
export async function startWakeIpcServer(options: StartWakeIpcServerOptions): Promise<WakeIpcServerHandle> {
  const dir = wakeIpcDir(options.stateDir)
  await ensureWakeIpcDir(dir)

  const mcpInstanceId = randomUUID()
  const socketPath = join(dir, `${mcpInstanceId}.sock`)
  const registrationPath = join(dir, `${mcpInstanceId}.json`)
  const activeSockets = new Set<Socket>()

  const server = createServer((socket) => {
    activeSockets.add(socket)
    let buffered: Buffer<ArrayBufferLike> = Buffer.alloc(0)
    let lineQueue: Promise<void> = Promise.resolve()
    let rejectedOversized = false

    const handleLine = async (line: string): Promise<void> => {
      const trimmed = line.trim()
      if (trimmed === "") return

      let raw: unknown
      try {
        raw = JSON.parse(trimmed)
      } catch {
        writeAck(socket, { ok: false, error: "invalid json" })
        return
      }

      const parsed = wakeIpcEnvelopeSchema.safeParse(raw)
      if (!parsed.success) {
        const reason = parsed.error.issues[0]?.message ?? "invalid wake envelope"
        writeAck(socket, { ok: false, error: `invalid envelope: ${reason}` })
        return
      }

      try {
        await options.onWake(parsed.data)
        writeAck(socket, { ok: true, wake_id: parsed.data.wake_id })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        writeAck(socket, { ok: false, wake_id: parsed.data.wake_id, error: message })
      }
    }

    socket.on("data", (chunk: Buffer) => {
      if (rejectedOversized) return
      buffered = Buffer.concat([buffered, chunk])

      while (true) {
        const newlineIndex = buffered.indexOf(0x0a)
        if (newlineIndex === -1) {
          if (buffered.length > MAX_IPC_LINE_BYTES) {
            rejectedOversized = true
            buffered = Buffer.alloc(0)
            writeAck(socket, { ok: false, error: "payload too large" })
            socket.end()
          }
          return
        }

        const lineBytes = buffered.subarray(0, newlineIndex)
        buffered = buffered.subarray(newlineIndex + 1)

        if (lineBytes.length > MAX_IPC_LINE_BYTES) {
          rejectedOversized = true
          buffered = Buffer.alloc(0)
          writeAck(socket, { ok: false, error: "payload too large" })
          socket.end()
          return
        }

        const line = lineBytes.toString("utf8")
        lineQueue = lineQueue.then(() => handleLine(line), () => handleLine(line))
      }
    })

    socket.on("error", () => {
      // Ignore client disconnects so a dying sender cannot crash the MCP server.
    })

    socket.on("close", () => {
      activeSockets.delete(socket)
    })
  })

  try {
    await listenOnUnixSocket(server, socketPath)
    await chmod(socketPath, 0o600)

    const registration: WakeIpcRegistration = {
      mcp_instance_id: mcpInstanceId,
      pid: process.pid,
      ...(options.sessionId !== undefined && options.sessionId !== "" ? { session_id: options.sessionId } : {}),
      cwd: options.cwd ?? process.cwd(),
      socket_path: socketPath,
      registered_at: new Date().toISOString(),
    }

    await writeFileAtomic0600(registrationPath, `${JSON.stringify(registration, null, 2)}\n`)

    let closePromise: Promise<void> | undefined
    const close = (): Promise<void> => {
      if (closePromise !== undefined) return closePromise
      closePromise = (async () => {
        for (const socket of activeSockets) {
          socket.destroy()
        }
        activeSockets.clear()
        await closeServer(server)
        await unlink(socketPath).catch(() => undefined)
        await unlink(registrationPath).catch(() => undefined)
      })()
      return closePromise
    }

    return { registration, close }
  } catch (error) {
    for (const socket of activeSockets) {
      socket.destroy()
    }
    await closeServer(server).catch(() => undefined)
    await unlink(socketPath).catch(() => undefined)
    await unlink(registrationPath).catch(() => undefined)
    throw error
  }
}

/**
 * List live wake IPC registrations under `<stateDir>/mcp-wake`.
 * Verifies PID liveness and socket existence, pruning stale `.json` and `.sock`
 * entries safely.
 */
export async function listWakeIpcRegistrations(stateDir: string): Promise<WakeIpcRegistration[]> {
  const dir = wakeIpcDir(stateDir)
  try {
    await assertNotSymlinkDir(dir)
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }

  const live: WakeIpcRegistration[] = []
  for (const name of entries) {
    if (name.startsWith(".") || !name.endsWith(".json")) continue
    const jsonPath = join(dir, name)
    const fallbackSocketPath = join(dir, `${name.slice(0, -5)}.sock`)

    let jsonInfo
    try {
      jsonInfo = await lstat(jsonPath)
    } catch (error) {
      if (isEnoent(error)) continue
      continue
    }
    if (jsonInfo.isSymbolicLink() || !jsonInfo.isFile()) {
      await unlink(jsonPath).catch(() => undefined)
      await unlink(fallbackSocketPath).catch(() => undefined)
      continue
    }

    let parsed: WakeIpcRegistration | undefined
    try {
      const raw = await readFile(jsonPath, "utf8")
      const result = wakeIpcRegistrationSchema.safeParse(JSON.parse(raw))
      if (result.success) {
        parsed = result.data
      }
    } catch (error) {
      if (isEnoent(error)) continue
    }

    if (parsed === undefined) {
      await unlink(jsonPath).catch(() => undefined)
      await unlink(fallbackSocketPath).catch(() => undefined)
      continue
    }

    const alive = isProcessAlive(parsed.pid)
    let socketValid = false
    if (alive && isDirectChildPath(dir, parsed.socket_path)) {
      try {
        const info = await lstat(parsed.socket_path)
        socketValid = !info.isSymbolicLink() && info.isSocket()
      } catch {
        socketValid = false
      }
    }

    if (!alive || !socketValid) {
      await unlink(jsonPath).catch(() => undefined)
      await unlink(fallbackSocketPath).catch(() => undefined)
      if (isDirectChildPath(dir, parsed.socket_path) && parsed.socket_path !== fallbackSocketPath) {
        await unlink(parsed.socket_path).catch(() => undefined)
      }
      continue
    }

    live.push(parsed)
  }

  return live
}

/**
 * Send a single `WakeIpcEnvelope` over a registration's Unix domain socket and
 * wait for a JSON acknowledgement line.
 */
export async function sendWakeViaIpc(
  registration: WakeIpcRegistration,
  envelope: WakeIpcEnvelope,
  timeoutMs = DEFAULT_SEND_TIMEOUT_MS,
): Promise<WakeIpcSendResult> {
  try {
    const dirInfo = await lstat(dirname(registration.socket_path))
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      return { ok: false, error: "wake IPC directory must not be a symlink" }
    }
    const socketInfo = await lstat(registration.socket_path)
    if (socketInfo.isSymbolicLink() || !socketInfo.isSocket()) {
      return { ok: false, error: "wake IPC socket path must be a non-symlink Unix socket" }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `wake IPC socket unavailable: ${message}` }
  }

  return new Promise<WakeIpcSendResult>((resolveResult) => {
    const socket = createConnection(registration.socket_path)
    let settled = false
    let buffered: Buffer<ArrayBufferLike> = Buffer.alloc(0)

    const settle = (result: WakeIpcSendResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners()
      if (!socket.destroyed) socket.destroy()
      resolveResult(result)
    }

    const timer = setTimeout(() => {
      settle({ ok: false, error: `wake IPC timed out after ${timeoutMs}ms` })
    }, timeoutMs)
    timer.unref?.()

    socket.on("connect", () => {
      const encoded = `${JSON.stringify(envelope)}\n`
      if (Buffer.byteLength(encoded, "utf8") > MAX_IPC_LINE_BYTES) {
        settle({ ok: false, error: "payload too large" })
        return
      }
      socket.write(encoded)
    })

    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      const newlineIndex = buffered.indexOf(0x0a)
      if (newlineIndex === -1) {
        if (buffered.length > MAX_IPC_LINE_BYTES) {
          settle({ ok: false, error: "ack payload too large" })
        }
        return
      }

      const line = buffered.subarray(0, newlineIndex).toString("utf8").trim()
      try {
        const parsed = wakeIpcAckSchema.safeParse(JSON.parse(line))
        if (!parsed.success) {
          settle({ ok: false, error: "invalid ack payload" })
          return
        }
        if (parsed.data.ok) {
          settle({
            ok: true,
            ...(parsed.data.wake_id !== undefined ? { wake_id: parsed.data.wake_id } : {}),
          })
          return
        }
        settle({ ok: false, error: parsed.data.error ?? "wake rejected" })
      } catch {
        settle({ ok: false, error: "invalid ack json" })
      }
    })

    socket.on("error", (error: Error) => {
      settle({ ok: false, error: error.message || "wake IPC socket error" })
    })

    socket.on("close", () => {
      settle({ ok: false, error: "wake IPC socket closed before ack" })
    })
  })
}
