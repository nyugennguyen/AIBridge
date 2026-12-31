
export type PermissionDecision = "reject" | "once" | "always"

export interface CreateSessionResult {
  id: string
}

export type SessionStatus = "idle" | "busy" | "retry" | "unknown"

export interface SessionStatusEvent {
  type: "session.status"
  properties: {
    sessionID: string
    status: { type: SessionStatus }
  }
}

export interface PermissionAskedEvent {
  type: "permission.asked"
  properties: {
    sessionID: string
    permissionID?: string
    id?: string
    permission: string
  }
}

export interface HeartbeatEvent {
  type: "server.heartbeat"
  properties?: Record<string, unknown>
}

export type OpencodeEvent = SessionStatusEvent | PermissionAskedEvent | HeartbeatEvent | { type: string; properties?: Record<string, unknown> }

export interface PermissionPolicy {
  /**
   * `operatorApproved` is true only when an operator approved this job on this
   * node (`aibr approve`, ADR 0013). It is never derived from the trigger's
   * caller-written `metadata.plan_status`.
   */
  decide(tool: string, operatorApproved: boolean, patterns?: readonly string[]): PermissionDecision
}

export interface OpencodePermissionRule {
  readonly permission: string
  readonly pattern: string
  readonly action: "allow" | "ask" | "deny"
}

export interface OpencodeCreateSessionOptions {
  readonly permission?: readonly OpencodePermissionRule[]
  readonly agent?: string
  readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
}

export interface OpencodeSessionUsage {
  readonly cost?: number
  readonly tokens?: { readonly input?: number; readonly output?: number; readonly reasoning?: number }
}

export interface OpencodeClient {
  health(): Promise<boolean>
  createSession(title: string, directory: string, options?: OpencodeCreateSessionOptions): Promise<CreateSessionResult>
  sendPromptAsync(sessionId: string, prompt: string, directory: string, policy?: OpencodePromptPolicy): Promise<void>
  subscribeEvents(directory: string): Promise<AsyncIterable<OpencodeEvent>>
  getSessionStatus(sessionId: string, directory?: string): Promise<SessionStatus>
  getSessionUsage?(sessionId: string, directory?: string): Promise<OpencodeSessionUsage | undefined>
  replyPermission(sessionId: string, permissionId: string, response: PermissionDecision, directory?: string): Promise<void>
  abortSession(sessionId: string, directory?: string): Promise<void>
}

export interface OpencodePromptPolicy {
  readonly system?: string
  readonly tools?: Readonly<Record<string, boolean>>
  readonly agent?: string
}

export interface PermissionPolicyConfig {
  default_response: PermissionDecision
  allow_tools: string[]
  require_plan_approval_for_tools: string[]
}
