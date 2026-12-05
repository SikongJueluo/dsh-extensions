import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage, ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentDescendantListEntry } from '@deepseek-ai/dsh-subagent'
import type { ToolDefinition, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TeamTaskId, type TeamTaskView } from '@deepseek-ai/dsh-agent-team'
import { registerRosterListeners } from '../src/roster-context.js'
import { inject } from '../src/index.js'
import { summarizeTasks } from '../src/roster.js'
import type { MemberRow, MemberState } from '../src/roster.js'

const ROOT = '/repo'
const W2 = `${ROOT}/.agents/workspaces/w2`
const AUTHOR = SessionId('session-author')
const REVIEWER = SessionId('session-reviewer')
const NATIVE_CONTENT = [{ type: 'text' as const, text: 'native result' }]
const NATIVE_VALUE = { messageId: 'message-1' }
const EXISTING = createUserMessage({
  source: { kind: 'user' },
  content: [{ type: 'text', text: 'before roster' }],
})
const REVIEW = { agent: 'author', message: '请 review w2@ 的并发部分' }

function member(name: string, activity: 'running' | 'inactive' = 'inactive'): MemberRow {
  return {
    kind: 'child',
    id: SessionId(`session-${name}`),
    parentId: SessionId('lead'),
    depth: 1,
    path: name,
    name,
    label: `task ${name}`,
    activity,
    mode: 'continuable',
    hasChildren: false,
  }
}

function live(ctx: Context, id: SessionId, status: Agent['status'] = 'idle'): Agent {
  return {
    id,
    session: Session.create(id),
    status,
    ctx,
    options: {},
    model: { current: () => undefined, select: () => undefined },
    inbox: {
      nextTurn: [],
      nextStep: [],
      clear: () => {},
      append: () => {},
      prepend: () => {},
      replace: () => false,
      remove: () => false,
      splice: () => [],
    },
    cancel: () => {},
    whenIdle: () => Promise.resolve(),
    runMaintenance: (run) => run(new AbortController().signal),
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
  }
}

function fixture(
  entries: SubagentDescendantListEntry[] = [member('author', 'running')],
  install = true,
  boardAvailable = true,
) {
  const ctx = new Context()
  const lead = live(ctx, SessionId('lead'))
  const author = live(ctx, AUTHOR, 'running')
  const cwd = new Map([
    [lead.id, ROOT],
    [AUTHOR, W2],
  ])
  const pressure = new Map<SessionId, { pressureTokens?: number; contextWindow?: number }>()
  const rootOf = vi.fn(() => lead)
  const listDescendants = vi.fn(() => Promise.resolve(entries))
  const getCwd = vi.fn((session: Session) => cwd.get(session.id))
  const contextPressure = vi.fn(
    (session: Session): { pressureTokens?: number; contextWindow?: number } =>
      pressure.get(session.id) ?? {},
  )
  const inspectSession = vi.fn((id: SessionId, read: (session: Session) => MemberState) =>
    Promise.resolve(read(Session.create(id))),
  )
  const warn = vi.fn<(...args: unknown[]) => void>()
  ctx.provide('subagents', { rootOf, listDescendants })
  ctx.provide('workingDirectory', { get: getCwd })
  ctx.provide('tokenMeter', { contextPressure })
  ctx.provide('sessionQuery', { inspectSession })
  ctx.provide('tools', { executable: () => undefined, checkGuards: () => undefined })
  const boardTasks: TeamTaskView[] = []
  const board = vi.fn(() => boardTasks)
  const agentTeams = {
    isEnabled: vi.fn(() => true),
    listTasks: vi.fn(() => board()),
  }
  if (boardAvailable) ctx.provide('agentTeams', agentTeams)
  if (install) registerRosterListeners(ctx, { warn })
  return {
    ctx,
    lead,
    author,
    cwd,
    pressure,
    listDescendants,
    getCwd,
    contextPressure,
    inspectSession,
    boardTasks,
    agentTeams,
    warn,
  }
}

