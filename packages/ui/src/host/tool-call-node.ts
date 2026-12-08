/** @module host/tool-call-node */

import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  ConversationLocation,
  ConversationMatch,
  ConversationNodeContext,
  ConversationNodeDefinition,
  ConversationViewNode,
  StartedToolCall,
  ToolCallBlock,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ExternalToolCallRecord, ExternalToolDiff } from './tool-call-record'

export type {
  ExternalToolCallRecord,
  ExternalToolDiff,
  ExternalToolKind,
  ExternalToolLocation,
  ExternalToolStatus,
} from './tool-call-record'

export interface HostToolCallDefinitionOptions {
  readonly kind: string
  readonly matchRecord: (event: SessionEventLike) => ExternalToolCallRecord | undefined
}

/** One aggregated call: the latest record plus the event window that carries it. */
export interface HostToolCallProjection {
  readonly record: ExternalToolCallRecord
  readonly turn: number
  readonly step: number
  readonly startSeq: number
  readonly startTime: number
  readonly lastSeq: number
  readonly lastTime: number
  readonly closed: boolean
}

export interface HostToolCallState {
  readonly record: ExternalToolCallRecord
  readonly startSeq: number
  readonly startTime: number
  readonly lastSeq: number
  readonly lastTime: number
}

interface NormalizedCall {
  readonly name: string
  readonly argsRaw: string
  readonly diffs?: readonly ExternalToolDiff[]
  readonly cwd?: string
}

type HostToolCallViewNode = ConversationViewNode & {
  readonly kind: 'tool-call'
  readonly target: 'chat'
  readonly anchorSeq: number
  readonly location: ConversationLocation
  readonly visibility: 'visible'
  readonly data: { readonly root: ToolCallBlock }
}

