import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apply } from '../src/index.js'

const POLICY = `routes:
  execute:
    desc: Implements code changes.
    candidates:
      - provider: provider-a
        model: model-a
        reasoningEffort: high
`

const DELEGATION = { route: 'execute', description: 'isolated worker', prompt: 'change one file' }
const ROLE = { route: 'execute', description: 'isolated worker', role: 'Edit one checkout.' }

interface StartRequest {
  cwd?: string
}

interface FakeExec {
  agent: { id: string }
  signal: AbortSignal
}

interface FakeTool {
  name: string
  parameters: {
    properties: Record<string, { type?: string }>
    required: readonly string[]
  }
  execute(args: Record<string, unknown>, exec: FakeExec): Promise<unknown>
}

interface Fixture {
  tool(name: string): FakeTool
  starts: StartRequest[]
}

async function makeFixture(configFile: string): Promise<Fixture> {
  const registered = new Map<string, FakeTool>()
  const starts: StartRequest[] = []
  const listeners = new Map<string, ((payload: unknown) => void)[]>()
  const provider = {
    name: 'spawn',
    capabilities: { agentOptions: true },
    prepareContinuable: () => undefined,
  }
  const ctx = {
    logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
    get: () => undefined,
    on(event: string, listener: (payload: unknown) => void) {
      const entries = listeners.get(event) ?? []
      entries.push(listener)
      listeners.set(event, entries)
      return () => {}
    },
    effect(run: () => unknown) {
      run()
    },
    provide: () => () => {},
    inject(_dependencies: string[], onReady: (scoped: unknown) => void) {
      onReady({
        effect: (run: () => unknown) => run(),
        webServer: { register: () => () => {} },
      })
    },
    llm: { resolveCallConfig: async (callConfig: unknown) => callConfig },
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
  }
}

function caller(): FakeExec {
  return { agent: { id: 'parent-agent' }, signal: new AbortController().signal }
}

let directory: string
let configFile: string

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-crew-cwd-'))
  configFile = join(directory, 'crew.yaml')
  await writeFile(configFile, POLICY)
})

afterAll(async () => {
  await rm(directory, { force: true, recursive: true })
})

describe('worker working directory', () => {
  it('declares cwd as an optional string parameter on both delegation tools', async () => {
    const fixture = await makeFixture(configFile)
    for (const toolName of ['subagent', 'create_agent']) {
      const tool = fixture.tool(toolName)
      expect(tool.parameters.properties.cwd?.type).toBe('string')
      expect(tool.parameters.required).not.toContain('cwd')
    }
  })

  it('forwards an absolute cwd into the child start request', async () => {
    const fixture = await makeFixture(configFile)
    await fixture.tool('subagent').execute({ ...DELEGATION, cwd: '/tmp/abs-dir' }, caller())
    expect(fixture.starts).toHaveLength(1)
    expect(fixture.starts[0]?.cwd).toBe('/tmp/abs-dir')
  })

  it('forwards a relative cwd verbatim because the host resolves it', async () => {
    const fixture = await makeFixture(configFile)
    await fixture
      .tool('subagent')
      .execute({ ...DELEGATION, run_in_background: false, cwd: '.agents/workspaces/w1' }, caller())
    expect(fixture.starts[0]?.cwd).toBe('.agents/workspaces/w1')
  })

  it('keeps the cwd key out of the request when the caller passes none', async () => {
    const fixture = await makeFixture(configFile)
    await fixture.tool('subagent').execute(DELEGATION, caller())
    expect(fixture.starts).toHaveLength(1)
    expect(fixture.starts[0]).not.toHaveProperty('cwd')
  })

  it('forwards cwd from create_agent into the child start request', async () => {
    const fixture = await makeFixture(configFile)
    await fixture.tool('create_agent').execute({ ...ROLE, cwd: '.agents/workspaces/w2' }, caller())
    expect(fixture.starts[0]?.cwd).toBe('.agents/workspaces/w2')
  })

  it('keeps the cwd key out of a create_agent request without cwd', async () => {
    const fixture = await makeFixture(configFile)
    await fixture.tool('create_agent').execute(ROLE, caller())
    expect(fixture.starts).toHaveLength(1)
    expect(fixture.starts[0]).not.toHaveProperty('cwd')
  })
})