type Host = ReturnType<typeof fixture>

function step(
  host: Host,
  agent = host.lead,
  next: () => Promise<PreStepDecision> = () =>
    Promise.resolve({ kind: 'enter', messages: [EXISTING] }),
  proposal?: { step: number; messages: UserMessage[] },
) {
  return host.ctx.waterfall(
    'agent/pre-step',
    {
      agent,
      turn: 1,
      step: proposal?.step ?? 1,
      messages: proposal?.messages ?? [EXISTING],
      signal: new AbortController().signal,
      modelSelection: { provider: 'p', model: 'm' },
    },
    next,
  )
}

function textOf(message: UserMessage | undefined): string | undefined {
  const block = message?.content[0]
  return block?.type === 'text' ? block.text : undefined
}

function resultText(result: ToolExecutionResult): string | undefined {
  const block = result.content?.[0]
  return block?.type === 'text' ? block.text : undefined
}

async function push(host: Host, agent = host.lead) {
  const decision = await step(host, agent)
  expect(decision.kind).toBe('enter')
  return decision.kind === 'enter'
    ? textOf(decision.messages.findLast((message) => message.source.kind === 'roster'))
    : undefined
}

async function runTool(
  host: Host,
  options: {
    name?: string
    args?: unknown
    caller?: Agent
    fail?: boolean
    defer?: boolean
  } = {},
) {
  const name = options.name ?? 'list_agents'
  const tool: ToolDefinition = {
    name,
    description: 'native tool fixture',
    parameters: { type: 'object', properties: {}, additionalProperties: true },
    output: {
      schema: { type: 'object', properties: { messageId: { type: 'string' } } },
      render: () => NATIVE_CONTENT,
      presentationMeta: () => ({ native: true }),
    },
    execute: (_args, execution) => {
      if (options.fail) return Promise.reject(new Error('native tool failed'))
      if (options.defer) execution.deferContext(EXISTING)
      return Promise.resolve(NATIVE_VALUE)
    },
  }
  const pipeline = new ToolExecutionPipeline(host.ctx, { get: () => tool })
  const prepared = await pipeline.prepare({
    callId: ToolCallId('call-1'),
    name,
    arguments: options.args ?? {},
    agent: options.caller ?? host.lead,
    signal: new AbortController().signal,
  })
  const outcome = 'result' in prepared ? prepared : await pipeline.dispatch(prepared.exec)
  return pipeline.complete(prepared.exec, outcome)
}

