/**
 * Session-tree blackboard storage: one Markdown file per root session, all reads
 * and writes serialized through a single promise queue, plus per-agent read
 * watermarks that drive the piggybacked hints.
 * @module dsh-blackboard/service
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-subagent'
import {
  BOARD_KINDS,
  DEFAULT_KIND,
  DEFAULT_SCOPE,
  type BoardAgent,
  type BoardConfig,
  type BoardEntry,
  type BoardSnapshot,
  type BoardTree,
  type BoardWriteRequest,
  type BoardWriteResult,
} from './types.js'

const KEY_LIMIT = 80

const ENTRY_MARKER = '## board-entry'

const VERSION_HEADER = /^<!-- board version: (?<version>\d+) -->$/u

const FIELD_LINE = /^(?<name>key|kind|scope|author|version|summary):\s?(?<value>.*)$/u

const BLOCK_SEPARATOR = '\n\n'

/** What one agent has already been shown of one board. */
interface SeenState {
  readonly version: number
  readonly entries: ReadonlyMap<string, number>
}

/** List the entries written or overwritten since the given watermark. */
function countChanges(snapshot: BoardSnapshot, seen: SeenState | undefined): BoardEntry[] {
  if (seen === undefined) return [...snapshot.entries]
  return snapshot.entries.filter((entry) => entry.version > (seen.entries.get(entry.key) ?? 0))
}

/** Detect the only recoverable read failure: a board that was never written. */
function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'ENOENT'
  )
}

/** Render one snapshot in the on-disk Markdown form. */
function serializeBoard(snapshot: BoardSnapshot): string {
  const blocks = snapshot.entries.map((entry) =>
    [
      ENTRY_MARKER,
      `key: ${entry.key}`,
      `kind: ${entry.kind}`,
      `scope: ${entry.scope}`,
      `author: ${entry.author}`,
      `version: ${entry.version}`,
      `summary: ${entry.summary}`,
    ].join('\n'),
  )
  return [
    [`<!-- board version: ${snapshot.version} -->`, ...blocks].join(BLOCK_SEPARATOR),
    '\n',
  ].join('')
}

/** Recover a snapshot from hand-editable Markdown, dropping blocks it cannot attribute. */
function parseBoard(text: string): BoardSnapshot {
  let version = 0
  let headParsed = false
  const entries: BoardEntry[] = []
  let fields: Map<string, string> | undefined
  let summaryLines: string[] = []
  const flush = (): void => {
    if (fields === undefined) return
    const key = fields.get('key')?.trim() ?? ''
    const kind = BOARD_KINDS.find((candidate) => candidate === fields?.get('kind'))
    const entryVersion = Number(fields.get('version') ?? '0')
    const summary = summaryLines.join(' ').replaceAll(/\s+/gu, ' ').trim()
    if (
      key === '' ||
      kind === undefined ||
      summary === '' ||
      !Number.isInteger(entryVersion) ||
      entryVersion <= 0
    )
      return
    const scope = fields.get('scope')?.trim() ?? ''
    const author = fields.get('author')?.trim() ?? ''
    entries.push({
      key,
      summary,
      kind,
      scope: scope === '' ? DEFAULT_SCOPE : scope,
      author: author === '' ? key.slice(0, 8) : author,
      version: entryVersion,
    })
  }
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trimEnd()
    if (!headParsed && line.trim() !== '') {
      headParsed = true
      const head = VERSION_HEADER.exec(line.trim())
      if (head?.groups?.version !== undefined) {
        version = Number(head.groups.version)
        continue
      }
    }
    if (line.trim() === ENTRY_MARKER) {
      flush()
      fields = new Map()
      summaryLines = []
      continue
    }
    if (fields === undefined) continue
    const field = FIELD_LINE.exec(line)
    if (field?.groups?.name !== undefined) {
      const value = field.groups.value ?? ''
      fields.set(field.groups.name, value)
      if (field.groups.name === 'summary') summaryLines = [value]
      continue
    }
    if (line.trim() !== '' && summaryLines.length > 0) summaryLines.push(line.trim())
  }
  flush()
  return { version, entries }
}

/** Reject a key the entry format cannot round-trip. */
function requireKey(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : ''
  if (key.length === 0 || key.length > KEY_LIMIT || key.includes('\r') || key.includes('\n')) {
    throw new Error(`INVALID_ARGS: key 需要 1-${KEY_LIMIT} 个字符，且不含换行`)
  }
  return key
}

