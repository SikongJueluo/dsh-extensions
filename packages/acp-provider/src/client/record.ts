/** @module acp-provider/client/record */

import type {
  ExternalToolCallRecord,
  ExternalToolDiff,
  ExternalToolLocation,
} from '@dsh-extensions/ui/host/tool-call-node'

const RECORD_TYPE = 'plugin:acp-provider/tool-call'
const KINDS = [
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'other',
] as const
const STATUSES = ['pending', 'in_progress', 'completed', 'failed'] as const

interface ToolCallEvent {
  readonly type: string
  readonly data: unknown
  readonly ignorable?: true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function takeString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function takeKind(value: unknown): ExternalToolCallRecord['kind'] {
  return KINDS.find((kind) => kind === value)
}

function takeStatus(value: unknown): ExternalToolCallRecord['status'] {
  return STATUSES.find((status) => status === value)
}

function takeLocations(value: unknown): readonly ExternalToolLocation[] | undefined {
  if (!Array.isArray(value)) return undefined
  const kept: ExternalToolLocation[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const path = takeString(entry.path)
    if (path === undefined || path === '') continue
    const line =
      typeof entry.line === 'number' && Number.isInteger(entry.line) && entry.line > 0
        ? entry.line
        : undefined
    kept.push({ path, ...(line === undefined ? {} : { line }) })
  }
  return kept.length === 0 ? undefined : kept
}

function takeDiffs(value: unknown): readonly ExternalToolDiff[] | undefined {
  if (!Array.isArray(value)) return undefined
  const kept: ExternalToolDiff[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const path = takeString(entry.path)
    const newText = takeString(entry.newText)
    const oldText = entry.oldText === null ? null : takeString(entry.oldText)
    if (path === undefined || path === '' || newText === undefined || oldText === undefined)
      continue
    kept.push({ path, oldText, newText })
  }
  return kept.length === 0 ? undefined : kept
}

/**
 * Narrow one plugin event into the record the shared projection layer consumes.
 * @param event - client session event to inspect.
 * @returns the record for this plugin's events, otherwise undefined.
 */
export function acpToolCallRecord(event: ToolCallEvent): ExternalToolCallRecord | undefined {
  if (event.ignorable !== true || event.type !== RECORD_TYPE) return undefined
  const data: unknown = event.data
  if (!isRecord(data)) return undefined
  const { toolCallId, phase } = data
  if (typeof toolCallId !== 'string' || toolCallId === '') return undefined
  if (phase !== 'start' && phase !== 'update') return undefined
  const name = takeString(data.name)
  const kind = takeKind(data.kind)
  const status = takeStatus(data.status)
  const title = takeString(data.title)
  const command = takeString(data.command)
  const workdir = takeString(data.workdir)
  const description = takeString(data.description)
  const rawInput = takeString(data.rawInput)
  const output = takeString(data.output)
  const locations = takeLocations(data.locations)
  const diffs = takeDiffs(data.diffs)
  return {
    toolCallId,
    phase,
    ...(name === undefined ? {} : { name }),
    ...(kind === undefined ? {} : { kind }),
    ...(status === undefined ? {} : { status }),
    ...(title === undefined ? {} : { title }),
    ...(command === undefined ? {} : { command }),
    ...(workdir === undefined ? {} : { workdir }),
    ...(description === undefined ? {} : { description }),
    ...(rawInput === undefined ? {} : { rawInput }),
    ...(output === undefined ? {} : { output }),
    ...(locations === undefined ? {} : { locations }),
    ...(diffs === undefined ? {} : { diffs }),
    ...(data.truncated === true ? { truncated: true } : {}),
  }
}
