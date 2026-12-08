import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { antigravityDialect, qoderDialect } from './dialect.js'
import type {
  AcpBackendSpec,
  AcpCapabilitiesOverride,
  AcpDialect,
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

interface BuiltinBackend {
  readonly command: string
  readonly args: readonly string[]
  readonly displayName: string
  readonly presetId: string
  readonly dialect: AcpDialect
  readonly detect?: true
}

const builtins: Record<string, BuiltinBackend> = {
  antigravity: {
    command: 'agy',
    args: ['acp'],
    displayName: 'Antigravity',
    presetId: 'acp',
    dialect: antigravityDialect,
    detect: true,
  },
  qoder: {
    command: 'qodercli',
    args: ['--acp'],
    displayName: 'Qoder',
    presetId: 'acp-qoder',
    dialect: qoderDialect,
    detect: true,
  },
}

export const builtinBackendIds = Object.keys(builtins)

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function executableOnPath(command: string): boolean {
  if (command.includes('/')) return isExecutable(command)
  const path = process.env.PATH
  if (path === undefined) return false
  for (const entry of path.split(delimiter)) {
    if (isExecutable(join(entry === '' ? '.' : entry, command))) return true
  }
  return false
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

export function configuredBackends(
  config: Config,
  available: (command: string) => boolean = executableOnPath,
): AcpBackendSpec[] {
  const backends: Record<string, BackendConfig> = {}
  for (const [id, builtin] of Object.entries(builtins)) {
    const row = config.backends[id]
    if (row !== undefined) backends[id] = row
    else if (builtin.detect !== true || available(builtin.command)) backends[id] = {}
  }
  for (const [id, row] of Object.entries(config.backends)) backends[id] ??= row
  return Object.entries<BackendConfig>(backends).flatMap(([id, row]) => {
    if (row.enabled === false) return []
    const builtin = builtins[id]
    const command = row.command ?? builtin?.command
    if (!command) throw new Error(`Missing executable for ACP backend ${id}`)
    return [
      {
        ...row,
        id,
        displayName: row.displayName ?? builtin?.displayName ?? id,
        command,
        args: row.args ?? builtin?.args ?? [],
        presetId: row.presetId ?? builtin?.presetId ?? `acp-${id}`,
        ...(builtin ? { dialect: builtin.dialect } : {}),
      },
    ]
  })
}
