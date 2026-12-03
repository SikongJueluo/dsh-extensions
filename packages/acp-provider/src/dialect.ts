import { LlmError } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import { configSelect } from './config-options.js'
import type { AcpCatalog, AcpCatalogModel, AcpDialect } from './types.js'

const id = z.string().min(1)
const modelState = z.object({
  models: z
    .object({
      currentModelId: id,
      availableModels: z.array(z.object({ modelId: id, name: z.string() })),
    })
    .nullish(),
})

function advertisedModels(sessionNew: unknown) {
  const { models } = modelState.parse(sessionNew)
  if (!models)
    throw new LlmError('ACP session did not advertise a model catalog', 'INVALID_CATALOG')
  return {
    current: models.currentModelId,
    entries: models.availableModels.map(({ modelId, name }) => ({ id: modelId, name })),
  }
}

export function parseCatalog(sessionNew: unknown): AcpCatalog {
  const model = configSelect(sessionNew, 'model') ?? advertisedModels(sessionNew)
  const levels = configSelect(sessionNew, 'thought_level')
  return {
    models: model.entries.map((entry) =>
      entry.id === model.current && levels
        ? { ...entry, efforts: levels.entries, defaultEffort: levels.current }
        : entry,
    ),
    defaultModel: model.current,
    ...(levels ? { defaultEffort: levels.current } : {}),
  }
}

function antigravityCatalog(sessionNew: unknown): AcpCatalog {
  const model = configSelect(sessionNew, 'model')
  const levels = configSelect(sessionNew, 'thought_level')
  if (!model) throw new LlmError('Antigravity catalog requires model options', 'INVALID_CATALOG')
  const variants = new Set(advertisedModels(sessionNew).entries.map((entry) => entry.id))
  const models: AcpCatalogModel[] = []
  for (const base of model.entries) {
    const efforts = levels?.entries.filter((level) => variants.has(`${base.id}-${level.id}`))
    if (efforts?.length) {
      models.push({
        ...base,
        efforts,
        ...(levels && efforts.some((e) => e.id === levels.current)
          ? { defaultEffort: levels.current }
          : {}),
      })
    } else if (variants.has(base.id)) models.push(base)
  }
  if (!models.some((base) => base.id === model.current)) {
    throw new LlmError(
      `Antigravity default model ${model.current} has no advertised variant`,
      'INVALID_CATALOG',
    )
  }
  const defaultEffort = models.find((base) => base.id === model.current)?.defaultEffort
  return { models, defaultModel: model.current, ...(defaultEffort ? { defaultEffort } : {}) }
}

export const antigravityDialect = {
  sessionNewMeta: (append: string) => ({ antigravity: { systemPrompt: { append } } }),
  parseCatalog: antigravityCatalog,
} satisfies AcpDialect
