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
}

export interface AcpDialect {
  readonly sessionNewMeta?: (systemPromptAppend: string) => Record<string, unknown> | undefined
  readonly parseCatalog?: (sessionNewResult: unknown) => AcpCatalog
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

export type AcpMode = 'plan' | 'default' | 'auto'

export interface AcpTurn {
  sessionId: string
  cwd: string
  mode: AcpMode
  model: string
  effort?: string
  text: string
  signal?: AbortSignal
}
