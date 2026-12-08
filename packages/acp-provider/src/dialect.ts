import { LlmError } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import { configSelect } from './config-options.js'
import type { AcpCatalog, AcpCatalogModel, AcpCatalogProbe, AcpDialect } from './types.js'

const id = z.string().min(1)
const modelState = z.object({
  models: z
    .object({
      currentModelId: id,
      availableModels: z.array(z.object({ modelId: id, name: z.string() })),
    })
    .nullish(),
})
const toolNameWire = z.object({
  _meta: z.object({ qoder: z.object({ toolName: z.string().min(1) }).nullish() }).nullish(),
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

function catalogModels(sessionNew: unknown) {
  const model = configSelect(sessionNew, 'model') ?? advertisedModels(sessionNew)
  const first = model.entries[0]
  if (first === undefined)
    throw new LlmError('ACP session advertised an empty model catalog', 'INVALID_CATALOG')
  const current = model.entries.some((entry) => entry.id === model.current)
    ? model.current
    : first.id
  return { entries: model.entries, current }
}

export function parseCatalog(sessionNew: unknown): AcpCatalog {
  const { entries, current } = catalogModels(sessionNew)
  const levels = configSelect(sessionNew, 'thought_level')
  const models: AcpCatalogModel[] = []
  for (const entry of entries) {
    models.push(
      entry.id === current && levels
        ? { ...entry, efforts: levels.entries, defaultEffort: levels.current }
        : entry,
    )
  }
  return {
    models,
    defaultModel: current,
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

/**
 * Drops the `none` thought level: Qoder advertises it but rejects it upstream.
 * @param levels - Advertised thought levels, when the backend sent any.
 * @returns The remaining levels, or `undefined` when nothing is left.
 */
function withoutNone(levels: ReturnType<typeof configSelect>) {
  if (levels === undefined) return undefined
  const entries = levels.entries.filter(({ id: effort }) => effort !== 'none')
  const [first] = entries
  if (first === undefined) return undefined
  return { ...levels, entries, current: levels.current === 'none' ? first.id : levels.current }
}

async function qoderCatalog(sessionNew: unknown, probe?: AcpCatalogProbe): Promise<AcpCatalog> {
  const { entries, current } = catalogModels(sessionNew)
  const levels = configSelect(sessionNew, 'thought_level')
  const models: AcpCatalogModel[] = []
  for (const entry of entries) {
    const advertised = withoutNone(
      (entry.id === current ? levels : undefined) ??
        (probe === undefined
          ? undefined
          : configSelect(await probe.setModel(entry.id), 'thought_level')),
    )
    models.push(
      advertised
        ? { ...entry, efforts: advertised.entries, defaultEffort: advertised.current }
        : entry,
    )
  }
  const defaultEffort = models.find((model) => model.id === current)?.defaultEffort
  return {
    models,
    defaultModel: current,
    ...(defaultEffort === undefined ? {} : { defaultEffort }),
  }
}

function qoderToolName(wire: Record<string, unknown>): string | undefined {
  const parsed = toolNameWire.safeParse(wire)
  return parsed.success ? parsed.data['_meta']?.qoder?.toolName : undefined
}

export const antigravityDialect = {
  sessionNewMeta: (append: string) => ({ antigravity: { systemPrompt: { append } } }),
  parseCatalog: antigravityCatalog,
} satisfies AcpDialect

export const qoderDialect = {
  spawnArgs: (baseArgs: readonly string[], systemPromptAppend?: string) =>
    systemPromptAppend ? [...baseArgs, '--append-system-prompt', systemPromptAppend] : baseArgs,
  modeFor: (preset?: string) => {
    if (preset === 'danger-full-access') return 'yolo'
    if (preset === 'workspace-write') return 'acceptEdits'
    return 'dontAsk'
  },
  parseCatalog: qoderCatalog,
  toolName: qoderToolName,
} satisfies AcpDialect
