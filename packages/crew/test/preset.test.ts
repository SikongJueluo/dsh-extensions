import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { apply, parseCrewPolicy, selectRoute, type RouteSelectionContext } from '../src/index.js'

const POLICY = `routes:
  acp:
    desc: An ACP candidate with its preset.
    candidates:
      - provider: acp-qoder
        model: qwen3-coder
        preset: acp-qoder
  fallback:
    desc: An ACP candidate without a preset, then a plain one.
    candidates:
      - provider: acp-qoder
        model: qwen3-coder
      - provider: command-code
        model: deepseek/deepseek-v4.1-flash
  plain:
    desc: A plain candidate.
    candidates:
      - provider: command-code
        model: deepseek/deepseek-v4.1-flash
`

interface StartRequest {
  agentPreset?: string
}

interface FakeTool {
  name: string
  execute(args: Record<string, unknown>, exec: unknown): Promise<Record<string, unknown>>
}

interface Fixture {
  tool(name: string): FakeTool
  starts: StartRequest[]
  dispose(): void
}

function selectionContext(): RouteSelectionContext {
  return {
    llm: {
      resolveCallConfig: async (config: LlmCallConfig) => config,
    },
    logger: { warn: () => {} },
    get: () => undefined,
  }
}

async function makeFixture(configFile: string): Promise<Fixture> {
  const registered = new Map<string, FakeTool>()
  const starts: StartRequest[] = []
  const disposers: (() => void)[] = []
  const effect = (run: () => unknown): void => {
    const dispose = run()
    if (typeof dispose === 'function') disposers.push(dispose as () => void)
  }
  const provider = {
    name: 'spawn',
    capabilities: { agentOptions: true },
    prepareContinuable: () => undefined,
  }
  const ctx = {
    logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
    get: () => undefined,
    on: () => () => {},
    effect,
    provide: () => () => {},
    inject(_dependencies: string[], ready: (scoped: unknown) => void) {
      ready({ effect, webServer: { register: () => () => {} } })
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
          childId: 'child-1',
          messageId: 'message-1',
          result: Promise.resolve({ stopReason: 'completed', output: [] }),
          dispose: async () => {},
        }
      },
    },
    systemPrompt: { getSectionOrder: () => 0, section: () => () => {} },
  }
  await apply(ctx as unknown as Context, { provider: 'spawn', configFile })
  return {
    starts,
    tool(name) {
      const found = registered.get(name)
      if (found === undefined) throw new Error(`tool ${name} was not registered`)
      return found
    },
    dispose() {
      for (const disposer of disposers) disposer()
    },
  }
}

const CALLER = { agent: { id: 'parent-agent' }, signal: new AbortController().signal }

let directory: string
let configFile: string
let fixture: Fixture | undefined

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-crew-preset-'))
  configFile = join(directory, 'crew.yaml')
  await writeFile(configFile, POLICY)
})

afterEach(() => {
  fixture?.dispose()
  fixture = undefined
})

afterAll(async () => {
  await rm(directory, { force: true, recursive: true })
})

describe('preset parsing', () => {
  it('keeps a candidate preset', () => {
    const policy = parseCrewPolicy({
      routes: { acp: { desc: 'x', candidates: [{ provider: 'p', model: 'm', preset: 'p' }] } },
    })
    expect(policy.routes.acp?.candidates[0]?.preset).toBe('p')
  })

  it('rejects an empty preset instead of dropping it', () => {
    expect(() =>
      parseCrewPolicy({
        routes: { acp: { desc: 'x', candidates: [{ provider: 'p', model: 'm', preset: ' ' }] } },
      }),
    ).toThrow(/preset/u)
  })
})

describe('acp candidate selection', () => {
  it('skips an acp candidate without a preset and falls through', async () => {
    const policy = parseCrewPolicy({
      routes: {
        fallback: {
          desc: 'x',
          candidates: [
            { provider: 'acp-qoder', model: 'm' },
            { provider: 'command-code', model: 'm2' },
          ],
        },
      },
    })
    const selection = await selectRoute(
      selectionContext(),
      policy,
      'fallback',
      new AbortController().signal,
    )
    expect(selection.target.provider).toBe('command-code')
    expect(selection.skipped[0]?.reason).toBe('acp preset missing')
  })

  it('fails naming the missing preset when no candidate is left', async () => {
    const policy = parseCrewPolicy({
      routes: { acp: { desc: 'x', candidates: [{ provider: 'acp-qoder', model: 'm' }] } },
    })
    await expect(
      selectRoute(selectionContext(), policy, 'acp', new AbortController().signal),
    ).rejects.toThrow(/acp-qoder\/m \(acp preset missing\)/u)
  })
})

describe('activation preset', () => {
  it('passes the candidate preset to startActivation', async () => {
    fixture = await makeFixture(configFile)
    await fixture
      .tool('subagent')
      .execute({ route: 'acp', description: 'acp run', prompt: 'do it' }, CALLER)
    expect(fixture.starts[0]?.agentPreset).toBe('acp-qoder')
  })

  it('omits agentPreset without a configured preset', async () => {
    fixture = await makeFixture(configFile)
    await fixture
      .tool('subagent')
      .execute({ route: 'plain', description: 'plain run', prompt: 'do it' }, CALLER)
    expect(fixture.starts[0]).not.toHaveProperty('agentPreset')
  })

  it('falls through inside the tool and reports the skip', async () => {
    fixture = await makeFixture(configFile)
    const result = await fixture
      .tool('subagent')
      .execute({ route: 'fallback', description: 'fallback run', prompt: 'do it' }, CALLER)
    expect(fixture.starts[0]).not.toHaveProperty('agentPreset')
    expect(result.provider).toBe('command-code')
    expect(String(result.notice)).toContain('acp preset missing')
  })
})
