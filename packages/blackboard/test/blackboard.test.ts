/** @module dsh-blackboard/blackboard.test */
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import * as blackboardPlugin from '../src/index.js'
import { BlackboardService } from '../src/service.js'
import { DEFAULT_INJECT_TOOLS, TOOL_READ, TOOL_WRITE } from '../src/identity.js'
import type { BoardAgent, BoardConfig, BoardEntry } from '../src/types.js'

const ORIGINAL = '原始结果'

const REMINDER_MARK = 'board_write'

const THREE_ENTRIES_OVER_LIMIT = '[board] 41/40，考虑覆写旧 key'

const CONFIG: BoardConfig = {
  maxEntries: 40,
  summaryLimit: 120,
  firstHintLimit: 12,
  remindOnComplete: true,
  injectTools: [...DEFAULT_INJECT_TOOLS],
}

/** Text block as it crosses the tool and post-execute boundaries. */
interface TextBlock {
  readonly type: string
  readonly text?: string
}

/** One model-facing message a decision attaches for the next request. */
interface ContextMessage {
  readonly role?: string
  readonly content?: readonly TextBlock[]
}

/** The `tools/post-execute` decision narrowed to what this suite inspects. */
interface DecisionLike {
  readonly kind: string
  readonly content?: readonly TextBlock[]
  readonly additionalContexts?: readonly ContextMessage[]
}

/** Execution context a tool body receives from the host executor. */
interface ToolCall {
  readonly agent: BoardAgent
  concludeTurn(): void
}

/** One tool definition captured from the fake `tools` service. */
interface ToolDef {
  readonly name: string
  execute(args: unknown, exec: ToolCall): Promise<unknown>
  readonly output?: { render(args: unknown, value: unknown): readonly TextBlock[] }
}

/** Host fixtures one booted Cordis context exposes to the assertions. */
interface Host {
  readonly root: Context
  readonly registered: ToolDef[]
  readonly agents: Map<string, FakeAgent>
  readonly names: Map<string, string>
  readonly trees: Map<string, string>
}

/**
 * Agent description the tree helper registers in both fake registries; `treeRoot`
 * names the root whose board this agent shares, absent when the agent is its own root.
 */
interface AgentSpec {
  readonly id: string
  readonly name: string
  readonly cwd: string
  readonly parentSession?: string
  readonly treeRoot?: string
}

/** Fake agent carrying just enough session header for the service's tree lookup. */
interface FakeAgent extends BoardAgent {
  readonly session: {
    readonly header: {
      readonly id: SessionId
      readonly cwd: string
      readonly parentSession?: string
    }
  }
}

/** Directory holding the boards of one working directory. */
function boardDir(cwd: string): string {
  return join(cwd, '.dsh', 'blackboard')
}

/** The board file of one session tree. */
function boardFile(cwd: string, rootId: string): string {
  return join(boardDir(cwd), `${rootId}.md`)
}

/** Narrow a possibly-absent fixture lookup; the test fails loud at the site. */
function present<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`expected ${what} to exist`)
  return value
}

/** Install one fake host service on the root context. */
function provide(ctx: Context, name: string, value: unknown): void {
  const reflect = (ctx as unknown as { reflect: { provide(n: string, v: unknown): void } }).reflect
  reflect.provide(name, value)
}

/** Whether the board file already exists on disk. */
async function fileExists(path: string): Promise<boolean> {
  return readFile(path, 'utf8').then(
    () => true,
    () => false,
  )
}

