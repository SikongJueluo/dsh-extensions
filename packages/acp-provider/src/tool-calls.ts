/** @module acp-provider/tool-calls */

import type { Session } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import { z } from 'zod'

const RECORD_TYPE = 'plugin:acp-provider/tool-call'
const MAX_TEXT_BYTES = 16 * 1024

const kindWire = z.enum([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'other',
])
const statusWire = z.enum(['pending', 'in_progress', 'completed', 'failed'])
const locationWire = z.looseObject({
  path: z.string(),
  line: z.number().int().positive().nullish(),
})
const diffWire = z.object({
  path: z.string(),
  oldText: z.string().nullable(),
  newText: z.string(),
})
const textEntryWire = z.looseObject({
  type: z.literal('content'),
  content: z.looseObject({ type: z.literal('text'), text: z.string().nullish() }),
})
const diffEntryWire = z.looseObject({
  type: z.literal('diff'),
  path: z.string(),
  oldText: z.string().nullish(),
  newText: z.string().nullish(),
})
const updateWire = z.looseObject({
  sessionUpdate: z.enum(['tool_call', 'tool_call_update']),
  toolCallId: z.string().min(1),
  name: z.string().nullish(),
  kind: kindWire.nullish(),
  status: statusWire.nullish(),
  title: z.string().nullish(),
  locations: z.array(locationWire).nullish(),
  rawInput: z.unknown().optional(),
  args: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
  content: z.array(z.union([textEntryWire, diffEntryWire])).nullish(),
})

type AcpToolCallDiff = z.infer<typeof diffWire>
type AcpToolCallKind = z.infer<typeof kindWire>

/** Bounded ACP tool call projection that the web half renders as native Tool rows. */
interface AcpToolCallRecord {
  readonly toolCallId: string
  readonly phase: 'start' | 'update'
  readonly name?: string
  readonly kind?: AcpToolCallKind
  readonly status?: 'pending' | 'in_progress' | 'completed' | 'failed'
  readonly title?: string
  readonly locations?: readonly { readonly path: string; readonly line?: number }[]
  readonly command?: string
  readonly workdir?: string
  readonly description?: string
  readonly rawInput?: string
  readonly output?: string
  readonly diffs?: readonly AcpToolCallDiff[]
  readonly truncated?: boolean
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:acp-provider/tool-call': AcpToolCallRecord
  }
}

interface BoundedText {
  readonly text: string
  readonly truncated: boolean
}

/**
 * Bound text to a UTF-8 byte budget without keeping a split code point.
 * @param text - candidate text.
 * @param limit - byte budget.
 * @returns the retained text and whether anything was dropped.
 */
