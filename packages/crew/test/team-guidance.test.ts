import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { SubagentError } from '@deepseek-ai/dsh-subagent'
import { SystemPrompt, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { afterEach, describe, expect, it } from 'vitest'
import { apply } from '../src/index.js'

const VALID_POLICY = `routes:
  execute:
    desc: execution
    candidates:
      - provider: provider-a
        model: model-a
`

const INVALID_POLICY = `routes: {}
`

const GUIDANCE = 'Proactive delegation'
const ROUTE_TABLE = "Delegation routes from the user's crew configuration"
const DISABLED_NOTICE = 'Delegation is disabled'

type TeamState = 'on' | 'off' | 'missing' | 'unauthorized'

interface FixtureOptions {
  team?: TeamState
  provider?: boolean
  policy?: 'valid' | 'invalid'
}

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

async function fixture(options: FixtureOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-crew-guidance-'))
  const configFile = join(directory, 'crew.yaml')
  await writeFile(configFile, options.policy === 'invalid' ? INVALID_POLICY : VALID_POLICY)

  const ctx = new Context()
  const state = { team: options.team ?? 'on' }
  const root = { id: SessionId('session-root') } as Agent
  const child = { id: SessionId('session-child') } as Agent
  const provider = {
    name: 'spawn',
    capabilities: { agentOptions: true },
    prepareContinuable: () => undefined,
  }

  ctx.plugin(SystemPrompt, {
    includeHarnessIdentity: false,
    personaPrefix: '',
    personaSuffix: '',
  })
  ctx.provide('tools', { register: () => () => {} })
  ctx.provide('llm', { resolveCallConfig: async (callConfig: LlmCallConfig) => callConfig })
  ctx.provide('workingDirectory', { get: () => directory })
  ctx.provide('tokenMeter', { contextPressure: () => ({}) })
  ctx.provide('sessionQuery', { inspectSession: async () => ({}) })
  ctx.provide('subagents', {
    getProvider: () => (options.provider === false ? undefined : provider),
    resolveMaxDepth: () => undefined,
    listDescendants: async () => [],
    rootOf: (agent: Agent) => {
      if (state.team === 'unauthorized') {
        throw new SubagentError('agent has no active runtime owner', 'UNAUTHORIZED')
      }
      return agent.id === child.id ? root : agent
    },
  })
  if (state.team !== 'missing') {
    ctx.provide('agentTeams', {
      isEnabled: () => state.team === 'on',
      listTasks: () => [],
    })
  }
  await apply(ctx, { provider: 'spawn', configFile })

  cleanups.push(async () => {
    await ctx.fiber.dispose()
    await rm(directory, { force: true, recursive: true })
  })

  return {
    state,
    root,
    child,
    prompt: async (agent: Agent = root): Promise<string> =>
      renderPrompt(await ctx.systemPrompt.assemble({ agent, scope: agent })),
  }
}

describe('proactive team collaboration guidance', () => {
  it('reaches a Team-enabled root request before any member exists, exactly once', async () => {
    const { prompt } = await fixture({ team: 'on' })
    const text = await prompt()
    expect(text).toContain(GUIDANCE)
    expect(text.split(GUIDANCE)).toHaveLength(2)
    expect(text).toContain(ROUTE_TABLE)
  })

  it('follows a Team switch on the next prepared request', async () => {
    const { state, prompt } = await fixture({ team: 'off' })
    expect(await prompt()).not.toContain(GUIDANCE)

    state.team = 'on'
    expect(await prompt()).toContain(GUIDANCE)

    state.team = 'off'
    expect(await prompt()).not.toContain(GUIDANCE)
  })

  it('omits the guidance for a subagent while keeping the route table', async () => {
    const { child, prompt } = await fixture({ team: 'on' })
    const text = await prompt(child)
    expect(text).not.toContain(GUIDANCE)
    expect(text).toContain(ROUTE_TABLE)
  })

  it('omits the guidance when the Team service is absent', async () => {
    const { prompt } = await fixture({ team: 'missing' })
    const text = await prompt()
    expect(text).not.toContain(GUIDANCE)
    expect(text).toContain(ROUTE_TABLE)
  })

  it('omits the guidance when no delegation provider is available', async () => {
    const { prompt } = await fixture({ team: 'on', provider: false })
    const text = await prompt()
    expect(text).not.toContain(GUIDANCE)
    expect(text).not.toContain(ROUTE_TABLE)
  })

  it('keeps the disabled-policy notice without the guidance when the route file is unusable', async () => {
    const { prompt } = await fixture({ team: 'on', policy: 'invalid' })
    const text = await prompt()
    expect(text).not.toContain(GUIDANCE)
    expect(text).toContain(DISABLED_NOTICE)
  })

  it('omits the guidance for an agent without a live runtime owner', async () => {
    const { prompt } = await fixture({ team: 'unauthorized' })
    expect(await prompt()).not.toContain(GUIDANCE)
  })
})