const COMMAND_KEYS = ['command', 'CommandLine', 'commandLine', 'cmd', 'Command', 'shellCommand']
const WORKDIR_KEYS = ['workdir', 'cwd', 'Cwd', 'workdirPath', 'workingDirectory']
const DESCRIPTION_KEYS = ['description', 'toolSummary', 'summary']
const QUERY_KEYS = ['query', 'pattern', 'Query', 'Pattern', 'searchTerm', 'SearchTerm']
const OFFSET_KEYS = ['offset', 'start_line', 'StartLine', 'startLine']
const END_KEYS = ['end_line', 'EndLine', 'endLine']
const LIMIT_KEYS = ['limit', 'Limit', 'line_count', 'lineCount']
const QUOTED = /['"`]([^'"`\n]{1,200})['"`]/u

function nonEmpty(...values: readonly (string | undefined)[]): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim()
    if (trimmed !== undefined && trimmed !== '') return trimmed
  }
  return undefined
}

function json(value: Record<string, unknown>): string {
  return JSON.stringify(value)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsedRawInput(record: ExternalToolCallRecord): Record<string, unknown> | undefined {
  const raw = record.rawInput?.trim()
  if (raw === undefined || raw === '') return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return isPlainObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function pickString(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(path)
}

function firstPath(record: ExternalToolCallRecord): string | undefined {
  return nonEmpty(record.diffs?.[0]?.path, record.locations?.[0]?.path)
}

function commandOf(
  record: ExternalToolCallRecord,
  args: Record<string, unknown> | undefined,
): string | undefined {
  return nonEmpty(record.command, args === undefined ? undefined : pickString(args, COMMAND_KEYS))
}

function workdirOf(
  record: ExternalToolCallRecord,
  args: Record<string, unknown> | undefined,
): string | undefined {
  return nonEmpty(record.workdir, args === undefined ? undefined : pickString(args, WORKDIR_KEYS))
}

function readWindow(args: Record<string, unknown> | undefined): Record<string, number> {
  if (args === undefined) return {}
  const offset = positiveInteger(
    OFFSET_KEYS.map((key) => args[key]).find((value) => value !== undefined),
  )
  const end = positiveInteger(END_KEYS.map((key) => args[key]).find((value) => value !== undefined))
  const declared = positiveInteger(
    LIMIT_KEYS.map((key) => args[key]).find((value) => value !== undefined),
  )
  if (declared !== undefined)
    return { ...(offset === undefined ? {} : { offset }), limit: declared }
  if (offset !== undefined && end !== undefined && end >= offset)
    return { offset, limit: end - offset + 1 }
  return offset === undefined ? {} : { offset }
}

function searchPattern(record: ExternalToolCallRecord): string | undefined {
  const args = parsedRawInput(record)
  const direct = args === undefined ? undefined : pickString(args, QUERY_KEYS)
  if (direct !== undefined) return direct
  const quoted = QUOTED.exec(record.title ?? '')
  return nonEmpty(quoted?.[1])
}

function normalizeCall(record: ExternalToolCallRecord): NormalizedCall {
  const args = parsedRawInput(record)
  const command = commandOf(record, args)
  const path = firstPath(record)
  if (record.kind === 'execute' && command !== undefined) {
    const workdir = workdirOf(record, args)
    const declared = args === undefined ? undefined : pickString(args, DESCRIPTION_KEYS)
    const label = nonEmpty(record.description, declared, record.title) ?? command
    const description = record.approval === undefined ? label : `${label} · ${record.approval}`
    const cwd = workdir !== undefined && isAbsolutePath(workdir) ? workdir : undefined
    return {
      name: 'bash',
      argsRaw: json({ command, description, ...(workdir === undefined ? {} : { workdir }) }),
      ...(cwd === undefined ? {} : { cwd }),
    }
  }
  if ((record.diffs !== undefined || record.kind === 'edit') && path !== undefined) {
    return {
      name: 'edit',
      argsRaw: json({ file_path: path }),
      ...(record.diffs === undefined ? {} : { diffs: record.diffs }),
    }
  }
  if (record.kind === 'read' && path !== undefined) {
    return { name: 'read', argsRaw: json({ file_path: path, ...readWindow(args) }) }
  }
  if (record.kind === 'search') {
    const pattern = searchPattern(record)
    if (pattern !== undefined) return { name: 'grep', argsRaw: json({ pattern }) }
  }
  return {
    name: nonEmpty(record.name, record.title, record.kind) ?? 'tool',
    argsRaw:
      record.rawInput?.trim() === undefined || record.rawInput.trim() === ''
        ? '{}'
        : record.rawInput,
  }
}

function isSettled(record: ExternalToolCallRecord): boolean {
  return record.status === 'completed' || record.status === 'failed'
}

function approvalBlock(projection: HostToolCallProjection): ToolCallBlock {
  const { record } = projection
  const approval = record.approval ?? 'approval'
  const name = record.name ?? 'approval'
  const argsRaw = json({
    ...(record.command === undefined ? {} : { command: record.command }),
    approval,
  })
  return {
    kind: 'tool-result',
    seq: projection.lastSeq,
    time: projection.lastTime,
    callId: record.toolCallId,
    name,
    args: PartialArguments.fromText(argsRaw),
    call: { name, argsRaw },
    callTime: projection.startTime,
    content: [
      {
        type: 'text',
        text: record.command === undefined ? approval : `${approval} — ${record.command}`,
      },
    ],
    isError: false,
    subCalls: [],
  }
}

function metaOf(call: NormalizedCall): Record<string, unknown> | undefined {
  if (call.diffs === undefined && call.cwd === undefined) return undefined
  return {
    ...(call.diffs === undefined ? {} : { diffs: call.diffs }),
    ...(call.cwd === undefined ? {} : { cwd: call.cwd }),
  }
}

/**
 * Project one aggregated call into the stock Tool block the chat renders.
 * @param projection - merged record plus its event window and turn state.
 * @returns a running start block, the settled result block, or an approval-only marker row.
 */
export function buildHostToolCallBlock(projection: HostToolCallProjection): ToolCallBlock {
  const { record } = projection
  if (record.origin === 'approval') return approvalBlock(projection)
  const call = normalizeCall(record)
  const args = PartialArguments.fromText(call.argsRaw)
  const settled = isSettled(record)
  if (!settled && !projection.closed) {
    const running: StartedToolCall = {
      phase: 'start',
      callId: record.toolCallId,
      name: call.name,
      argsRaw: call.argsRaw,
      args,
      turn: projection.turn,
      step: projection.step,
      time: projection.startTime,
      subCalls: [],
    }
    return running
  }
  const interrupted = !settled
  const meta = metaOf(call)
  return {
    kind: 'tool-result',
    seq: projection.lastSeq,
    time: projection.lastTime,
    callId: record.toolCallId,
    name: call.name,
    args,
    call: { name: call.name, argsRaw: call.argsRaw },
    callTime: projection.startTime,
    content: [{ type: 'text', text: record.output ?? '' }],
    isError: interrupted || record.status === 'failed',
    ...(interrupted
      ? { error: { name: 'Interrupted', code: 'interrupted' } }
      : record.status === 'failed'
        ? { error: { name: 'AcpToolError', code: 'ACP_TOOL_FAILED' } }
        : {}),
    ...(meta === undefined ? {} : { meta }),
    subCalls: [],
  }
}

function turnStepOf(location: ConversationLocation): { turn: number; step: number } {
  if (location.kind === 'step') return { turn: location.turn.turn, step: location.step.step }
  if (location.kind === 'turn') return { turn: location.turn.turn, step: 0 }
  return { turn: 0, step: 0 }
}

function isClosed(location: ConversationLocation): boolean {
  if (location.kind === 'turn') return location.turn.status === 'closed'
  if (location.kind !== 'step') return false
  return location.turn.status === 'closed' || location.step.status === 'closed'
}

function mergeRecords(
  base: ExternalToolCallRecord,
  next: ExternalToolCallRecord,
): ExternalToolCallRecord {
  return {
    toolCallId: next.toolCallId,
    phase: next.phase,
    origin: base.origin === 'approval' && next.origin === 'approval' ? 'approval' : undefined,
    approval: next.approval ?? base.approval,
    name: next.name ?? base.name,
    kind: next.kind ?? base.kind,
    status: next.status ?? base.status,
    title: next.title ?? base.title,
    locations: next.locations ?? base.locations,
    command:
      next.origin === 'approval' ? (base.command ?? next.command) : (next.command ?? base.command),
    workdir: next.workdir ?? base.workdir,
    description: next.description ?? base.description,
    rawInput: next.rawInput ?? base.rawInput,
    output: next.output ?? base.output,
    diffs: next.diffs ?? base.diffs,
    truncated: next.truncated ?? base.truncated,
  }
}

/**
 * Build the Definition that renders one plugin record stream with the stock Tool Row.
 * @param options - registered Definition kind and the record extractor for a session event.
 * @returns a chat-targeted Definition whose node kind is `tool-call`.
 */
export function createHostToolCallDefinition(
  options: HostToolCallDefinitionOptions,
): ConversationNodeDefinition<HostToolCallState> {
  function stateOf(match: ConversationMatch): HostToolCallState {
    const record = options.matchRecord(match.event)
    if (record === undefined)
      throw new TypeError(`conversation Definition "${options.kind}" received an unmatched event`)
    return {
      record,
      startSeq: match.event.seq,
      startTime: match.event.time,
      lastSeq: match.event.seq,
      lastTime: match.event.time,
    }
  }

  return {
    kind: options.kind,
    target: 'chat',
    match(event) {
      const record = options.matchRecord(event)
      if (record === undefined) return null
      return { id: record.toolCallId, role: 'start' }
    },
    start(_context, match) {
      return stateOf(match)
    },
    update(context, match) {
      const next = options.matchRecord(match.event)
      if (next === undefined)
        throw new TypeError(`conversation Definition "${options.kind}" received an unmatched event`)
      return {
        record: mergeRecords(context.state.record, next),
        startSeq: context.state.startSeq,
        startTime: context.state.startTime,
        lastSeq: match.event.seq,
        lastTime: match.event.time,
      }
    },
    buildViewNode(context: ConversationNodeContext<HostToolCallState>) {
      const { state } = context
      if (state === undefined) return null
      const location: ConversationLocation = context.start?.location ??
        context.matches[0]?.location ?? { kind: 'unresolved' }
      const { turn, step } = turnStepOf(location)
      const node: HostToolCallViewNode = {
        key: context.key,
        kind: 'tool-call',
        id: context.id,
        target: 'chat',
        anchorSeq: state.startSeq,
        location,
        visibility: 'visible',
        data: {
          root: buildHostToolCallBlock({
            record: state.record,
            turn,
            step,
            startSeq: state.startSeq,
            startTime: state.startTime,
            lastSeq: state.lastSeq,
            lastTime: state.lastTime,
            closed: isClosed(location),
          }),
        },
      }
      return node
    },
  }
}
