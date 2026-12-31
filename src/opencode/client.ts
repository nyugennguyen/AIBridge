import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import type { OpencodeClient as SdkOpencodeClient } from "@opencode-ai/sdk/v2"
import type {
  CreateSessionResult,
  OpencodeClient,
  OpencodeCreateSessionOptions,
  OpencodeEvent,
  OpencodePromptPolicy,
  OpencodeSessionUsage,
  PermissionDecision,
  SessionStatus,
} from "./types.js"

export interface SdkOpencodeClientOptions {
  baseUrl: string
  username: string
  password?: string
}

export class SdkOpencodeClientAdapter implements OpencodeClient {
  private readonly client: SdkOpencodeClient

  constructor(private readonly options: SdkOpencodeClientOptions) {
    this.client = createOpencodeClient({
      baseUrl: options.baseUrl,
      headers: this.headers(),
    })
  }

  async health(): Promise<boolean> {
    const response = await fetch(new URL("/global/health", this.options.baseUrl), { headers: this.headers() })
    return response.ok
  }

  async createSession(
    title: string,
    directory: string,
    options?: OpencodeCreateSessionOptions,
  ): Promise<CreateSessionResult> {
    const response = await this.client.session.create(
      {
        directory,
        title,
        ...(options?.permission !== undefined ? { permission: [...options.permission] as any } : {}),
        ...(options?.agent !== undefined ? { agent: options.agent } : {}),
        ...(options?.model !== undefined ? { model: options.model as any } : {}),
      } as any,
      { throwOnError: true },
    )
    const data = response.data as { id?: string; sessionID?: string }
    const id = data.id ?? data.sessionID
    if (!id) throw new Error("OpenCode session create response did not include an ID")
    return { id }
  }

  async sendPromptAsync(sessionId: string, prompt: string, directory: string, policy?: OpencodePromptPolicy): Promise<void> {
    await this.client.session.promptAsync(
      {
        sessionID: sessionId,
        directory,
        parts: [{ type: "text", text: prompt }],
        ...(policy?.system === undefined ? {} : { system: policy.system }),
        ...(policy?.tools === undefined ? {} : { tools: policy.tools }),
        ...(policy?.agent === undefined ? {} : { agent: policy.agent }),
      } as any,
      { throwOnError: true },
    )
  }

  async subscribeEvents(directory: string): Promise<AsyncIterable<OpencodeEvent>> {
    const data = await this.client.event.subscribe({ directory }, { throwOnError: true })
    if (isAsyncIterable(data.stream)) return data.stream
    throw new Error("OpenCode event subscription did not return a stream")
  }

  async getSessionStatus(sessionId: string, directory?: string): Promise<SessionStatus> {
    try {
      const statusRes = await (
        this.client.session as unknown as {
          status?: (params?: { directory?: string }) => Promise<{ data?: Record<string, { type?: SessionStatus }> }>
        }
      ).status?.(directory !== undefined ? { directory } : undefined)
      if (statusRes?.data !== undefined) {
        const state = statusRes.data[sessionId]
        return state?.type ?? "unknown"
      }
    } catch {
      // fallback to session.get
    }
    const response = await this.client.session.get(
      { sessionID: sessionId, ...(directory !== undefined ? { directory } : {}) },
      { throwOnError: true },
    )
    const data = response.data as { status?: { type?: SessionStatus } }
    return data.status?.type ?? "unknown"
  }

  async getSessionUsage(sessionId: string, directory?: string): Promise<OpencodeSessionUsage | undefined> {
    try {
      const response = await this.client.session.get(
        { sessionID: sessionId, ...(directory !== undefined ? { directory } : {}) },
        { throwOnError: true },
      )
      const data = response.data as {
        cost?: unknown
        tokens?: { input?: unknown; output?: unknown; reasoning?: unknown }
      } | undefined
      if (!data) return undefined
      const cost = typeof data.cost === "number" ? data.cost : undefined
      const tokens =
        data.tokens && typeof data.tokens === "object"
          ? {
              ...(typeof data.tokens.input === "number" ? { input: data.tokens.input } : {}),
              ...(typeof data.tokens.output === "number" ? { output: data.tokens.output } : {}),
              ...(typeof data.tokens.reasoning === "number" ? { reasoning: data.tokens.reasoning } : {}),
            }
          : undefined
      if (cost === undefined && (tokens === undefined || Object.keys(tokens).length === 0)) return undefined
      return {
        ...(cost !== undefined ? { cost } : {}),
        ...(tokens !== undefined && Object.keys(tokens).length > 0 ? { tokens } : {}),
      }
    } catch {
      return undefined
    }
  }

  async replyPermission(
    _sessionId: string,
    permissionId: string,
    response: PermissionDecision,
    directory?: string,
  ): Promise<void> {
    await this.client.permission.reply(
      { requestID: permissionId, reply: response, ...(directory !== undefined ? { directory } : {}) },
      { throwOnError: true },
    )
  }

  async abortSession(sessionId: string, directory?: string): Promise<void> {
    await this.client.session.abort(
      { sessionID: sessionId, ...(directory !== undefined ? { directory } : {}) },
      { throwOnError: true },
    )
  }

  private headers(): HeadersInit | undefined {
    return this.options.password ? { Authorization: basicAuth(this.options.username, this.options.password) } : undefined
  }
}

export function passwordFromEnv(name: string): string | undefined {
  return process.env[name]
}

function basicAuth(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
}

function isAsyncIterable(value: unknown): value is AsyncIterable<OpencodeEvent> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value
}
