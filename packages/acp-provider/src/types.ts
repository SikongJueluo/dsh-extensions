import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ResolvedToolSet } from '@deepseek-ai/dsh-tools'

export interface AcpPromptCapabilities {
  readonly image?: boolean
  readonly embeddedContext?: boolean
}

export interface AcpCatalogModel {
  readonly id: string
  readonly name: string
  readonly efforts?: readonly { id: string; name: string }[]
  readonly defaultEffort?: string
}

export interface AcpCatalog {
  readonly models: readonly AcpCatalogModel[]
  readonly defaultModel?: string
  readonly defaultEffort?: string
  readonly contextWindow?: number
  readonly promptCapabilities?: AcpPromptCapabilities
}

export interface AcpPromptBlock {
  readonly type: 'text' | 'image' | 'resource_link'
  readonly [key: string]: unknown
}

export interface AcpToolsConfig {
  readonly enabled?: boolean
  readonly allow?: readonly string[]
  readonly deny?: readonly string[]
  readonly serverName?: string
  readonly warnTokenThreshold?: number
}

export interface AcpSkillsConfig {
  readonly enabled?: boolean
  readonly customSkillDirs?: readonly string[]
}

export interface AcpCapabilitiesOverride {
  readonly image?: boolean
}

export interface ExternalCommandApprovalEvidence {
  readonly kind: 'command'
  readonly command: string
  readonly workdir?: string
  readonly description?: string
  readonly sandboxPermissions: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly suppressNotice: true
}

export interface AcpCatalogProbe {
  setModel(modelId: string): Promise<unknown>
}

/** Approval verdict an external answerer reports back to this provider. */
export interface ExternalApprovalDecision {
  readonly source: 'cmd-permit' | 'auto-permit' | 'workspace-write' | 'safe-read'
  readonly outcome: 'allowed' | 'deferred' | 'high-risk' | 'container-guard'
  readonly via?: string
  readonly category?: string
  readonly reason?: string
}

export interface AcpDialect {
  readonly spawnArgs?: (
    baseArgs: readonly string[],
    systemPromptAppend?: string,
  ) => readonly string[]
  readonly modeFor?: (preset?: string) => string
  readonly sessionNewMeta?: (systemPromptAppend: string) => Record<string, unknown> | undefined
  readonly parseCatalog?: (
    sessionNewResult: unknown,
    probe?: AcpCatalogProbe,
  ) => AcpCatalog | Promise<AcpCatalog>
  readonly extractApproval?: (params: unknown) => ExternalCommandApprovalEvidence | undefined
  readonly toolName?: (wire: Record<string, unknown>) => string | undefined
}

export interface AcpBackendSpec {
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly args: readonly string[]
  readonly presetId?: string
  readonly handoffDefaultPreset?: string
  readonly systemPromptAppend?: string
  readonly maxActiveSessions?: number
  readonly idleShutdownMs?: number
  readonly dialect?: AcpDialect
  readonly tools?: AcpToolsConfig
  readonly skills?: AcpSkillsConfig
  readonly capabilities?: AcpCapabilitiesOverride
}

export interface SessionMapping {
  backendId: string
  acpSessionId: string
  cwd: string
  updatedAt: number
}

export interface MappingStore {
  get(backendId: string, sessionId: string): Promise<SessionMapping | undefined>
  put(sessionId: string, value: SessionMapping): Promise<void>
}

export interface AcpTurn {
  sessionId: string
  cwd: string
  mode: string
  model: string
  effort?: string
  prompt: readonly AcpPromptBlock[]
  agent: Agent
  signal: AbortSignal
  toolSet?: ResolvedToolSet
}

export interface ActivePrompt {
  turn: AcpTurn
  update(update: unknown): void
  abort: AbortController
  toolsSettled: Promise<void>
}
