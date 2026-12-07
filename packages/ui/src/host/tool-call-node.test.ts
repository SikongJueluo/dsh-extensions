import { describe, expect, it } from 'vitest'
import type {
  ConversationLocation,
  ConversationMatch,
  ConversationNodeDefinition,
  ConversationViewNode,
  StartedToolCall,
  ToolCallBlock,
  ToolResultNode,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  buildHostToolCallBlock,
  createHostToolCallDefinition,
  type ExternalToolCallRecord,
  type HostToolCallProjection,
  type HostToolCallState,
} from './tool-call-node'

const RECORD_TYPE = 'plugin:acp-provider/tool-call'
const BASE_TIME = 1_766_000_000_000

function projection(
  record: ExternalToolCallRecord,
  overrides: Partial<HostToolCallProjection> = {},
): HostToolCallProjection {
  return {
    record,
    turn: 2,
    step: 1,
    startSeq: 10,
    startTime: BASE_TIME + 10,
    lastSeq: 12,
    lastTime: BASE_TIME + 12,
    closed: false,
    ...overrides,
  }
}

function requireSettled(block: ToolCallBlock): ToolResultNode {
  if ('kind' in block) return block
  throw new Error('expected a settled tool result')
}

function requireRunning(block: ToolCallBlock): StartedToolCall {
  if (!('kind' in block) && block.phase === 'start') return block
  throw new Error('expected a dispatched tool call')
}

type AnchoredNode = ConversationViewNode & { readonly anchorSeq?: number }

function requireNode(node: ConversationViewNode | null | undefined): AnchoredNode {
  if (node !== null && node !== undefined) return node
  throw new Error('expected a view node')
}

function argsOf(block: ToolCallBlock): Record<string, unknown> {
  const raw =
    'kind' in block ? block.call?.argsRaw : block.phase === 'start' ? block.argsRaw : undefined
  const parsed: unknown = JSON.parse(raw ?? '')
  if (typeof parsed !== 'object' || parsed === null) throw new Error('arguments are not an object')
  return parsed as Record<string, unknown>
}

function rootOf(node: ConversationViewNode): ToolCallBlock {
  return (node.data as { root: ToolCallBlock }).root
}

function stepLocation(status: 'open' | 'closed'): ConversationLocation {
  return {
    kind: 'step',
    turn: { turn: 2, status, steps: [] },
    step: { turn: 2, step: 1, status },
  } as unknown as ConversationLocation
}

function matchOf(
  seq: number,
  record: ExternalToolCallRecord,
  location: ConversationLocation,
): ConversationMatch {
  return {
    event: { type: RECORD_TYPE, seq, time: BASE_TIME + seq, data: record, ignorable: true },
    role: 'start',
    location,
  } as unknown as ConversationMatch
}

function definition(): ConversationNodeDefinition<HostToolCallState> {
  return createHostToolCallDefinition({
    kind: 'acp-tool-call',
    matchRecord: (event) => {
      const wire = event as unknown as { type: string; data: unknown; ignorable?: true }
      return wire.type === RECORD_TYPE && wire.ignorable === true
        ? (wire.data as ExternalToolCallRecord)
        : undefined
    },
  })
}

function viewOf(
  records: readonly ExternalToolCallRecord[],
  status: 'open' | 'closed' = 'open',
): ConversationViewNode | null | undefined {
  const def = definition()
  const location = stepLocation(status)
  const matches = records.map((record, index) => matchOf(10 + index, record, location))
  const [first, ...rest] = matches
  if (first === undefined) return undefined
  const context = {
    key: 'acp-tool-call:id',
    kind: def.kind,
    id: 'id',
    matches,
    start: first,
    state: undefined,
    current: new Map(),
  }
  let state = def.start(context as never, first as never, { previous: () => undefined } as never)
  for (const match of rest) state = def.update({ ...context, state } as never, match)
  return def.buildViewNode?.({ ...context, state } as never)
}

const EXECUTE_START: ExternalToolCallRecord = {
  toolCallId: 'call-exec',
  phase: 'start',
  name: 'run_command',
  kind: 'execute',
  status: 'in_progress',
  title: 'Run ls',
  rawInput: JSON.stringify({ CommandLine: 'ls -la', Cwd: '/work/tree', toolSummary: 'List files' }),
}

const EXECUTE_DONE: ExternalToolCallRecord = {
  ...EXECUTE_START,
  phase: 'update',
  status: 'completed',
  output: 'total 4\n[exit code: 0]',
}