/** Reject a summary outside the configured character budget. */
function requireSummary(value: unknown, limit: number): string {
  if (typeof value !== 'string') throw new TypeError('INVALID_ARGS: summary 必填')
  const summary = value.replaceAll(/\s+/gu, ' ').trim()
  if (summary.length === 0 || Array.from(summary).length > limit) {
    throw new Error(`INVALID_ARGS: summary 需要 1-${limit} 个字符`)
  }
  return summary
}

/** Reject a scope the entry format cannot round-trip. */
function requireScope(value: unknown): string {
  if (value === undefined) return DEFAULT_SCOPE
  if (typeof value !== 'string') throw new TypeError('INVALID_ARGS: scope 必须是字符串')
  const scope = value.replaceAll(/\s+/gu, ' ').trim()
  if (scope.length === 0) return DEFAULT_SCOPE
  return scope
}

/** Reject a kind outside the closed vocabulary. */
function requireKind(value: unknown): BoardEntry['kind'] {
  if (value === undefined) return DEFAULT_KIND
  const kind = BOARD_KINDS.find((candidate) => candidate === value)
  if (kind === undefined) throw new Error(`INVALID_ARGS: kind 只能是 ${BOARD_KINDS.join(' / ')}`)
  return kind
}

/** Session-tree-scoped board state for one loaded profile. */
export class BlackboardService {
  private readonly ctx: Context
  private readonly config: BoardConfig
  private queue: Promise<unknown> = Promise.resolve()
  private readonly seen = new Map<string, SeenState>()
  private readonly written = new Set<string>()
  private readonly reminded = new Set<string>()

  /**
   * @param ctx - Host context used for the agent and subagent registries.
   * @param config - Resolved plugin configuration.
   */
  constructor(ctx: Context, config: BoardConfig) {
    this.ctx = ctx
    this.config = config
  }

  /**
   * Write or overwrite one fact on the caller's board.
   * @param agent - Calling agent; its session tree selects the board.
   * @param request - Key, summary and optional kind and scope.
   * @returns The board version after the write plus overwrite and limit notices.
   * @throws {Error} When an argument fails validation.
   */
  async write(agent: BoardAgent, request: BoardWriteRequest): Promise<BoardWriteResult> {
    const key = requireKey(request.key)
    const summary = requireSummary(request.summary, this.config.summaryLimit)
    const kind = requireKind(request.kind)
    const scope = requireScope(request.scope)
    const author = this.authorOf(agent)
    const tree = this.treeOf(agent)
    return this.enqueue(async () => {
      const snapshot = await this.load(tree)
      const previous = snapshot.entries.find((entry) => entry.key === key)
      const entry: BoardEntry = {
        key,
        summary,
        kind,
        scope,
        author,
        version: (previous?.version ?? 0) + 1,
      }
      const entries =
        previous === undefined
          ? [...snapshot.entries, entry]
          : snapshot.entries.map((candidate) => (candidate.key === key ? entry : candidate))
      const next: BoardSnapshot = { version: snapshot.version + 1, entries }
      await this.save(tree, next)
      const overLimit = entries.length > this.config.maxEntries
      return {
        version: next.version,
        key,
        total: entries.length,
        ...(previous === undefined ? {} : { previousSummary: previous.summary }),
        ...(overLimit
          ? { notice: `[board] ${entries.length}/${this.config.maxEntries}，考虑覆写旧 key` }
          : {}),
      }
    })
  }

  /**
   * Read the whole board visible from the caller's session tree.
   * @param agent - Calling agent.
   * @returns The current snapshot; an unwritten board has version 0 and no entries.
   */
  async read(agent: BoardAgent): Promise<BoardSnapshot> {
    const tree = this.treeOf(agent)
    return this.enqueue(() => this.load(tree))
  }

