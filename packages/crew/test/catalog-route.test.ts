import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { readCatalogView, type CatalogSource } from '../src/catalog-route.js'

interface FakeModel {
  id: string
  name: string
  efforts?: readonly { id: string; name: string; description?: string }[]
  defaultEffort?: string
}

interface FakeOptions {
  models?: readonly FakeModel[]
  listError?: Error
  resolveError?: Error
}

const PROVIDERS = [
  { id: 'command-code', name: 'Command Code' },
  { id: 'acp-qoder', name: 'Qoder' },
]

function fakeSource(options: FakeOptions = {}): CatalogSource {
  const models = options.models ?? [{ id: 'model-a', name: 'Model A' }]
  return {
    llm: {
      listProviders: () => PROVIDERS,
      listModels: async (provider) => {
        if (options.listError !== undefined) throw options.listError
        return models.map((model) => ({ provider, id: model.id, name: model.name }))
      },
      resolveModelInfo: async (provider, id) => {
        if (options.resolveError !== undefined) throw options.resolveError
        const model = models.find((entry) => entry.id === id)
        if (model === undefined) throw new Error(`unknown model ${id}`)
        if (model.efforts === undefined) return { provider, id, name: model.name }
        const reasoning = {
          efforts: model.efforts.map((effort) => ({
            id: ReasoningEffortId(effort.id),
            name: effort.name,
            ...(effort.description === undefined ? {} : { description: effort.description }),
          })),
          ...(model.defaultEffort === undefined
            ? {}
            : { defaultEffort: ReasoningEffortId(model.defaultEffort) }),
        }
        return { provider, id, name: model.name, reasoning }
      },
    },
  }
}

describe('readCatalogView', () => {
  it('lists the live providers', async () => {
    const outcome = await readCatalogView(fakeSource())
    expect(outcome.status).toBe(200)
    if (outcome.status !== 200 || !('providers' in outcome.body)) throw new Error('no providers')
    expect(outcome.body.providers).toEqual(PROVIDERS)
  })

  it('maps models with their efforts and default effort', async () => {
    const source = fakeSource({
      models: [
        {
          id: 'model-a',
          name: 'Model A',
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High', description: 'Deepest' },
          ],
          defaultEffort: 'high',
        },
      ],
    })
    const outcome = await readCatalogView(source, 'command-code')
    expect(outcome.status).toBe(200)
    if (outcome.status !== 200 || !('models' in outcome.body)) throw new Error('no models')
    expect(outcome.body.models).toEqual([
      {
        id: 'model-a',
        name: 'Model A',
        efforts: [
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High', description: 'Deepest' },
        ],
        defaultEffort: 'high',
      },
    ])
  })

  it('reports a model without reasoning metadata as having no efforts', async () => {
    const outcome = await readCatalogView(fakeSource(), 'command-code')
    expect(outcome.status).toBe(200)
    if (outcome.status !== 200 || !('models' in outcome.body)) throw new Error('no models')
    expect(outcome.body.models[0]).toEqual({ id: 'model-a', name: 'Model A', efforts: [] })
  })

  it('rejects an unknown provider', async () => {
    const outcome = await readCatalogView(fakeSource(), 'missing')
    expect(outcome).toEqual({ status: 404, body: { error: 'unknown provider' } })
  })

  it('reports a catalog read failure as a bad gateway', async () => {
    const outcome = await readCatalogView(
      fakeSource({ listError: new Error('catalog down') }),
      'command-code',
    )
    expect(outcome).toEqual({ status: 502, body: { error: 'catalog down' } })
  })

  it('reports a model metadata failure as a bad gateway', async () => {
    const outcome = await readCatalogView(
      fakeSource({ resolveError: new Error('metadata down') }),
      'command-code',
    )
    expect(outcome).toEqual({ status: 502, body: { error: 'metadata down' } })
  })
})