describe('buildHostToolCallBlock', () => {
  it('projects a running execute call into the terminal row', () => {
    const block = requireRunning(buildHostToolCallBlock(projection(EXECUTE_START)))
    expect(block.name).toBe('bash')
    expect(block.callId).toBe('call-exec')
    expect(block.turn).toBe(2)
    expect(block.step).toBe(1)
    expect(argsOf(block)).toEqual({
      command: 'ls -la',
      description: 'List files',
      workdir: '/work/tree',
    })
  })

  it('settles an execute call into one text block the terminal card accepts', () => {
    const block = requireSettled(buildHostToolCallBlock(projection(EXECUTE_DONE)))
    expect(block.name).toBe('bash')
    expect(block.isError).toBe(false)
    expect(block.content).toEqual([{ type: 'text', text: 'total 4\n[exit code: 0]' }])
    expect(block.call).toEqual({ name: 'bash', argsRaw: block.call?.argsRaw })
    expect(block.meta).toEqual({ cwd: '/work/tree' })
  })

  it('maps edit diffs into the diff card meta and the first path onto file_path', () => {
    const record: ExternalToolCallRecord = {
      toolCallId: 'call-edit',
      phase: 'update',
      kind: 'edit',
      status: 'completed',
      locations: [{ path: '/work/tree/a.ts' }],
      diffs: [{ path: '/work/tree/a.ts', oldText: 'before', newText: 'after' }],
    }
    const block = requireSettled(buildHostToolCallBlock(projection(record)))
    expect(block.name).toBe('edit')
    expect(argsOf(block)).toEqual({ file_path: '/work/tree/a.ts' })
    expect(block.meta).toEqual({
      diffs: [{ path: '/work/tree/a.ts', oldText: 'before', newText: 'after' }],
    })
  })

  it('maps a read location and its line window onto file_path', () => {
    const record: ExternalToolCallRecord = {
      toolCallId: 'call-read',
      phase: 'update',
      kind: 'read',
      status: 'completed',
      locations: [{ path: '/work/tree/package.json', line: 1 }],
      rawInput: JSON.stringify({ Path: '/work/tree/package.json', StartLine: 1, EndLine: 3 }),
    }
    const block = requireSettled(buildHostToolCallBlock(projection(record)))
    expect(block.name).toBe('read')
    expect(argsOf(block)).toEqual({ file_path: '/work/tree/package.json', offset: 1, limit: 3 })
  })

  it('maps a search query onto the grep row', () => {
    const record: ExternalToolCallRecord = {
      toolCallId: 'call-search',
      phase: 'start',
      kind: 'search',
      status: 'in_progress',
      title: 'Search the tree',
      rawInput: JSON.stringify({ query: 'dshx:mb-3' }),
    }
    const block = requireRunning(buildHostToolCallBlock(projection(record)))
    expect(block.name).toBe('grep')
    expect(argsOf(block)).toEqual({ pattern: 'dshx:mb-3' })
  })

  it('keeps an unknown tool name and its raw input for the generic row', () => {
    const record: ExternalToolCallRecord = {
      toolCallId: 'call-mcp',
      phase: 'update',
      name: 'mcp__fs__stat',
      kind: 'other',
      status: 'completed',
      rawInput: JSON.stringify({ path: '/work/tree/a.ts' }),
      output: 'size 12',
    }
    const block = requireSettled(buildHostToolCallBlock(projection(record)))
    expect(block.name).toBe('mcp__fs__stat')
    expect(argsOf(block)).toEqual({ path: '/work/tree/a.ts' })
  })

  it('settles a call that never reported a final status once its turn closes', () => {
    const block = requireSettled(
      buildHostToolCallBlock(projection(EXECUTE_START, { closed: true })),
    )
    expect(block.isError).toBe(true)
    expect(block.error).toEqual({ name: 'Interrupted', code: 'interrupted' })
  })

  it('marks a failed call as an error result', () => {
    const block = requireSettled(
      buildHostToolCallBlock(
        projection({ ...EXECUTE_START, phase: 'update', status: 'failed', output: 'boom' }),
      ),
    )
    expect(block.isError).toBe(true)
    expect(block.error).toEqual({ name: 'AcpToolError', code: 'ACP_TOOL_FAILED' })
  })
})

describe('createHostToolCallDefinition', () => {
  it('aggregates a start and its update into one chat node anchored at the first event', () => {
    const node = requireNode(viewOf([EXECUTE_START, EXECUTE_DONE]))
    expect(node.kind).toBe('tool-call')
    expect(node.target).toBe('chat')
    expect(node.anchorSeq).toBe(10)
    expect(requireSettled(rootOf(node)).name).toBe('bash')
  })

  it('builds the row when the window cut the start record away', () => {
    const node = requireNode(viewOf([{ ...EXECUTE_DONE, phase: 'update' }]))
    expect(node.anchorSeq).toBe(10)
    expect(requireSettled(rootOf(node)).isError).toBe(false)
  })

  it('publishes the running stage while the turn is open', () => {
    const node = requireNode(viewOf([EXECUTE_START]))
    expect(requireRunning(rootOf(node)).phase).toBe('start')
  })
})
