import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { apply, parseCrewPolicy, selectRoute, type RouteSelectionContext } from '../src/index.js'
import { createRouteFailover, type FailoverTarget, type RouteFailover } from '../src/failover.js'
import type { CrewPolicy } from '../src/protocol.js'

const ROUTE = 'execute'
const SIGNAL = new AbortController().signal

interface Candidate {
  provider: string
  model: string
  preset?: string
  reasoningEffort?: string
}

function policyOf(...candidates: Candidate[]): CrewPolicy {
  return parseCrewPolicy({ routes: { [ROUTE]: { desc: 'test route', candidates } } })
}

interface FakeRouteContext extends RouteSelectionContext {
  failing: Set<string>
  exhausted: Set<string>
}

function fakeContext(): FakeRouteContext {
  const failing = new Set<string>()
  const exhausted = new Set<string>()
  return {
    failing,
    exhausted,
    llm: {
      async resolveCallConfig(config: LlmCallConfig) {
        if (failing.has(config.provider)) throw new Error('unavailable')
        return config
      },
    },
    logger: { warn: () => {} },
    get(name: string) {
      if (name !== 'planUsage') return undefined
      return {
        async get(provider: string) {
          return exhausted.has(provider)
            ? { fiveHour: { percent: 100, resetAt: Date.now() + 60_000 } }
            : { fiveHour: { percent: 5 } }
        },
      }
    },
  }
}

function makeFailover(ctx: RouteSelectionContext, policy: () => CrewPolicy | undefined) {
  const warn = vi.fn<(message: string, ...args: unknown[]) => void>()
  const failover = createRouteFailover({ ctx, policy, warn })
  return { failover, warn }
}

async function recordChild(
  failover: RouteFailover,
  ctx: RouteSelectionContext,
  policy: CrewPolicy,
  childId = 'child-1',
): Promise<void> {
  const selection = await selectRoute(ctx, policy, ROUTE, SIGNAL)
  failover.record(childId, ROUTE, selection)
}

