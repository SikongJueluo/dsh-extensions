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

function builtinBackend(id: string): BuiltinBackend | undefined {
  return Object.hasOwn(builtins, id) ? builtins[id] : undefined
}

export interface AcpBackendStatus {
  readonly id: string
  readonly builtin: boolean
  readonly command: string
  readonly presetId: string
  readonly status: 'registered' | 'skipped' | 'disabled'
  readonly reason?: 'command_not_found_on_path'
}

export interface ResolvedBackend {
  readonly status: AcpBackendStatus
  readonly spec?: AcpBackendSpec
}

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

/**
 * Resolves every built-in and configured backend to the one status the plugin reports.
 * @param config - the plugin configuration.
 * @param available - PATH probe for a built-in command.
 * @returns one entry per backend; `spec` is present only for a registered backend.
 * @throws {Error} When a backend that would register names no executable.
 */
export function resolveBackends(
  config: Config,
  available: (command: string) => boolean = executableOnPath,
): ResolvedBackend[] {
  const ids = Object.keys(builtins)
  for (const id of Object.keys(config.backends)) if (!ids.includes(id)) ids.push(id)
  return ids.flatMap((id): ResolvedBackend[] => {
    const builtin = builtinBackend(id)
    const row = config.backends[id]
    const command = row?.command ?? builtin?.command
    const head = {
      id,
      builtin: builtin !== undefined,
      presetId: row?.presetId ?? builtin?.presetId ?? `acp-${id}`,
    }
    if (row?.enabled === false)
      return [{ status: { ...head, command: command ?? '', status: 'disabled' } }]
    if (row === undefined && builtin?.detect === true && !available(builtin.command))
      return [
        {
          status: {
            ...head,
            command: command ?? '',
            status: 'skipped',
            reason: 'command_not_found_on_path',
          },
        },
      ]
    if (command === undefined) throw new Error(`Missing executable for ACP backend ${id}`)
    return [
      {
        status: { ...head, command, status: 'registered' },
        spec: {
          ...row,
          id,
          displayName: row?.displayName ?? builtin?.displayName ?? id,
          command,
          args: row?.args ?? builtin?.args ?? [],
          presetId: head.presetId,
          ...(builtin ? { dialect: builtin.dialect } : {}),
        },
      },
    ]
  })
}

export function configuredBackends(
  config: Config,
  available: (command: string) => boolean = executableOnPath,
): AcpBackendSpec[] {
  return resolveBackends(config, available).flatMap(({ spec }) =>
    spec === undefined ? [] : [spec],
  )
}