function review(host: Host, args = REVIEW) {
  return runTool(host, { name: 'send_message', args })
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('roster text', () => {
  it('R1 filters membership and counts active continuable agents', async () => {
    const host = fixture([
      member('author', 'running'),
      member('reviewer'),
      { ...member('lead'), id: SessionId('lead') },
      { ...member('once'), mode: 'one-shot' },
      { ...member('outside'), mode: 'external' },
      {
        id: SessionId('bad'),
        parentId: SessionId('lead'),
        depth: 1,
        kind: 'diagnostic',
        reason: 'corrupt',
      },
    ])
    expect(await push(host)).toBe(
      [
        '[Team | 2 members, 1 running]',
        '- author (task author) | running | ctx: — | ws: w2',
        '- reviewer (task reviewer) | inactive | ctx: —',
      ].join('\n'),
    )
    expect(host.inspectSession.mock.calls.map(([id]) => id)).toEqual([AUTHOR, REVIEWER])
  })

  it('R2 rounds occupancy and omits a warning below 50%', async () => {
    const host = fixture()
    host.pressure.set(AUTHOR, { pressureTokens: 73400, contextWindow: 262144 })
    const text = await push(host)
    expect(text).toContain('ctx: 28% |')
    expect(text).not.toContain('换人区间')
  })

  it('R3 shows warning marks and names only the most pressured member', async () => {
    const host = fixture([member('author'), member('reviewer')])
    host.pressure.set(AUTHOR, { pressureTokens: 50, contextWindow: 100 })
    host.pressure.set(REVIEWER, { pressureTokens: 159908, contextWindow: 262144 })
    const text = await push(host)
    expect(text).toContain('ctx: 50% !')
    expect(text).toContain('ctx: 61% !')
    expect(text?.split('\n').filter((line) => line.includes('换人区间'))).toEqual([
      '[Team] reviewer (61%) 已过 50% 换人区间：追改优先派给空闲且 <50% 的成员，或新起实例。',
    ])
  })

  it.each([{ pressureTokens: 5 }, { contextWindow: 10 }])(
    'R4 has unknown pressure without both inputs: %j',
    async (pressure) => {
      const host = fixture()
      host.pressure.set(AUTHOR, pressure)
      expect(await push(host)).toContain('ctx: —')
    },
  )

  it('R5 shows at most six member rows', async () => {
    const host = fixture(Array.from({ length: 7 }, (_, i) => member(`worker-${i}`)))
    const lines = (await push(host))?.split('\n')
    expect(lines?.filter((line) => line.startsWith('- '))).toHaveLength(6)
    expect(lines?.at(-1)).toBe('… +1 more')
  })

  it.each([
    [W2, ' | ws: w2'],
    [`${W2}/nested`, ' | ws: w2'],
    ['/repo-extra/other', ' | cwd: /repo-extra/other'],
    ['/repo/packages/crew', ' | cwd: packages/crew'],
    [undefined, ''],
  ])('R6 renders the logical cwd %s', async (cwd, suffix) => {
    const host = fixture()
    if (cwd === undefined) host.cwd.delete(host.author.id)
    else host.cwd.set(host.author.id, cwd)
    expect((await push(host))?.split('\n').at(-1)).toBe(
      `- author (task author) | running | ctx: —${suffix}`,
    )
  })
})

describe('pre-step admission', () => {
  it('R7 appends a notice after admitted messages and preserves the request series flag', async () => {
    const other = createUserMessage({ source: { kind: 'user' }, content: [] })
    const messages = [EXISTING, other]
    const accepted = { kind: 'enter' as const, startsRequestSeries: true as const, messages }
    const result = await step(fixture(), undefined, () => Promise.resolve(accepted))
    expect(result).toMatchObject({ kind: 'enter', startsRequestSeries: true })
    if (result.kind !== 'enter') throw new Error('step rejected')
    expect(result.messages).toHaveLength(3)
    expect(result.messages[0]).toBe(EXISTING)
    expect(result.messages[1]).toBe(other)
    expect(result.messages[2]?.source).toEqual({
      kind: 'roster',
      form: 'notice',
      summary: 'team roster',
    })
    expect(messages).toHaveLength(2)
  })

  it('preserves rejection and lets next errors propagate', async () => {
    const host = fixture()
    const rejected = { kind: 'reject' as const }
    expect(await step(host, undefined, () => Promise.resolve(rejected))).toBe(rejected)
    await expect(
      step(host, undefined, () => Promise.reject(new Error('next failure'))),
    ).rejects.toThrow('next failure')
    expect(host.listDescendants).not.toHaveBeenCalled()
    expect(host.warn).not.toHaveBeenCalled()
  })

  it.each([
    { step: 1, messages: [] },
    { step: 2, messages: [EXISTING] },
  ])('preserves an emptied admission that would skip step $step', async (proposal) => {
    const host = fixture()
    const accepted = { kind: 'enter' as const, messages: [] }
    expect(await step(host, undefined, () => Promise.resolve(accepted), proposal)).toBe(accepted)
    expect(host.listDescendants).not.toHaveBeenCalled()
    expect(await push(host)).toContain('[Team |')
  })

  it('injects into a tool continuation with no offered input', async () => {
    const result = await step(
      fixture(),
      undefined,
      () =>
        Promise.resolve({
          kind: 'enter',
          messages: [],
        }),
      { step: 2, messages: [] },
    )
    expect(result).toMatchObject({ messages: [{ source: { kind: 'roster' } }] })
  })

  it('R8–R9 waits exactly three minutes between unchanged memberships', async () => {
    const host = fixture()
    vi.setSystemTime(0)
    expect(await push(host)).toContain('[Team |')
    vi.setSystemTime(179_999)
    const accepted = { kind: 'enter' as const, messages: [EXISTING] }
    expect(await step(host, undefined, () => Promise.resolve(accepted))).toBe(accepted)
    vi.setSystemTime(180_000)
    expect(await push(host)).toContain('[Team |')
  })

  it('R10 bypasses cooldown for additions and removals, including through an empty roster', async () => {
    const author = member('author')
    const reviewer = member('reviewer')
    const host = fixture([author])
    vi.setSystemTime(0)
    expect(await push(host)).toContain('1 members')
    host.listDescendants.mockResolvedValue([author, reviewer])
    expect(await push(host)).toContain('2 members')
    host.listDescendants.mockResolvedValue([reviewer, author])
    expect(await push(host)).toBeUndefined()
    host.listDescendants.mockResolvedValue([author])
    expect(await push(host)).toContain('1 members')
    host.listDescendants.mockResolvedValue([])
    expect(await push(host)).toBeUndefined()
    host.listDescendants.mockResolvedValue([author])
    expect(await push(host)).toContain('1 members')
  })

  it('R11 status alone does not bypass cooldown', async () => {
    const host = fixture()
    vi.setSystemTime(0)
    expect(await push(host)).toContain('1 running')
    host.listDescendants.mockResolvedValue([member('author')])
    expect(await push(host)).toBeUndefined()
  })

  it('R12 skips workers and empty rosters', async () => {
    const host = fixture([])
    expect(await push(host, host.author)).toBeUndefined()
    expect(host.listDescendants).not.toHaveBeenCalled()
    expect(await push(host)).toBeUndefined()
  })
})

describe('post-execute materialization', () => {
  it('R13 replaces list_agents text only, independently of the push cooldown', async () => {
    const host = fixture()
    const text = await push(host)
    expect(text).toContain('[Team |')
    const result = await runTool(host, { defer: true })
    expect(result).toStrictEqual({
      ...(await runTool(fixture([], false), { defer: true })),
      content: [{ type: 'text', text }],
    })
  })

  it('R14 preserves failed list_agents results and worker listings', async () => {
    const host = fixture()
    const baseline = fixture([], false)
    expect(await runTool(host, { fail: true })).toStrictEqual(
      await runTool(baseline, { fail: true }),
    )
    expect(await runTool(host, { caller: host.author })).toStrictEqual(await runTool(baseline))
    expect(host.listDescendants).not.toHaveBeenCalled()
  })

  it.each(['edit', 'bash', 'subagent', 'wait_agent', 'team_task_update'])(
    'R15 preserves %s',
    async (name) => {
      const host = fixture()
      const options = { name, defer: true }
      expect(await runTool(host, options)).toStrictEqual(await runTool(fixture([], false), options))
      expect(host.listDescendants).not.toHaveBeenCalled()
    },
  )

  it.each(['请 review w2@ 的并发部分', `请复核 ${W2}/src`])(
    'R16 preserves native results and appends one reminder for %s',
    async (message) => {
      const host = fixture()
      const chained = createUserMessage({ source: { kind: 'user' }, content: [] })
      host.ctx.on('tools/post-execute', async (_exec, _result, next) => ({
        ...(await next()),
        additionalContexts: [chained],
      }))
      const result = await runTool(host, {
        name: 'send_message',
        args: { ...REVIEW, message },
        defer: true,
      })
      const { additionalContexts, ...native } = result
      expect(native).toStrictEqual({
        isError: false,
        value: NATIVE_VALUE,
        content: NATIVE_CONTENT,
        meta: { native: true },
      })
      expect(additionalContexts?.slice(0, 2)).toEqual([EXISTING, chained])
      expect(additionalContexts).toHaveLength(3)
      expect(textOf(additionalContexts?.at(-1))).toMatch(/^\[Team\] author 的目录是 w2，[^\n]+$/u)
    },
  )

  it('R16 also recognizes a native full session ID recipient', async () => {
    const host = fixture()
    const result = await review(host, { ...REVIEW, agent: host.author.id })
    expect(result.additionalContexts).toHaveLength(1)
    expect(textOf(result.additionalContexts?.[0])).toContain('author 的目录是 w2')
  })

  it.each([
    ['R17', '继续 w2@ 的活'],
    ['R18', '请 review w1@'],
    ['R18 similar revset', '请 review aw2@'],
    ['R18 similar path', `请复核 ${W2}-other`],
  ])('%s keeps a non-triggering send unchanged', async (_label, message) => {
    expect(await review(fixture(), { ...REVIEW, message })).not.toHaveProperty('additionalContexts')
  })

  it.each(['/somewhere-else', undefined])(
    'R19 skips a target outside a recognized workspace: %s',
    async (cwd) => {
      const host = fixture()
      if (cwd === undefined) host.cwd.delete(host.author.id)
      else host.cwd.set(host.author.id, cwd)
      expect(await review(host)).not.toHaveProperty('additionalContexts')
    },
  )

  it.each(['listDescendants', 'getCwd'] as const)(
    'R20 degrades all three surfaces when %s throws',
    async (method) => {
      const host = fixture()
      const baseline = fixture([], false)
      host[method].mockImplementation(() => {
        throw new Error('missing snapshot')
      })
      expect(await step(host)).toStrictEqual(await step(baseline))
      expect(await runTool(host, { defer: true })).toStrictEqual(
        await runTool(baseline, { defer: true }),
      )
      expect(await review(host)).toStrictEqual(await review(baseline))
      expect(host.warn).toHaveBeenCalledTimes(3)
      expect(host.warn).toHaveBeenCalledWith(expect.any(String), 'Error: missing snapshot')
    },
  )

  it.each(['inspectSession', 'contextPressure'] as const)(
    'R20 isolates a per-member %s failure from the other rows',
    async (method) => {
      const host = fixture()
      host[method].mockImplementation(() => {
        throw new Error('missing member state')
      })
      expect(await push(host)).toBe(
        '[Team | 1 members, 1 running]\n- author (task author) | running | ctx: —',
      )
      const decided = await runTool(host, { defer: true })
      expect(decided.content).toEqual([
        {
          type: 'text',
          text: '[Team | 1 members, 1 running]\n- author (task author) | running | ctx: —',
        },
      ])
      expect(decided.value).toStrictEqual(NATIVE_VALUE)
      expect(decided.isError).toBe(false)
      expect(host.warn).not.toHaveBeenCalled()
    },
  )
})

describe('idle member state', () => {
  const beta = SessionId('session-beta')

  it('R21 fills both columns from the session record', async () => {
    const host = fixture([member('beta')])
    host.cwd.set(beta, `${ROOT}/.agents/workspaces/m1-beta`)
    host.pressure.set(beta, { pressureTokens: 28, contextWindow: 100 })
    expect((await push(host))?.split('\n').at(-1)).toBe(
      '- beta (task beta) | inactive | ctx: 28% | ws: m1-beta',
    )
  })

  it('R22 warns about pressure for an idle member too', async () => {
    const host = fixture([member('beta')])
    host.pressure.set(beta, { pressureTokens: 61, contextWindow: 100 })
    expect((await push(host))?.split('\n').at(-1)).toBe(
      '[Team] beta (61%) 已过 50% 换人区间：追改优先派给空闲且 <50% 的成员，或新起实例。',
    )
  })

  it('R23 takes the status from the descendant list', async () => {
    const host = fixture([member('author', 'running')])
    expect(await push(host)).toContain('- author (task author) | running | ctx: — | ws: w2')
  })

  it('R24 reuses an idle member state without another read', async () => {
    const host = fixture([member('beta')])
    host.cwd.set(beta, W2)
    await push(host)
    await runTool(host)
    expect(host.inspectSession).toHaveBeenCalledTimes(1)
  })

  it('R25 refreshes a member that became running', async () => {
    const host = fixture([member('beta')])
    host.cwd.set(beta, W2)
    await runTool(host)
    host.listDescendants.mockResolvedValue([member('beta', 'running')])
    host.pressure.set(beta, { pressureTokens: 42, contextWindow: 100 })
    const decided = await runTool(host)
    expect(host.inspectSession).toHaveBeenCalledTimes(2)
    expect(resultText(decided)).toContain('ctx: 42%')
  })

  it('R26 isolates one failing member read', async () => {
    const host = fixture([member('alpha'), member('beta')])
    const alpha = SessionId('session-alpha')
    host.cwd.set(alpha, W2)
    host.pressure.set(alpha, { pressureTokens: 20, contextWindow: 100 })
    host.inspectSession.mockImplementation(async (id, read) => {
      if (id === beta) throw new Error('missing member state')
      return read(Session.create(id))
    })
    const lines = (await push(host))?.split('\n')
    expect(lines).toContain('- alpha (task alpha) | inactive | ctx: 20% | ws: w2')
    expect(lines).toContain('- beta (task beta) | inactive | ctx: —')
    expect(host.warn).not.toHaveBeenCalled()
  })

  it('R27 retries a member read after a failure', async () => {
    const host = fixture([member('beta')])
    host.cwd.set(beta, W2)
    let attempt = 0
    host.inspectSession.mockImplementation(async (id, read) => {
      attempt += 1
      if (attempt === 1) throw new Error('transient failure')
      return read(Session.create(id))
    })
    expect((await push(host))?.split('\n').at(-1)).toBe('- beta (task beta) | inactive | ctx: —')
    expect(resultText(await runTool(host))).toContain('| ws: w2')
    expect(host.inspectSession).toHaveBeenCalledTimes(2)
  })

  it('R28 keeps the location without usage data', async () => {
    const host = fixture([member('beta')])
    host.cwd.set(beta, W2)
    expect((await push(host))?.split('\n').at(-1)).toBe(
      '- beta (task beta) | inactive | ctx: — | ws: w2',
    )
  })

  it('R29 re-reads a member that left and came back', async () => {
    const host = fixture([member('alpha'), member('beta')])
    await runTool(host)
    host.listDescendants.mockResolvedValue([member('alpha')])
    await runTool(host)
    host.listDescendants.mockResolvedValue([member('alpha'), member('beta')])
    await runTool(host)
    const betaReads = host.inspectSession.mock.calls.filter(([id]) => id === beta)
    expect(betaReads).toHaveLength(2)
  })

  it('R30 prunes the cache when the roster empties between pushes', async () => {
    const host = fixture([member('beta')])
    host.pressure.set(beta, { pressureTokens: 10, contextWindow: 100 })
    expect(await push(host)).toContain('ctx: 10%')
    host.listDescendants.mockResolvedValue([])
    expect(await push(host)).toBeUndefined()
    host.listDescendants.mockResolvedValue([member('beta')])
    host.pressure.set(beta, { pressureTokens: 60, contextWindow: 100 })
    expect(await push(host)).toContain('ctx: 60%')
  })

  it('R31 drops the cached state when a refresh fails', async () => {
    const host = fixture([member('beta')])
    host.cwd.set(beta, W2)
    host.pressure.set(beta, { pressureTokens: 10, contextWindow: 100 })
    expect(resultText(await runTool(host))).toContain('ctx: 10%')
    host.listDescendants.mockResolvedValue([member('beta', 'running')])
    host.inspectSession.mockImplementationOnce(() => Promise.reject(new Error('refresh failed')))
    expect(resultText(await runTool(host))).toContain('ctx: —')
    host.listDescendants.mockResolvedValue([member('beta')])
    host.pressure.set(beta, { pressureTokens: 60, contextWindow: 100 })
    expect(resultText(await runTool(host))).toContain('ctx: 60%')
    expect(host.inspectSession).toHaveBeenCalledTimes(3)
  })
})

function task(n: number, fields: Partial<TeamTaskView> = {}): TeamTaskView {
  const status = fields.status ?? 'pending'
  return {
    id: TeamTaskId(`task-${n}`),
    revision: 1,
    subject: `任务 ${n}`,
    description: '',
    status,
    blockedBy: [],
    writeScopes: [],
    ready: status === 'pending',
    writeScopeWarnings: [],
    ...fields,
  }
}

describe('task board summary', () => {
  it('R32 renders counts and rows for a mixed board', () => {
    const text = summarizeTasks([
      task(1),
      task(2),
      task(3, { status: 'in_progress', ownerName: 'agent-2' }),
      task(4, { ready: false, blockedBy: [TeamTaskId('task-3')] }),
      task(5, { status: 'completed', ready: false }),
    ])
    expect(text).toBe(
      [
        '[Tasks | ready 2, claimed 1, blocked 1]',
        '- task-1 (任务 1)',
        '- task-2 (任务 2)',
        '- task-3 (任务 3) → agent-2',
      ].join('\n'),
    )
  })

  it('renders ready scopes and extra counts', () => {
    const text = summarizeTasks([
      task(1, { writeScopes: ['src/board/'] }),
      task(2, { writeScopes: ['a/', 'b/'] }),
      task(3),
      task(4),
      task(5),
    ])
    expect(text).toBe(
      [
        '[Tasks | ready 5, claimed 0, blocked 0]',
        '- task-1 (任务 1) | scopes: src/board/',
        '- task-2 (任务 2) | scopes: a/ +1',
        '- task-3 (任务 3)',
        '… +2 more',
      ].join('\n'),
    )
  })

  it('omits completed tasks from the summary', () => {
    expect(summarizeTasks([task(1, { status: 'completed', ready: false })])).toBeUndefined()
  })

  it('returns undefined for an empty board', () => {
    expect(summarizeTasks([])).toBeUndefined()
  })
})

describe('task board injection', () => {
  it('R33 appends the task summary under the member roster', async () => {
    const host = fixture()
    host.boardTasks.push(
      task(1, { writeScopes: ['packages/crew/'] }),
      task(2, { status: 'in_progress', ownerName: 'agent-4' }),
    )
    const text = await push(host)
    expect(text).toContain('[Team | 1 members, 1 running]')
    expect(text).toContain('[Tasks | ready 1, claimed 1, blocked 0]')
    expect(text).toContain('- task-1 (任务 1) | scopes: packages/crew/')
    expect(text).toContain('- task-2 (任务 2) → agent-4')
    const listed = await runTool(host, { defer: true })
    expect(resultText(listed)).toBe(text)
  })

  it('R33 keeps the pressure notice after the task summary', async () => {
    const host = fixture()
    host.pressure.set(AUTHOR, { pressureTokens: 70, contextWindow: 100 })
    host.boardTasks.push(task(1))
    const lines = (await push(host))?.split('\n')
    expect(lines?.at(-1)).toMatch(/^\[Team\] author \(70%\)/u)
    expect(lines?.at(-3)).toBe('[Tasks | ready 1, claimed 0, blocked 0]')
  })

  it('omits the summary when the board is empty', async () => {
    const host = fixture()
    expect(await push(host)).toBe(
      '[Team | 1 members, 1 running]\n- author (task author) | running | ctx: — | ws: w2',
    )
  })

  it('omits the summary when Team mode is off', async () => {
    const host = fixture()
    host.boardTasks.push(task(1))
    host.agentTeams.isEnabled.mockReturnValue(false)
    expect(await push(host)).not.toContain('[Tasks')
    expect(host.agentTeams.listTasks).not.toHaveBeenCalled()
  })

  it('omits the summary and warns when the board read throws', async () => {
    const host = fixture()
    host.boardTasks.push(task(1))
    host.agentTeams.listTasks.mockImplementation(() => {
      throw new Error('board down')
    })
    const text = await push(host)
    expect(text).toBe(
      '[Team | 1 members, 1 running]\n- author (task author) | running | ctx: — | ws: w2',
    )
    expect(text).not.toContain('[Tasks')
    const listed = await runTool(host, { defer: true })
    expect(resultText(listed)).toBe(text)
    expect(listed.value).toStrictEqual(NATIVE_VALUE)
    expect(host.warn).toHaveBeenNthCalledWith(
      1,
      'crew: task board summary skipped: %s',
      'Error: board down',
    )
    expect(host.warn).toHaveBeenNthCalledWith(
      2,
      'crew: task board summary skipped: %s',
      'Error: board down',
    )
    expect(host.warn).toHaveBeenCalledTimes(2)
  })

  it('omits the summary and warns when the enabled check throws', async () => {
    const host = fixture()
    host.boardTasks.push(task(1))
    host.agentTeams.isEnabled.mockImplementation(() => {
      throw new Error('team off')
    })
    const text = await push(host)
    expect(text).toBe(
      '[Team | 1 members, 1 running]\n- author (task author) | running | ctx: — | ws: w2',
    )
    const listed = await runTool(host, { defer: true })
    expect(resultText(listed)).toBe(text)
    expect(listed.value).toStrictEqual(NATIVE_VALUE)
    expect(host.warn).toHaveBeenNthCalledWith(
      1,
      'crew: task board summary skipped: %s',
      'Error: team off',
    )
    expect(host.warn).toHaveBeenNthCalledWith(
      2,
      'crew: task board summary skipped: %s',
      'Error: team off',
    )
    expect(host.warn).toHaveBeenCalledTimes(2)
  })

  it('omits the summary when the service is not provided', async () => {
    const host = fixture([member('author', 'running')], true, false)
    host.boardTasks.push(task(1))
    const text = await push(host)
    expect(text).toBe(
      '[Team | 1 members, 1 running]\n- author (task author) | running | ctx: — | ws: w2',
    )
    expect(host.warn).not.toHaveBeenCalled()
    expect(inject.includes('agentTeams')).toBe(false)
  })

  it('R33 reflects a claim on the next read', async () => {
    const host = fixture()
    host.boardTasks.push(task(3, { writeScopes: ['src/board/'] }))
    const first = await runTool(host, { defer: true })
    expect(resultText(first)).toContain('[Tasks | ready 1, claimed 0, blocked 0]')
    expect(resultText(first)).toContain('- task-3 (任务 3) | scopes: src/board/')
    host.boardTasks[0] = task(3, { status: 'in_progress', ownerName: 'agent-4' })
    const second = await runTool(host, { defer: true })
    expect(resultText(second)).toContain('[Tasks | ready 0, claimed 1, blocked 0]')
    expect(resultText(second)).toContain('- task-3 (任务 3) → agent-4')
  })

  it('R34 task changes do not bypass the member cooldown', async () => {
    const host = fixture()
    vi.setSystemTime(0)
    await push(host)
    host.boardTasks.push(task(1))
    vi.setSystemTime(60_000)
    const accepted = { kind: 'enter' as const, messages: [EXISTING] }
    expect(await step(host, undefined, () => Promise.resolve(accepted))).toBe(accepted)
    vi.setSystemTime(180_000)
    expect(await push(host)).toContain('[Tasks | ready 1')
  })

  it('keeps workers unlisted', async () => {
    const host = fixture()
    host.boardTasks.push(task(1))
    expect(await push(host, host.author)).toBeUndefined()
    expect(host.agentTeams.isEnabled).not.toHaveBeenCalled()
  })
})