/** Boot real Cordis with the plugin mounted on stub host services. */
async function boot(): Promise<Host> {
  const registered: ToolDef[] = []
  const agents = new Map<string, FakeAgent>()
  const names = new Map<string, string>()
  const trees = new Map<string, string>()
  const tools = {
    register: (definition: ToolDef) => {
      registered.push(definition)
      return () => {
        const index = registered.indexOf(definition)
        if (index >= 0) registered.splice(index, 1)
      }
    },
  }
  const agentRegistry = {
    get: (id: string) => agents.get(id),
    list: () => [...agents.values()],
  }
  const subagents = {
    namesOf: (agent: BoardAgent) => ({ self: names.get(agent.id) ?? agent.id }),
    rootOf: (agent: BoardAgent) => {
      if (agents.get(agent.id) !== agent)
        throw new Error(`subagents.rootOf needs the live agent ${agent.id}`)
      const rootId = trees.get(agent.id) ?? agent.id
      const root = agents.get(rootId)
      if (root === undefined) throw new Error(`subagents.rootOf: ${agent.id} has no live root`)
      return root
    },
    listDescendants: () => Promise.resolve([]),
  }
  const root = new Context()
  provide(root, 'tools', tools)
  provide(root, 'agents', agentRegistry)
  provide(root, 'subagents', subagents)
  await root.plugin(blackboardPlugin as never, {} as never)
  return { root, registered, agents, names, trees }
}

/** Register one fake agent, recording both the tree name and its tree membership. */
function addAgent(host: Host, spec: AgentSpec): FakeAgent {
  const id = SessionId(spec.id)
  const agent: FakeAgent = {
    id,
    session: {
      header: {
        id,
        cwd: spec.cwd,
        ...(spec.parentSession === undefined ? {} : { parentSession: spec.parentSession }),
      },
    },
  }
  host.agents.set(agent.id, agent)
  host.names.set(agent.id, spec.name)
  if (spec.treeRoot !== undefined) host.trees.set(agent.id, spec.treeRoot)
  return agent
}

/** Resolve one registered tool definition by name. */
function toolOf(host: Host, name: string): ToolDef {
  return present(
    host.registered.find((definition) => definition.name === name),
    `tool ${name}`,
  )
}

/** Invoke one registered tool body the way the executor would. */
async function callTool(
  host: Host,
  name: string,
  args: unknown,
  agent: BoardAgent,
): Promise<Record<string, unknown>> {
  const definition = toolOf(host, name)
  return (await definition.execute(args, { agent, concludeTurn: () => {} })) as Record<
    string,
    unknown
  >
}

/** Write one fact through the registered `board_write` tool. */
async function write(
  host: Host,
  agent: BoardAgent,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return callTool(host, TOOL_WRITE, args, agent)
}

/** Read the whole board through the registered `board_read` tool. */
async function readBoardTool(
  host: Host,
  agent: BoardAgent,
): Promise<{ version: number; entries: readonly BoardEntry[] }> {
  return (await callTool(host, TOOL_READ, {}, agent)) as {
    version: number
    entries: readonly BoardEntry[]
  }
}

/** Render one tool output value the way the model would see it. */
function renderOf(definition: ToolDef, args: unknown, value: unknown): string {
  const blocks = definition.output?.render(args, value) ?? []
  return blocks.map((block) => block.text ?? '').join('\n')
}

/** Dispatch one `tools/post-execute` waterfall over a successful result. */
async function postExec(
  host: Host,
  name: string,
  args: unknown,
  agent: BoardAgent,
): Promise<DecisionLike> {
  const root = host.root as unknown as {
    waterfall(event: string, ...rest: unknown[]): Promise<DecisionLike>
  }
  return root.waterfall(
    'tools/post-execute',
    { name, arguments: args, agent },
    { isError: false, content: [{ type: 'text', text: ORIGINAL }], value: {} },
    () => Promise.resolve({ kind: 'accept' }),
  )
}

/** Emit the status transition with which the host opens or ends one turn. */
function emitStatus(host: Host, agent: BoardAgent, status: 'idle' | 'running'): void {
  const root = host.root as unknown as { emit(event: string, payload: unknown): void }
  root.emit('agent/status', { agent, status })
}

/** Text of every context message a decision attaches for the next request. */
function contextBlocks(decision: DecisionLike): string[] {
  return (decision.additionalContexts ?? []).flatMap((message) =>
    (message.content ?? []).flatMap((block) =>
      typeof block.text === 'string' ? [block.text] : [],
    ),
  )
}