describe('candidate failover', () => {
  it('moves past a failing and an exhausted candidate to the next usable one', async () => {
    const ctx = fakeContext()
    const policy = policyOf(
      { provider: 'provider-a', model: 'model-a' },
      { provider: 'provider-b', model: 'model-b' },
      { provider: 'provider-c', model: 'model-c' },
      { provider: 'provider-d', model: 'model-d', reasoningEffort: 'high' },
    )
    const { failover, warn } = makeFailover(ctx, () => policy)
    await recordChild(failover, ctx, policy)
    ctx.failing.add('provider-b')
    ctx.exhausted.add('provider-c')
    await expect(failover.advance('child-1')).resolves.toEqual({
      provider: 'provider-d',
      model: 'model-d',
      reasoningEffort: 'high',
    })
    await expect(failover.advance('child-1')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('returns undefined on total failure and keeps the recorded position', async () => {
    const ctx = fakeContext()
    const policy = policyOf(
      { provider: 'provider-a', model: 'model-a' },
      { provider: 'provider-b', model: 'model-b' },
      { provider: 'provider-c', model: 'model-c' },
    )
    const { failover, warn } = makeFailover(ctx, () => policy)
    await recordChild(failover, ctx, policy)
    ctx.failing.add('provider-b')
    ctx.exhausted.add('provider-c')
    await expect(failover.advance('child-1')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    const message = String(warn.mock.calls[0]?.[0])
    expect(message).toContain('child-1')
    expect(message).toContain('provider-b/model-b')
    expect(message).toContain('provider-c/model-c')
    ctx.failing.clear()
    ctx.exhausted.clear()
    await expect(failover.advance('child-1')).resolves.toEqual({
      provider: 'provider-b',
      model: 'model-b',
    })
  })

  it('returns undefined for an unknown child and for an unusable policy', async () => {
    const ctx = fakeContext()
    const policy = policyOf(
      { provider: 'provider-a', model: 'model-a' },
      { provider: 'provider-b', model: 'model-b' },
    )
    const known = makeFailover(ctx, () => policy)
    await recordChild(known.failover, ctx, policy)
    await expect(known.failover.advance('missing')).resolves.toBeUndefined()
    expect(known.warn).not.toHaveBeenCalled()
    const absent = makeFailover(ctx, () => undefined)
    await recordChild(absent.failover, ctx, policy)
    await expect(absent.failover.advance('child-1')).resolves.toBeUndefined()
    expect(absent.warn).not.toHaveBeenCalled()
  })

  it('skips a preset-less child candidate that carries a preset', async () => {
    const ctx = fakeContext()
    const policy = policyOf(
      { provider: 'provider-a', model: 'model-a' },
      { provider: 'acp-qoder', model: 'model-b', preset: 'acp-qoder' },
    )
    const { failover, warn } = makeFailover(ctx, () => policy)
    await recordChild(failover, ctx, policy)
    await expect(failover.advance('child-1')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('does not match the original candidate')
  })

  it('skips a different acp preset but accepts the same one', async () => {
    const ctx = fakeContext()
    const policy = policyOf(
      { provider: 'acp-qoder', model: 'model-a', preset: 'acp-qoder' },
      { provider: 'acp-claude', model: 'model-b', preset: 'acp-claude' },
      { provider: 'acp-qoder', model: 'model-c', preset: 'acp-qoder' },
    )
    const { failover, warn } = makeFailover(ctx, () => policy)
    await recordChild(failover, ctx, policy)
    await expect(failover.advance('child-1')).resolves.toEqual({
      provider: 'acp-qoder',
      model: 'model-c',
    })
    expect(warn).not.toHaveBeenCalled()
  })

  it('walks forward one candidate per advance without repeating', async () => {
    const ctx = fakeContext()
    const policy = policyOf(
      { provider: 'provider-a', model: 'model-a' },
      { provider: 'provider-b', model: 'model-b' },
      { provider: 'provider-c', model: 'model-c' },
    )
    const { failover } = makeFailover(ctx, () => policy)
    await recordChild(failover, ctx, policy)
    await expect(failover.advance('child-1')).resolves.toEqual({
      provider: 'provider-b',
      model: 'model-b',
    })
    await expect(failover.advance('child-1')).resolves.toEqual({
      provider: 'provider-c',
      model: 'model-c',
    })
  })

  it('evicts the oldest child when the registry is full', async () => {
    const ctx = fakeContext()
    const policy = policyOf(
      { provider: 'provider-a', model: 'model-a' },
      { provider: 'provider-b', model: 'model-b' },
    )
    const { failover } = makeFailover(ctx, () => policy)
    const selection = await selectRoute(ctx, policy, ROUTE, SIGNAL)
    for (let index = 0; index < 257; index += 1)
      failover.record(`child-${String(index)}`, ROUTE, selection)
    await expect(failover.advance('child-0')).resolves.toBeUndefined()
    await expect(failover.advance('child-256')).resolves.toEqual({
      provider: 'provider-b',
      model: 'model-b',
    })
  })
})

describe('selectRoute regression', () => {
  it('keeps the three availability judgments and reports them in order', async () => {
    const ctx = fakeContext()
    ctx.failing.add('provider-b')
    ctx.exhausted.add('provider-c')
    const policy = policyOf(
      { provider: 'acp-qoder', model: 'model-a' },
      { provider: 'provider-b', model: 'model-b' },
      { provider: 'provider-c', model: 'model-c' },
      { provider: 'provider-d', model: 'model-d' },
    )
    const selection = await selectRoute(ctx, policy, ROUTE, SIGNAL)
    expect(selection.target.provider).toBe('provider-d')
    expect(selection.index).toBe(3)
    expect(selection.skipped.map((skip) => skip.reason)).toEqual([
      'acp preset missing',
      'route unavailable (unavailable)',
      'coding-plan window exhausted',
    ])
  })

  it('keeps the no-candidate error text', async () => {
    const ctx = fakeContext()
    ctx.failing.add('provider-b')
    const policy = policyOf(
      { provider: 'acp-qoder', model: 'model-a' },
      { provider: 'provider-b', model: 'model-b' },
    )
    await expect(selectRoute(ctx, policy, ROUTE, SIGNAL)).rejects.toThrow(
      'crew: no approved candidate for route "execute" can serve this delegation: acp-qoder/model-a (acp preset missing), provider-b/model-b (route unavailable (unavailable))',
    )
  })

  it('starts at the first candidate unless from says otherwise', async () => {
    const ctx = fakeContext()
    const policy = policyOf(
      { provider: 'provider-a', model: 'model-a' },
      { provider: 'provider-b', model: 'model-b' },
    )
    const omitted = await selectRoute(ctx, policy, ROUTE, SIGNAL)
    const empty = await selectRoute(ctx, policy, ROUTE, SIGNAL, {})
    const fromOne = await selectRoute(ctx, policy, ROUTE, SIGNAL, { from: 1 })
    expect(omitted.index).toBe(0)
    expect(empty.index).toBe(0)
    expect(fromOne.index).toBe(1)
    expect(fromOne.target.provider).toBe('provider-b')
  })

  it('records candidates rejected by accept', async () => {
    const ctx = fakeContext()
    const policy = policyOf(
      { provider: 'provider-a', model: 'model-a' },
      { provider: 'provider-b', model: 'model-b' },
    )
    await expect(selectRoute(ctx, policy, ROUTE, SIGNAL, { accept: () => false })).rejects.toThrow(
      '(does not match the original candidate)',
    )
  })
})

interface StartRequest {
  route?: string
}

interface FakeTool {
  name: string
  execute(args: Record<string, unknown>, exec: unknown): Promise<Record<string, unknown>>
}

interface ApplyFixture {
  tool(name: string): FakeTool
  advance(childId: string): Promise<FailoverTarget | undefined>
  starts: StartRequest[]
}

const POLICY = `routes:
  execute:
    desc: A plain route.
    candidates:
      - provider: provider-a
        model: model-a
      - provider: provider-b
        model: model-b
  fallback:
    desc: A route with one skipped candidate.
    candidates:
      - provider: acp-qoder
        model: model-x
      - provider: provider-b
        model: model-b
`

async function makeApplyFixture(configFile: string): Promise<ApplyFixture> {
  const registered = new Map<string, FakeTool>()
  const starts: StartRequest[] = []
  const services = new Map<string, unknown>()
  const provider = {
    name: 'spawn',
    capabilities: { agentOptions: true },
    prepareContinuable: () => undefined,
  }
  const ctx = {
    logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
    get: () => undefined,
    on: () => () => {},
    effect(run: () => unknown) {
      run()
    },
    provide(name: string, value: unknown) {
      services.set(name, value)
      return () => {}
    },
    inject(_dependencies: string[], ready: (scoped: unknown) => void) {
      ready({
        effect: (run: () => unknown) => run(),
        webServer: { register: () => () => {} },
      })
    },
    llm: { resolveCallConfig: async (config: LlmCallConfig) => config },
    tools: {
      register(tool: FakeTool) {
        registered.set(tool.name, tool)
        return () => {}
      },
    },
    subagents: {
      getProvider: () => provider,
      resolveMaxDepth: () => undefined,
      async startActivation(spec: StartRequest) {
        starts.push(spec)
        return {
          childId: `child-${String(starts.length)}`,
          messageId: 'message-1',
          result: Promise.resolve({ stopReason: 'completed', output: [] }),
          dispose: async () => {},
        }
      },
    },
    systemPrompt: { getSectionOrder: () => 0, section: () => () => {} },
  }
  await apply(ctx as unknown as Context, { provider: 'spawn', configFile })
  const service = services.get('crew') as
    | { advance(childId: string): Promise<FailoverTarget | undefined> }
    | undefined
  if (service === undefined) throw new Error('crew service was not registered')
  return {
    starts,
    tool(name) {
      const found = registered.get(name)
      if (found === undefined) throw new Error(`tool ${name} was not registered`)
      return found
    },
    advance: (childId) => service.advance(childId),
  }
}

const CALLER = { agent: { id: 'parent-agent' }, signal: new AbortController().signal }

let directory: string
let configFile: string

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-crew-failover-'))
  configFile = join(directory, 'crew.yaml')
  await writeFile(configFile, POLICY)
})

afterAll(async () => {
  await rm(directory, { force: true, recursive: true })
})

describe('recording started children', () => {
  it('records subagent, foreground and create_agent children for advance', async () => {
    const fixture = await makeApplyFixture(configFile)
    await fixture
      .tool('subagent')
      .execute({ route: ROUTE, description: 'background', prompt: 'do it' }, CALLER)
    await fixture.tool('subagent').execute(
      {
        route: ROUTE,
        description: 'foreground',
        prompt: 'do it',
        run_in_background: false,
      },
      CALLER,
    )
    await fixture
      .tool('create_agent')
      .execute({ route: ROUTE, description: 'keeper', role: 'stay ready' }, CALLER)
    expect(fixture.starts).toHaveLength(3)
    for (const childId of ['child-1', 'child-2', 'child-3']) {
      await expect(fixture.advance(childId)).resolves.toEqual({
        provider: 'provider-b',
        model: 'model-b',
      })
    }
    await expect(fixture.advance('unknown-child')).resolves.toBeUndefined()
  })

  it('keeps the skip notice text unchanged', async () => {
    const fixture = await makeApplyFixture(configFile)
    const result = await fixture
      .tool('subagent')
      .execute({ route: 'fallback', description: 'job', prompt: 'do it' }, CALLER)
    expect(result.notice).toBe(
      'route "fallback" ran on provider-b/model-b after skipping acp-qoder/model-x (acp preset missing)',
    )
  })
})
