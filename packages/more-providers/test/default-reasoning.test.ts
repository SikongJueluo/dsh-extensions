/** @module dsh-more-providers/test/default-reasoning */
import type { LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import type { PiAiAdapterOptions } from '@deepseek-ai/dsh-llm-pi-ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveConfig } from '../src/config.js'
import { FailoverPiAiAdapter } from '../src/providers/failover.js'
import { buildRoutes } from '../src/providers/registry.js'
import { toProviderSpecs } from '../src/providers/spec.js'
import {
  cleanupYamlFiles,
  createHarness,
  disposeTracked,
  registeredAdapter,
  waitFor,
} from './helpers.js'

const ENV_KEY = 'MORE_PROVIDERS_DEFAULT_REASONING_TEST_KEY'
const AUTH: PiAiAdapterOptions['auth'] = {
  credentials: {
    read: async () => undefined,
    list: async () => [],
    modify: async () => undefined,
    delete: async () => {},
  },
  authContext: {
    env: async () => undefined,
    fileExists: async () => false,
  },
}
const LOG = { info: () => undefined, warn: () => undefined, error: () => undefined }

afterEach(async () => {
  await disposeTracked()
  await cleanupYamlFiles()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function adapterFor(defaults: Record<string, unknown>, local: unknown) {
  vi.stubEnv(ENV_KEY, 'test-key')
  const resolved = resolveConfig({
    defaults,
    providers: {
      gateway: {
        kind: 'custom',
        api: 'openai-responses',
        baseURL: 'https://gateway.invalid/v1',
        apiKeyEnv: ENV_KEY,
        models: [
          { id: 'gpt-supported', reasoning: ['low', 'high'] },
          { id: 'gpt-unsupported', reasoning: ['low'] },
        ],
        modelDefaults: local,
      },
    },
  })
  const built = await buildRoutes(toProviderSpecs(resolved), LOG)
  const adapter = new FailoverPiAiAdapter({
    profiles: () => built.profiles,
    resolveApiKey: async () => 'key',
    auth: AUTH,
    pools: () => new Map(),
    defaultReasoning: built.defaultReasoning,
  })
  return { adapter, built }
}

describe('default reasoning policy', () => {
  it('publishes the same supported per-model default from resolveModel and prepareCall', async () => {
    const { adapter } = await adapterFor(
      { modelDefaults: [{ match: '^gpt-', defaultReasoning: 'medium' }] },
      [{ match: 'supported$', defaultReasoning: 'high' }],
    )

    await expect(adapter.resolveModel('gateway', 'gpt-supported')).resolves.toMatchObject({
      reasoning: { defaultEffort: 'high' },
    })
    const call = await adapter.prepareCall('gateway', 'gpt-supported')
    expect(call.model.reasoning?.defaultEffort).toBe('high')
  })

  it('keeps the adapter default when the configured effort is unsupported', async () => {
    const unsupportedCalls: [string, string, string][] = []
    const onUnsupportedDefaultReasoning = (
      provider: string,
      model: string,
      effort: string,
    ): void => {
      unsupportedCalls.push([provider, model, effort])
    }
    vi.stubEnv(ENV_KEY, 'test-key')
    const resolved = resolveConfig({
      defaults: { modelDefaults: [{ match: '^gpt-', defaultReasoning: 'high' }] },
      providers: {
        gateway: {
          kind: 'custom',
          api: 'openai-responses',
          baseURL: 'https://gateway.invalid/v1',
          apiKeyEnv: ENV_KEY,
          models: [{ id: 'gpt-unsupported', reasoning: ['low'] }],
        },
      },
    })
    const built = await buildRoutes(toProviderSpecs(resolved), LOG)
    const adapter = new FailoverPiAiAdapter({
      profiles: () => built.profiles,
      resolveApiKey: async () => 'key',
      auth: AUTH,
      pools: () => new Map(),
      defaultReasoning: built.defaultReasoning,
      onUnsupportedDefaultReasoning,
    })

    await expect(adapter.resolveModel('gateway', 'gpt-unsupported')).resolves.toMatchObject({
      reasoning: { efforts: [{ id: 'low' }] },
    })
    expect(unsupportedCalls).toContainEqual(['gateway', 'gpt-unsupported', 'high'])
  })

  it('applies policy to static models even when the legacy metadata rule is catalog-only', async () => {
    const { adapter, built } = await adapterFor(
      { modelDefaults: [{ match: '^gpt-', defaultReasoning: 'high', contextWindow: 300000 }] },
      undefined,
    )

    const model = built.profiles
      .get('gateway')
      ?.piProvider?.getModels()
      .find((entry) => entry.id === 'gpt-supported')
    expect(model?.contextWindow).toBe(131072)
    await expect(adapter.resolveModel('gateway', 'gpt-supported')).resolves.toMatchObject({
      reasoning: { defaultEffort: 'high' },
    })
  })

  it('applies global ChatGPT defaults and the provider rule through the registered adapter', async () => {
    const harness = await createHarness({
      yaml: [
        'defaults:',
        '  modelDefaults:',
        "    - match: '^gpt-'",
        '      defaultReasoning: medium',
        'providers:',
        '  chatgpt:',
        '    kind: chatgpt',
        '    modelDefaults:',
        "      - match: '-override$'",
        '        defaultReasoning: low',
      ].join('\n'),
    })
    await waitFor(
      () => harness.llm.adapters.some((entry) => entry.providers.includes('chatgpt')),
      'the ChatGPT adapter to mount',
    )
    const adapter = registeredAdapter(harness.llm, 'chatgpt') as unknown as {
      resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo>
    }

    await expect(adapter.resolveModel('chatgpt', 'gpt-override')).resolves.toMatchObject({
      reasoning: { defaultEffort: 'low' },
    })
    await expect(adapter.resolveModel('chatgpt', 'gpt-global')).resolves.toMatchObject({
      reasoning: { defaultEffort: 'medium' },
    })
  })
})