  /**
   * Produce the hint appended to one tool result; it lists only changed entries.
   * @param agent - Agent whose read watermark advances.
   * @param toolName - Tool whose result is being decorated; non-injected tools return undefined.
   * @returns The hint block, or undefined when the tool is not injected or nothing changed.
   */
  async hints(agent: BoardAgent, toolName: string): Promise<string | undefined> {
    if (!this.config.injectTools.includes(toolName)) return undefined
    const tree = this.treeOf(agent)
    const snapshot = await this.enqueue(() => this.load(tree))
    if (snapshot.version === 0) return undefined
    const seen = this.seen.get(agent.id)
    const changed = countChanges(snapshot, seen)
    if (changed.length === 0) return undefined
    const limit = seen === undefined ? this.config.firstHintLimit : changed.length
    const shown = changed.slice(0, limit)
    const hidden = changed.length - shown.length
    const syncVersion = seen === undefined || hidden > 0 ? 0 : seen.version
    const header =
      syncVersion > 0
        ? `[board v${snapshot.version} | +${changed.length} since v${syncVersion}]`
        : `[board v${snapshot.version} | +${changed.length}]`
    const lines = shown.map((entry) => `  ${entry.key} — ${entry.summary}`)
    if (hidden > 0) lines.push(`  …还有 ${hidden} 条，board_read 看全板`)
    const entries = new Map(seen?.entries ?? [])
    for (const entry of shown) entries.set(entry.key, entry.version)
    this.seen.set(agent.id, {
      version: hidden === 0 ? snapshot.version : (seen?.version ?? 0),
      entries,
    })
    return [header, ...lines].join('\n')
  }

  /**
   * Produce the one-line reminder appended after a task completion.
   * @param agent - Agent that completed the task.
   * @returns The reminder line, or undefined when disabled, already written, or already reminded in this turn.
   */
  async completionReminder(agent: BoardAgent): Promise<string | undefined> {
    if (!this.config.remindOnComplete) return undefined
    if (this.written.has(agent.id)) return undefined
    if (this.reminded.has(agent.id)) return undefined
    this.reminded.add(agent.id)
    const tree = this.treeOf(agent)
    const snapshot = await this.enqueue(() => this.load(tree))
    return `[board v${snapshot.version}] 本次有新契约/坑点/决策吗？board_write 一行即可。`
  }

  /**
   * Mark that the agent wrote a fact during the current turn.
   * @param agent - Agent that just called `board_write`.
   */
  noteBoardWrite(agent: BoardAgent): void {
    this.written.add(agent.id)
  }

  /**
   * Forget the current-turn flags so the next turn earns a fresh reminder.
   * @param agentId - Agent whose turn ended.
   */
  resetTurn(agentId: string): void {
    this.written.delete(agentId)
    this.reminded.delete(agentId)
  }

  /** Resolve the root session, its working directory and the board file path. */
  private treeOf(agent: BoardAgent): BoardTree {
    const live: Agent | undefined = this.ctx.agents.get(agent.id)
    if (live === undefined) throw new Error('[board] 调用者不在活跃 agent 树中')
    const root = this.ctx.subagents.rootOf(live)
    const rootSessionId = root.session.header.id
    const rootCwd = root.session.header.cwd ?? process.cwd()
    return {
      rootSessionId,
      rootCwd,
      boardPath: join(rootCwd, '.dsh', 'blackboard', `${rootSessionId}.md`),
    }
  }

  /** Resolve the caller's tree-local name, falling back to a session-id prefix. */
  private authorOf(agent: BoardAgent): string {
    const live: Agent | undefined = this.ctx.agents.get(agent.id)
    if (live !== undefined) {
      try {
        return this.ctx.subagents.namesOf(live).self
      } catch {
        return agent.id.slice(0, 8)
      }
    }
    return agent.id.slice(0, 8)
  }

  /** Read the board file, treating a missing file as an empty board. */
  private async load(tree: BoardTree): Promise<BoardSnapshot> {
    try {
      return parseBoard(await readFile(tree.boardPath, 'utf8'))
    } catch (error) {
      if (isMissingFile(error)) return { version: 0, entries: [] }
      throw error
    }
  }

  /** Replace the board file atomically so a concurrent reader never sees a torn write. */
  private async save(tree: BoardTree, snapshot: BoardSnapshot): Promise<void> {
    await mkdir(dirname(tree.boardPath), { recursive: true })
    const temporary = `${tree.boardPath}.${process.pid}.${snapshot.version}.tmp`
    try {
      await writeFile(temporary, serializeBoard(snapshot), 'utf8')
      await rename(temporary, tree.boardPath)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }

  /** Serialize one read-modify-write cycle behind the previous cycle. */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}