function truncateText(text: string, limit = MAX_TEXT_BYTES): BoundedText {
  const bytes = Buffer.from(text)
  if (bytes.byteLength <= limit) return { text, truncated: false }
  const cut = bytes.subarray(0, limit).toString('utf8')
  return {
    text: cut.endsWith('\uFFFD') ? cut.slice(0, -1) : cut,
    truncated: true,
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pickText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (!isPlainObject(value)) return undefined
  for (const key of ['output', 'stdout', 'text', 'content']) {
    const inner = value[key]
    if (typeof inner === 'string') return inner
  }
  return JSON.stringify(value)
}

function rawText(value: unknown): string | undefined {
  if (value === undefined) return undefined
  const text = pickText(value)
  return text === undefined || text.trim() === '' ? undefined : text
}

function serializedInput(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value.trim() === '' ? undefined : value
  return JSON.stringify(value)
}

function inputField(
  input: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (input === undefined) return undefined
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

function rawInputObject(value: unknown): Record<string, unknown> | undefined {
  return isPlainObject(value) ? value : undefined
}

function commandFields(input: Record<string, unknown> | undefined) {
  return {
    command: inputField(input, ['command', 'CommandLine', 'commandLine', 'cmd', 'shellCommand']),
    workdir: inputField(input, ['workdir', 'cwd', 'Cwd', 'workingDirectory']),
    description: inputField(input, ['description', 'toolSummary', 'summary']),
  }
}

interface JournaledLocation {
  readonly path: string
  readonly line?: number
}

function journaledLocations(
  value: readonly z.infer<typeof locationWire>[] | null | undefined,
): JournaledLocation[] {
  const kept: JournaledLocation[] = []
  for (const location of value ?? []) {
    if (location.path === '') continue
    const line = location.line ?? undefined
    kept.push(line === undefined ? { path: location.path } : { path: location.path, line })
  }
  return kept
}

function contentFields(update: z.infer<typeof updateWire>) {
  const texts: string[] = []
  const diffs: AcpToolCallDiff[] = []
  for (const entry of update.content ?? []) {
    if (entry.type === 'content') {
      const text = entry.content.text
      if (typeof text === 'string' && text !== '') texts.push(text)
      continue
    }
    diffs.push({ path: entry.path, oldText: entry.oldText ?? null, newText: entry.newText ?? '' })
  }
  return { texts, diffs }
}

/**
 * Journal ACP tool updates for one prompt into ignorable session records.
 * Repeated heartbeats without a visible change are dropped, and every text
 * field is byte-bounded before it reaches the session log.
 */
export class AcpToolCallJournal {
  private readonly written = new Map<string, AcpToolCallRecord>()

  constructor(
    private readonly session: Session,
    private readonly toolName?: (wire: Record<string, unknown>) => string | undefined,
  ) {}

  observe(wire: unknown): void {
    const parsed = updateWire.safeParse(wire)
    if (!parsed.success) return
    const fallback = parsed.data.name ? undefined : this.fallbackName(wire)
    const record = recordOf(parsed.data, fallback)
    const previous = this.written.get(record.toolCallId)
    const merged = previous === undefined ? record : mergeRecord(previous, record)
    if (previous !== undefined && snapshotKey(previous) === snapshotKey(merged)) return
    appendPluginRecord(this.session, RECORD_TYPE, merged)
    this.written.set(merged.toolCallId, merged)
  }

  private fallbackName(wire: unknown): string | undefined {
    if (!isPlainObject(wire)) return undefined
    const name = this.toolName?.(wire)
    return name === undefined || name.trim() === '' ? undefined : name
  }
}

function recordOf(update: z.infer<typeof updateWire>, fallbackName?: string): AcpToolCallRecord {
  const name = update.name ?? fallbackName
  const input = rawInputObject(update.rawInput) ?? rawInputObject(update.args)
  const { command, workdir, description } = commandFields(input)
  const fields = contentFields(update)
  const texts = fields.texts
  const diffs = fields.diffs.filter((diff) => diff.path !== '')
  const locations = journaledLocations(update.locations)
  const rawInput = serializedInput(update.rawInput ?? update.args)
  const rawOutput = texts.length > 0 ? texts.join('\n') : rawText(update.rawOutput)
  const boundedInput = rawInput === undefined ? undefined : truncateText(rawInput)
  const boundedOutput = rawOutput === undefined ? undefined : truncateText(rawOutput)
  const boundedDiffs = diffs.map((diff) => ({
    path: diff.path,
    oldText: diff.oldText === null ? null : truncateText(diff.oldText),
    newText: truncateText(diff.newText),
  }))
  const cut =
    boundedInput?.truncated === true ||
    boundedOutput?.truncated === true ||
    boundedDiffs.some((diff) => diff.oldText?.truncated === true || diff.newText.truncated)
  return {
    toolCallId: update.toolCallId,
    phase: update.sessionUpdate === 'tool_call' ? 'start' : 'update',
    ...(name ? { name } : {}),
    ...(update.kind ? { kind: update.kind } : {}),
    ...(update.status ? { status: update.status } : {}),
    ...(update.title ? { title: update.title } : {}),
    ...(locations.length === 0 ? {} : { locations }),
    ...(command === undefined ? {} : { command }),
    ...(workdir === undefined ? {} : { workdir }),
    ...(description === undefined ? {} : { description }),
    ...(boundedInput === undefined ? {} : { rawInput: boundedInput.text }),
    ...(boundedOutput === undefined ? {} : { output: boundedOutput.text }),
    ...(boundedDiffs.length === 0
      ? {}
      : {
          diffs: boundedDiffs.map((diff) => ({
            path: diff.path,
            oldText: diff.oldText === null ? null : diff.oldText.text,
            newText: diff.newText.text,
          })),
        }),
    ...(cut ? { truncated: true } : {}),
  }
}

function mergeRecord(base: AcpToolCallRecord, next: AcpToolCallRecord): AcpToolCallRecord {
  const name = next.name ?? base.name
  const kind = next.kind ?? base.kind
  const status = next.status ?? base.status
  const title = next.title ?? base.title
  const locations = next.locations ?? base.locations
  const command = next.command ?? base.command
  const workdir = next.workdir ?? base.workdir
  const description = next.description ?? base.description
  const rawInput = next.rawInput ?? base.rawInput
  const output = next.output ?? base.output
  const diffs = next.diffs ?? base.diffs
  const truncated = next.truncated ?? base.truncated
  return {
    toolCallId: next.toolCallId,
    phase: next.phase,
    ...(name === undefined ? {} : { name }),
    ...(kind === undefined ? {} : { kind }),
    ...(status === undefined ? {} : { status }),
    ...(title === undefined ? {} : { title }),
    ...(locations === undefined ? {} : { locations }),
    ...(command === undefined ? {} : { command }),
    ...(workdir === undefined ? {} : { workdir }),
    ...(description === undefined ? {} : { description }),
    ...(rawInput === undefined ? {} : { rawInput }),
    ...(output === undefined ? {} : { output }),
    ...(diffs === undefined ? {} : { diffs }),
    ...(truncated === undefined ? {} : { truncated }),
  }
}

function snapshotKey(record: AcpToolCallRecord): string {
  return JSON.stringify([
    record.name,
    record.kind,
    record.status,
    record.title,
    record.locations,
    record.command,
    record.workdir,
    record.description,
    record.rawInput,
    record.output,
    record.diffs,
    record.truncated,
  ])
}