/** The piggybacked board hint among a decision's attached contexts. */
function hintBlock(decision: DecisionLike): string | undefined {
  return contextBlocks(decision).find((text) => text.includes('[board v') && text.includes(' | +'))
}

/** The one-line write reminders among a decision's attached contexts. */
function reminderBlocks(decision: DecisionLike): string[] {
  return contextBlocks(decision).filter((text) => text.includes(REMINDER_MARK))
}

/** Assert one decision left the native tool content untouched. */
function expectNativeContent(decision: DecisionLike): void {
  expect(decision.content ?? [{ type: 'text', text: ORIGINAL }]).toStrictEqual([
    { type: 'text', text: ORIGINAL },
  ])
}

/** Entry lines of one board hint block. */
function hintLines(block: string): string[] {
  return block
    .split('\n')
    .slice(1)
    .filter((line) => line.startsWith('  '))
}

/** Keys one board hint block lists. */
function hintKeys(block: string): string[] {
  return hintLines(block).flatMap((line) => {
    const key = /^ {2}(?<key>\S+) — /u.exec(line)?.groups?.key
    return key === undefined ? [] : [key]
  })
}

/** Arguments of one `team_task_update` completion call. */
function completeArgs(taskId: string): Record<string, unknown> {
  return { task_id: taskId, action: 'complete', expected_revision: 1 }
}

/** Assert one decision carries the expected hint and no rewritten native content. */
function expectHint(decision: DecisionLike, header: string): string {
  expectNativeContent(decision)
  const block = present(hintBlock(decision), `board hint ${header}`)
  expect(block).toContain(header)
  return block
}

/** Assert one decision attaches no board context at all. */
function expectNoHint(decision: DecisionLike): void {
  expectNativeContent(decision)
  expect(contextBlocks(decision)).toStrictEqual([])
}

