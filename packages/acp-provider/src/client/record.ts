/** @module acp-provider/client/record */

import type {
  ExternalToolCallRecord,
  ExternalToolDiff,
  ExternalToolLocation,
} from '@dsh-extensions/ui/host/tool-call-node'

const TOOL_CALL_TYPE = 'plugin:acp-provider/tool-call'
const APPROVAL_TYPE = 'plugin:acp-provider/approval-decision'
const APPROVAL_ID_PREFIX = 'acp-approval:'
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
const APPROVAL_SOURCES = ['cmd-permit', 'auto-permit', 'workspace-write', 'safe-read'] as const
const APPROVAL_OUTCOMES = ['allowed', 'deferred', 'high-risk', 'container-guard'] as const
const APPROVAL_DETAIL_CHARS = 80

interface PluginRecordEvent {
  readonly type: string
  readonly seq: number
  readonly data: unknown
  readonly ignorable?: true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function known<T extends string>(values: readonly T[], value: unknown): T | undefined {
  return values.find((candidate) => candidate === value)
}

function takeString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** Collapse one label to a single trimmed line, dropping blank input. */
function oneLine(value: unknown): string | undefined {
  const flat = takeString(value)?.replaceAll(/\s+/gu, ' ').trim()
  return flat === undefined || flat === '' ? undefined : flat
}

/** Cut one label to the display budget, marking the cut with an ellipsis. */
function clipped(text: string): string {
  const chars = Array.from(text)
  if (chars.length <= APPROVAL_DETAIL_CHARS) return text
  return `${chars.slice(0, APPROVAL_DETAIL_CHARS - 1).join('')}…`
}

function takeKind(value: unknown): ExternalToolCallRecord['kind'] {
  return known(KINDS, value)
}

function takeStatus(value: unknown): ExternalToolCallRecord['status'] {
  return known(STATUSES, value)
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

/** Render the inline verdict marker a decided command row carries. */
function approvalMark(
  source: (typeof APPROVAL_SOURCES)[number],
  outcome: (typeof APPROVAL_OUTCOMES)[number],
  data: Record<string, unknown>,
): string {
  const head = `${source} `
  if (outcome === 'allowed') {
    const via = oneLine(data.via)
    return source === 'cmd-permit' && via !== undefined ? `${head}✓ (${via})` : `${head}✓`
  }
  if (outcome === 'deferred') {
    const detail = oneLine(data.reason) ?? oneLine(data.category)
    return detail === undefined ? `${head}✎ deferred` : `${head}✎ deferred: ${clipped(detail)}`
  }
  return `${head}⚠ ${outcome}`
}

function toolCallRecord(data: Record<string, unknown>): ExternalToolCallRecord | undefined {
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
    origin: 'tool-call',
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

function approvalRecord(
  event: PluginRecordEvent,
  data: Record<string, unknown>,
): ExternalToolCallRecord | undefined {
  const source = known(APPROVAL_SOURCES, data.source)
  const outcome = known(APPROVAL_OUTCOMES, data.outcome)
  if (source === undefined || outcome === undefined) return undefined
  const declaredId = takeString(data.toolCallId)
  const toolCallId =
    declaredId === undefined || declaredId === '' ? `${APPROVAL_ID_PREFIX}${event.seq}` : declaredId
  const command = takeString(data.command)
  return {
    toolCallId,
    phase: 'update',
    origin: 'approval',
    approval: approvalMark(source, outcome, data),
    ...(command === undefined ? {} : { command }),
  }
}

/**
 * Narrow one plugin event into the record the shared projection layer consumes.
 * @param event - client session event to inspect.
 * @returns the record for this plugin's events, otherwise undefined.
 */
export function acpToolCallRecord(event: PluginRecordEvent): ExternalToolCallRecord | undefined {
  if (event.ignorable !== true) return undefined
  if (event.type !== TOOL_CALL_TYPE && event.type !== APPROVAL_TYPE) return undefined
  const data: unknown = event.data
  if (!isRecord(data)) return undefined
  return event.type === APPROVAL_TYPE ? approvalRecord(event, data) : toolCallRecord(data)
}
