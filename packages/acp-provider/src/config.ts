import Schema from '@deepseek-ai/schemastery'
import { antigravityDialect } from './dialect.js'
import type {
  AcpBackendSpec,
  AcpCapabilitiesOverride,
  AcpSkillsConfig,
  AcpToolsConfig,
} from './types.js'

export interface BackendConfig {
  enabled?: boolean
  displayName?: string
  command?: string
  args?: string[]
  presetId?: string
  handoffDefaultPreset?: string
  systemPromptAppend?: string
  maxActiveSessions?: number
  idleShutdownMs?: number
  tools?: AcpToolsConfig
  skills?: AcpSkillsConfig
  capabilities?: AcpCapabilitiesOverride
}

export interface Config {
  backends: Record<string, BackendConfig>
}

export const Config = Schema.object({
  backends: Schema.dict(
    Schema.object({
      enabled: Schema.boolean().default(true),
      displayName: Schema.string(),
      command: Schema.string(),
      args: Schema.union([Schema.never(), Schema.array(Schema.string())]),
      presetId: Schema.string(),
      handoffDefaultPreset: Schema.string(),
      systemPromptAppend: Schema.string(),
      maxActiveSessions: Schema.natural().min(1).default(7),
      idleShutdownMs: Schema.natural().max(2147483647).default(600_000),
      tools: Schema.object({
        enabled: Schema.boolean().default(true),
        allow: Schema.union([Schema.never(), Schema.array(Schema.string())]),
        deny: Schema.array(Schema.string()),
        serverName: Schema.string().default('dsh'),
        warnTokenThreshold: Schema.natural().default(16_000),
      }),
      skills: Schema.object({
        enabled: Schema.boolean().default(true),
        customSkillDirs: Schema.union([Schema.never(), Schema.array(Schema.string())]),
      }),
      capabilities: Schema.object({
        image: Schema.boolean(),
      }),
    }),
  ).default({}),
})

export function configuredBackends(config: Config): AcpBackendSpec[] {
  const backends = { antigravity: {}, ...config.backends }
  return Object.entries<BackendConfig>(backends).flatMap(([id, row]) => {
    if (row.enabled === false) return []
    const builtin = id === 'antigravity'
    const command = row.command ?? (builtin ? 'agy' : undefined)
    if (!command) throw new Error(`Missing executable for ACP backend ${id}`)
    return [
      {
        ...row,
        id,
        displayName: row.displayName ?? (builtin ? 'Antigravity' : id),
        command,
        args: row.args ?? (builtin ? ['acp'] : []),
        presetId: row.presetId ?? (builtin ? 'acp' : `acp-${id}`),
        ...(builtin ? { dialect: antigravityDialect } : {}),
      },
    ]
  })
}