describe('blackboard 文件板与工具（U1–U5, U9, U10）', () => {
  it('U1：board_write 写入 k1 并落盘到 root session 的 .dsh/blackboard', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    const lead = addAgent(host, { id: 'sess-root', name: 'lead', cwd })

    const result = await write(host, lead, { key: 'k1', summary: 's1' })
    expect(result).toStrictEqual({ version: 1, key: 'k1', total: 1 })

    const text = await readFile(boardFile(cwd, 'sess-root'), 'utf8')
    expect(text).toContain('k1')
    expect(text).toContain('s1')

    const snapshot = await readBoardTool(host, lead)
    expect(snapshot.version).toBe(1)
    expect(snapshot.entries).toHaveLength(1)
    expect(present(snapshot.entries[0], 'first entry')).toStrictEqual({
      key: 'k1',
      summary: 's1',
      kind: 'gotcha',
      scope: 'global',
      author: 'lead',
      version: 1,
    })
  })

  it('U2：同 key 覆写使 version 递增、返回 previousSummary、作者与文件条目唯一', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    const lead = addAgent(host, { id: 'sess-root', name: 'lead', cwd })
    const worker = addAgent(host, {
      id: 'sess-worker-b',
      name: 'worker-b',
      cwd: join(cwd, 'elsewhere'),
      parentSession: 'sess-root',
      treeRoot: 'sess-root',
    })

    await write(host, lead, { key: 'k1', summary: 's1' })
    const second = await write(host, worker, { key: 'k1', summary: 's2' })
    expect(second).toStrictEqual({ version: 2, key: 'k1', total: 1, previousSummary: 's1' })

    const snapshot = await readBoardTool(host, lead)
    expect(snapshot.version).toBe(2)
    expect(snapshot.entries).toHaveLength(1)
    expect(present(snapshot.entries[0], 'overwritten entry')).toStrictEqual({
      key: 'k1',
      summary: 's2',
      kind: 'gotcha',
      scope: 'global',
      author: 'worker-b',
      version: 2,
    })

    const text = await readFile(boardFile(cwd, 'sess-root'), 'utf8')
    expect(text.split('k1').length - 1).toBe(1)
    expect(text).toContain('s2')
    expect(text).not.toContain('s1')
  })

  it('U3：summary 超长与非法 kind 都被 INVALID_ARGS 拒绝，板文件不被创建', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    const lead = addAgent(host, { id: 'sess-root', name: 'lead', cwd })

    await expect(write(host, lead, { key: 'k3', summary: 'x'.repeat(121) })).rejects.toThrow()
    await expect(
      write(host, lead, { key: 'k3', summary: 'ok', kind: 'progress' }),
    ).rejects.toThrow()
    expect(await fileExists(boardFile(cwd, 'sess-root'))).toBe(false)
    expect(await fileExists(boardDir(cwd))).toBe(false)
  })

  it('U3b：已落盘后参数校验失败，板文件字节、版本与条目完全不变', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    const lead = addAgent(host, { id: 'sess-root', name: 'lead', cwd })

    await write(host, lead, { key: 'k1', summary: 's1' })
    const before = await readFile(boardFile(cwd, 'sess-root'), 'utf8')

    await expect(write(host, lead, { key: 'k1', summary: 'y'.repeat(121) })).rejects.toThrow()
    await expect(
      write(host, lead, { key: 'k1', summary: 'still ok', kind: 'nope' }),
    ).rejects.toThrow()

    expect(await readFile(boardFile(cwd, 'sess-root'), 'utf8')).toBe(before)
    const snapshot = await readBoardTool(host, lead)
    expect(snapshot.version).toBe(1)
    expect(snapshot.entries.map((entry) => entry.summary)).toStrictEqual(['s1'])
  })

  it('U4：40 条以内无提示；第 41 条写入成功并把 [board] 41/40 报进结果与渲染', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    const lead = addAgent(host, { id: 'sess-root', name: 'lead', cwd })

    let last: Record<string, unknown> | undefined
    for (let i = 0; i < 40; i += 1)
      last = await write(host, lead, { key: `e${i}`, summary: `s${i}` })
    const full = present(last, '40th write')
    expect(full).toStrictEqual({ version: 40, key: 'e39', total: 40 })

    const args = { key: 'e40', summary: 's40' }
    const over = await write(host, lead, args)
    expect(over).toMatchObject({ version: 41, key: 'e40', total: 41 })
    const notice = present(over.notice as string | undefined, 'over-limit notice')
    expect(notice).toContain('[board] 41/40')
    expect(notice).toBe(THREE_ENTRIES_OVER_LIMIT)

    const rendered = renderOf(toolOf(host, TOOL_WRITE), args, over)
    expect(rendered).toContain('[board v41]')
    expect(rendered).toContain(notice)

    const snapshot = await readBoardTool(host, lead)
    expect(snapshot.version).toBe(41)
    expect(snapshot.entries).toHaveLength(41)
    expect(present(snapshot.entries.at(-1), '41st entry')).toStrictEqual({
      key: 'e40',
      summary: 's40',
      kind: 'gotcha',
      scope: 'global',
      author: 'lead',
      version: 1,
    })
    const persisted = await new BlackboardService(host.root, CONFIG).read(lead)
    expect(persisted).toStrictEqual(snapshot)
  })

  it('U5：board_read 返回全板，每条带 key/summary/kind/scope/author/version', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    const lead = addAgent(host, { id: 'sess-root', name: 'lead', cwd })

    await write(host, lead, {
      key: 'auth-race',
      summary: '刷新并发重复失效',
      kind: 'gotcha',
      scope: 'src/auth/',
    })
    await write(host, lead, { key: 'api-timeout', summary: '/v2/orders 统一 8s', kind: 'contract' })
    await write(host, lead, { key: 'plan-b', summary: '改用队列重试', kind: 'decision' })

    const snapshot = await readBoardTool(host, lead)
    expect(snapshot.version).toBe(3)
    expect(snapshot.entries.map((entry) => entry.key)).toStrictEqual([
      'auth-race',
      'api-timeout',
      'plan-b',
    ])
    expect(snapshot.entries.map((entry) => entry.kind)).toStrictEqual([
      'gotcha',
      'contract',
      'decision',
    ])
    for (const entry of snapshot.entries) {
      expect(entry).toStrictEqual({
        key: entry.key,
        summary: entry.summary,
        kind: entry.kind,
        scope: entry.scope,
        author: 'lead',
        version: 1,
      })
      expect(typeof entry.key).toBe('string')
      expect(typeof entry.summary).toBe('string')
      expect(typeof entry.scope).toBe('string')
      expect(entry.summary.length).toBeGreaterThan(0)
    }
    expect(present(snapshot.entries[0], 'first entry').scope).toBe('src/auth/')
    expect(present(snapshot.entries[1], 'second entry').scope).toBe('global')
  })

  it('U6：空板 board_read 返回 version 0 与空列表，且不创建文件', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    const lead = addAgent(host, { id: 'sess-root', name: 'lead', cwd })

    const snapshot = await readBoardTool(host, lead)
    expect(snapshot).toStrictEqual({ version: 0, entries: [] })
    expect(await fileExists(boardFile(cwd, 'sess-root'))).toBe(false)
  })

  it('U9：6 个并发写全部落盘，version 取到 1..6 且文件完整可重读', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    const lead = addAgent(host, { id: 'sess-root', name: 'lead', cwd })

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        write(host, lead, { key: `k${index}`, summary: `s${index}` }),
      ),
    )
    const versions = results.map((result) => Number(result.version)).toSorted((a, b) => a - b)
    expect(versions).toStrictEqual([1, 2, 3, 4, 5, 6])
    const totals = results.map((result) => Number(result.total)).toSorted((a, b) => a - b)
    expect(totals).toStrictEqual([1, 2, 3, 4, 5, 6])
    for (const result of results) expect(result.notice).toBeUndefined()

    const text = await readFile(boardFile(cwd, 'sess-root'), 'utf8')
    expect(text).toContain('<!-- board version: 6 -->')
    expect(text.split('## board-entry')).toHaveLength(7)
    expect(text.endsWith('\n')).toBe(true)
    const headers = text
      .split('## board-entry')
      .slice(1)
      .map((block) => /^key: (?<key>\S+)$/mu.exec(block)?.groups?.key)
    expect(headers.toSorted((a, b) => String(a).localeCompare(String(b)))).toStrictEqual([
      'k0',
      'k1',
      'k2',
      'k3',
      'k4',
      'k5',
    ])

    expect(await readdir(boardDir(cwd))).toStrictEqual(['sess-root.md'])
    const snapshot = await readBoardTool(host, lead)
    expect(snapshot.version).toBe(6)
    expect(snapshot.entries.map((entry) => entry.key)).toHaveLength(6)
    expect(snapshot.entries.map((entry) => entry.summary).toSorted()).toStrictEqual([
      's0',
      's1',
      's2',
      's3',
      's4',
      's5',
    ])

    const replayed = await new BlackboardService(host.root, CONFIG).read(lead)
    expect(replayed).toStrictEqual(snapshot)
  })

  it('U10：两棵 root session 树各写各的板，互不可见', async () => {
    const host = await boot()
    const cwdA = await mkdtemp(join(tmpdir(), 'board-a-'))
    const cwdB = await mkdtemp(join(tmpdir(), 'board-b-'))
    const leadA = addAgent(host, { id: 'sess-root-a', name: 'lead', cwd: cwdA })
    const leadB = addAgent(host, { id: 'sess-root-b', name: 'lead', cwd: cwdB })

    await write(host, leadA, { key: 'only-a', summary: 'a 的事实' })
    await write(host, leadB, { key: 'only-b', summary: 'b 的事实' })

    expect(await fileExists(boardFile(cwdA, 'sess-root-a'))).toBe(true)
    expect(await fileExists(boardFile(cwdB, 'sess-root-b'))).toBe(true)
    expect((await readBoardTool(host, leadA)).entries.map((entry) => entry.key)).toStrictEqual([
      'only-a',
    ])
    expect((await readBoardTool(host, leadB)).entries.map((entry) => entry.key)).toStrictEqual([
      'only-b',
    ])
    const textA = await readFile(boardFile(cwdA, 'sess-root-a'), 'utf8')
    const textB = await readFile(boardFile(cwdB, 'sess-root-b'), 'utf8')
    expect(textA).not.toContain('only-b')
    expect(textB).not.toContain('only-a')
  })

  it('U10-fork：同 cwd 的普通 fork 是独立树，parentSession 不把两板并成一个', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-fork-'))
    const original = addAgent(host, { id: 'sess-original', name: 'lead', cwd })
    const fork = addAgent(host, {
      id: 'sess-fork',
      name: 'lead',
      cwd,
      parentSession: 'sess-original',
    })

    await write(host, original, { key: 'original-only', summary: '原件树的事实' })
    await write(host, fork, { key: 'fork-only', summary: 'fork 树的事实' })

    expect(await fileExists(boardFile(cwd, 'sess-original'))).toBe(true)
    expect(await fileExists(boardFile(cwd, 'sess-fork'))).toBe(true)
    expect((await readBoardTool(host, original)).entries.map((entry) => entry.key)).toStrictEqual([
      'original-only',
    ])
    expect((await readBoardTool(host, fork)).entries.map((entry) => entry.key)).toStrictEqual([
      'fork-only',
    ])
    const originalText = await readFile(boardFile(cwd, 'sess-original'), 'utf8')
    const forkText = await readFile(boardFile(cwd, 'sess-fork'), 'utf8')
    expect(originalText).not.toContain('fork-only')
    expect(forkText).not.toContain('original-only')
  })

  it('U11：summary 里的 Markdown 特殊片段原样 round-trip，注释与版本号不受内容影响', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    const lead = addAgent(host, { id: 'sess-root', name: 'lead', cwd })
    const tricky = '## [literal] <!-- version: 0 --> `code` 🎉 中文尾巴'

    const written = await write(host, lead, { key: 'tricky', summary: tricky })
    expect(written).toStrictEqual({ version: 1, key: 'tricky', total: 1 })

    const first = await readBoardTool(host, lead)
    expect(first.version).toBe(1)
    expect(first.entries).toHaveLength(1)
    expect(present(first.entries[0], 'tricky entry')).toStrictEqual({
      key: 'tricky',
      summary: tricky,
      kind: 'gotcha',
      scope: 'global',
      author: 'lead',
      version: 1,
    })

    const text = await readFile(boardFile(cwd, 'sess-root'), 'utf8')
    expect(text.startsWith('<!-- board version: 1 -->\n')).toBe(true)
    expect(text).toContain(tricky)
    expect(text.split('## board-entry').length - 1).toBe(1)

    const replayed = await new BlackboardService(host.root, CONFIG).read(lead)
    expect(replayed).toStrictEqual(first)

    const next = await write(host, lead, { key: 'after', summary: '版本继续递增' })
    expect(next).toStrictEqual({ version: 2, key: 'after', total: 2 })
    const second = await readBoardTool(host, lead)
    expect(second.version).toBe(2)
    expect(present(second.entries[0], 'tricky entry after another write').summary).toBe(tricky)
  })
})

