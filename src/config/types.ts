import type { z } from "zod"
import type {
  authModeSchema,
  agentConfigSchema,
  allowedSourceSchema,
  bridgeConfigSchema,
  bridgeRuntimeKindSchema,
  capabilityProfileSchema,
  claudeCapabilitySectionSchema,
  claudeConfigSchema,
  claudeSettingSourceSchema,
  codexCapabilitySectionSchema,
  jobHandoffPayloadSchema,
  jobPushEventKindSchema,
  jobStatusEventSchema,
  jobStatusSchema,
  nodeRoleSchema,
  opencodeCapabilitySectionSchema,
  opencodePermissionRuleSchema,
  orchestratorKindSchema,
  planMetadataSchema,
  projectConfigSchema,
  projectOrchestratorSchema,
  projectRuntimeSchema,
  remoteDependencySchema,
  requestSigningModeSchema,
  repositoryConfigSchema,
  scriptResultSchema,
  reportCallbackSchema,
  runtimeConfigSchema,
  triggerRequestSchema,
  triggerResponseSchema,
} from "./schemas.js"

export type AgentConfig = z.infer<typeof agentConfigSchema>
export type AllowedSource = z.infer<typeof allowedSourceSchema>
export type AuthMode = z.infer<typeof authModeSchema>
export type BridgeConfig = z.infer<typeof bridgeConfigSchema>
export type BridgeRuntimeKind = z.infer<typeof bridgeRuntimeKindSchema>
export type CapabilityProfile = z.infer<typeof capabilityProfileSchema>
export type ClaudeCapabilitySection = z.infer<typeof claudeCapabilitySectionSchema>
export type ClaudeConfig = z.infer<typeof claudeConfigSchema>
export type ClaudeSettingSource = z.infer<typeof claudeSettingSourceSchema>
export type CodexCapabilitySection = z.infer<typeof codexCapabilitySectionSchema>
export type JobHandoffPayload = z.infer<typeof jobHandoffPayloadSchema>
export type JobPushEventKind = z.infer<typeof jobPushEventKindSchema>
export type JobStatusEvent = z.infer<typeof jobStatusEventSchema>
export type NodeRole = z.infer<typeof nodeRoleSchema>
export type OpencodeCapabilitySection = z.infer<typeof opencodeCapabilitySectionSchema>
export type OpencodePermissionRule = z.infer<typeof opencodePermissionRuleSchema>
export type OrchestratorKind = z.infer<typeof orchestratorKindSchema>
export type PlanMetadata = z.infer<typeof planMetadataSchema>
export type ProjectConfig = z.infer<typeof projectConfigSchema>
export type ProjectOrchestrator = z.infer<typeof projectOrchestratorSchema>
export type ProjectRuntime = z.infer<typeof projectRuntimeSchema>
export type RemoteDependency = z.infer<typeof remoteDependencySchema>
export type RequestSigningMode = z.infer<typeof requestSigningModeSchema>
export type RepositoryConfig = z.infer<typeof repositoryConfigSchema>
export type ScriptResult = z.infer<typeof scriptResultSchema>
export type ReportCallback = z.infer<typeof reportCallbackSchema>
export type ReportFinding = ReportCallback["findings"][number]
export type RuntimeConfig = z.infer<typeof runtimeConfigSchema>
export type TriggerRequest = z.infer<typeof triggerRequestSchema>
export type TriggerResponse = z.infer<typeof triggerResponseSchema>