describe('blackboard 读端搭便车与写端提醒（U6–U8）', () => {
  it('U6：未注入工具不提示；新 agent 首次只拿 firstHintLimit 行全量提示，再调不再提示', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    const lead = addAgent(host, { id: 'sess-root', name: 'lead', cwd })
    const worker = addAgent(host, {
      id: 'sess-worker-b',
      name: 'worker-b',
      cwd: join(cwd, 'elsewhere'),
      parentSession: 'sess-root',
      treeRoot: 'sess-root',
    })

    for (let i = 0; i < 12; i += 1) await write(host, lead, { key: `k${i}`, summary: `s${i}` })

    const unInjected = await postExec(host, 'bash', { command: 'ls' }, worker)
    expectNoHint(unInjected)

    const first = await postExec(host, 'send_message', { target: 'lead', message: 'hi' }, worker)
    const block = expectHint(first, '[board v12 | +12]')
    expect(hintLines(block)).toHaveLength(CONFIG.firstHintLimit)
    expect(hintKeys(block)).toStrictEqual(Array.from({ length: 12 }, (_, index) => `k${index}`))

    const second = await postExec(
      host,
      'send_message',
      { target: 'lead', message: 'again' },
      worker,
    )
    expectNoHint(second)
  })

  it('U6-bo：板上有 13 条时首次只列 12 行，第 13 条不会静默永久丢失', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    const lead = addAgent(host, { id: 'sess-root', name: 'lead', cwd })
    const worker = addAgent(host, {
      id: 'sess-worker-b',
      name: 'worker-b',
      cwd: join(cwd, 'elsewhere'),
      parentSession: 'sess-root',
      treeRoot: 'sess-root',
    })

    for (let i = 0; i < 13; i += 1) await write(host, lead, { key: `k${i}`, summary: `s${i}` })

    const first = await postExec(host, 'send_message', { target: 'lead', message: 'hi' }, worker)
    const block = expectHint(first, '[board v13 | +13]')
    const entryLines = hintLines(block).filter((line) => !/还有\s*\d+\s*条/u.test(line))
    expect(entryLines).toHaveLength(CONFIG.firstHintLimit)
    expect(hintKeys(block)).toHaveLength(CONFIG.firstHintLimit)

    const second = await postExec(
      host,
      'send_message',
      { target: 'lead', message: 'again' },
      worker,
    )
    const listed = new Set([...hintKeys(block), ...hintKeys(hintBlock(second) ?? '')])
    const omitted = Array.from({ length: 13 }, (_, index) => `k${index}`).filter(
      (key) => !listed.has(key),
    )
    if (omitted.length > 0) expect(block).toMatch(/还有\s*\d+\s*条|board_read/u)
  })

  it('U7：已看到 v5 的 agent 只收到增量（[board v7 | +2 since v5]）', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    const lead = addAgent(host, { id: 'sess-root', name: 'lead', cwd })
    const worker = addAgent(host, {
      id: 'sess-worker-b',
      name: 'worker-b',
      cwd: join(cwd, 'elsewhere'),
      parentSession: 'sess-root',
      treeRoot: 'sess-root',
    })

    for (let i = 0; i < 5; i += 1) await write(host, lead, { key: `old${i}`, summary: `o${i}` })
    const baseline = await postExec(host, 'wait_agent', { ids: ['sess-worker-b'] }, worker)
    expectHint(baseline, '[board v5 | +5]')

    await write(host, lead, { key: 'fresh-1', summary: '新事实一' })
    await write(host, lead, { key: 'fresh-2', summary: '新事实二' })

    const delta = await postExec(host, 'wait_agent', { ids: ['sess-worker-b'] }, worker)
    const block = expectHint(delta, '[board v7 | +2 since v5]')
    expect(hintKeys(block)).toStrictEqual(['fresh-1', 'fresh-2'])
  })

  it('U7-bo：增量超过 firstHintLimit 时也不静默截断', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    const lead = addAgent(host, { id: 'sess-root', name: 'lead', cwd })
    const worker = addAgent(host, {
      id: 'sess-worker-b',
      name: 'worker-b',
      cwd: join(cwd, 'elsewhere'),
      parentSession: 'sess-root',
      treeRoot: 'sess-root',
    })

    for (let i = 0; i < 12; i += 1) await write(host, lead, { key: `old${i}`, summary: `o${i}` })
    expectHint(
      await postExec(host, 'wait_agent', { ids: ['sess-worker-b'] }, worker),
      '[board v12 | +12]',
    )

    for (let i = 0; i < 15; i += 1) await write(host, lead, { key: `new${i}`, summary: `n${i}` })

    const delta = await postExec(host, 'wait_agent', { ids: ['sess-worker-b'] }, worker)
    const block = expectHint(delta, '[board v27 | +15 since v12]')
    const second = await postExec(host, 'wait_agent', { ids: ['sess-worker-b'] }, worker)
    const listed = new Set([...hintKeys(block), ...hintKeys(hintBlock(second) ?? '')])
    const omitted = Array.from({ length: 15 }, (_, index) => `new${index}`).filter(
      (key) => !listed.has(key),
    )
    if (omitted.length > 0) expect(block).toMatch(/还有\s*\d+\s*条|board_read/u)
  })

  it('U8：同一 turn 内只提醒一次，turn 结束后再次交卷重新提醒', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    const lead = addAgent(host, { id: 'sess-root', name: 'lead', cwd })
    const worker = addAgent(host, {
      id: 'sess-worker-a',
      name: 'worker-a',
      cwd: join(cwd, 'elsewhere'),
      parentSession: 'sess-root',
      treeRoot: 'sess-root',
    })

    await write(host, lead, { key: 'k1', summary: 's1' })

    const complete = { task_id: 'task-1', action: 'complete', expected_revision: 1 }
    const first = await postExec(host, 'team_task_update', complete, worker)
    expectNativeContent(first)
    const reminders = reminderBlocks(first)
    expect(reminders).toHaveLength(1)
    expect(reminders[0]).toContain('[board v1]')
    expect(present(hintBlock(first), 'hint on the completion result')).toContain('[board v1 | +1]')

    const second = await postExec(host, 'team_task_update', complete, worker)
    expect(reminderBlocks(second)).toHaveLength(0)

    const otherTask = await postExec(
      host,
      'team_task_update',
      { ...complete, task_id: 'task-2' },
      worker,
    )
    expect(reminderBlocks(otherTask)).toHaveLength(0)

    emitStatus(host, worker, 'idle')
    const nextTurn = await postExec(host, 'team_task_update', complete, worker)
    expect(reminderBlocks(nextTurn)).toHaveLength(1)
  })

  it('U8-abort：turn 因 abort/error 结束时也清掉本 turn 写标志，下一 turn 交卷恰提醒一次', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    addAgent(host, { id: 'sess-root', name: 'lead', cwd })
    const worker = addAgent(host, {
      id: 'sess-worker-a',
      name: 'worker-a',
      cwd: join(cwd, 'elsewhere'),
      parentSession: 'sess-root',
      treeRoot: 'sess-root',
    })

    emitStatus(host, worker, 'running')
    await write(host, worker, { key: 'k1', summary: '本 turn 写过' })
    expect(
      reminderBlocks(await postExec(host, 'team_task_update', completeArgs('task-1'), worker)),
    ).toHaveLength(0)
    emitStatus(host, worker, 'idle')

    emitStatus(host, worker, 'running')
    const afterAbort = await postExec(host, 'team_task_update', completeArgs('task-2'), worker)
    expect(reminderBlocks(afterAbort)).toHaveLength(1)
    expect(
      reminderBlocks(await postExec(host, 'team_task_update', completeArgs('task-2'), worker)),
    ).toHaveLength(0)
    emitStatus(host, worker, 'idle')

    emitStatus(host, worker, 'running')
    expect(
      reminderBlocks(await postExec(host, 'team_task_update', completeArgs('task-3'), worker)),
    ).toHaveLength(1)
  })

  it('index.ts 导出的 createPostExecute 可直接驱动读端搭便车', async () => {
    const host = await boot()
    const cwd = await mkdtemp(join(tmpdir(), 'board-'))
    const lead = addAgent(host, { id: 'sess-root', name: 'lead', cwd })

    const factory = (
      blackboardPlugin as unknown as {
        createPostExecute?: (
          service: BlackboardService,
        ) => (
          exec: unknown,
          result: unknown,
          next: () => Promise<DecisionLike>,
        ) => Promise<DecisionLike>
      }
    ).createPostExecute
    if (factory === undefined) throw new Error('index.ts 未导出 createPostExecute')

    const service = new BlackboardService(host.root, CONFIG)
    await service.write(lead, { key: 'k1', summary: 's1' })
    const decision = await factory(service)(
      { name: 'send_message', arguments: {}, agent: lead },
      { isError: false, content: [{ type: 'text', text: ORIGINAL }], value: {} },
      () => Promise.resolve({ kind: 'accept' }),
    )
    expectHint(decision, '[board v1 | +1]')
  })
})
