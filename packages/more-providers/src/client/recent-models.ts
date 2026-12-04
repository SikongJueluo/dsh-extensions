import { isRecord } from '../record.js'

export interface RecentModelRecord {
  provider: string
  model: string
  usedAt: number
}

export interface RecentModelEffort {
  id: string
  name: string
}

export interface RecentModelCatalogModel {
  id: string
  name: string
  defaultEffort?: string
  efforts: readonly RecentModelEffort[]
}

export interface RecentModelCatalogGroup {
  id: string
  name: string
  models: readonly RecentModelCatalogModel[]
}

export interface RecentModelRef {
  provider: string
  model: string
}

export interface RecentModelChoice extends RecentModelRecord {
  providerName: string
  modelName: string
  defaultEffort?: RecentModelEffort
}

export interface RecentModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

function failureText(value: unknown): string {
  if (!isRecord(value)) return 'remote request failed'
  const message = typeof value.message === 'string' ? value.message : 'remote request failed'
  return typeof value.code === 'string' ? `${value.code}: ${message}` : message
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`recent model response has an invalid ${field}`)
  }
  return value
}

export function parseRecentModelRecords(value: unknown): RecentModelRecord[] {
  if (!isRecord(value) || !Array.isArray(value.models)) {
    throw new TypeError('recent model response must contain a models array')
  }
  const seen = new Set<string>()
  const records: RecentModelRecord[] = []
  for (const [index, item] of value.models.entries()) {
    if (!isRecord(item)) throw new TypeError(`recent model ${String(index)} must be an object`)
    const provider = requireString(item.provider, `models[${String(index)}].provider`)
    const model = requireString(item.model, `models[${String(index)}].model`)
    if (typeof item.usedAt !== 'number' || !Number.isFinite(item.usedAt) || item.usedAt < 0) {
      throw new TypeError(`recent model models[${String(index)}].usedAt must be a timestamp`)
    }
    const identity = JSON.stringify([provider, model])
    if (seen.has(identity)) continue
    seen.add(identity)
    records.push({ provider, model, usedAt: item.usedAt })
  }
  return records
}

export function parseRecentModelCatalog(value: unknown): RecentModelCatalogGroup[] {
  if (!isRecord(value) || typeof value.ok !== 'boolean') {
    throw new TypeError('model catalog response is malformed')
  }
  if (!value.ok) throw new Error(failureText(value.error))
  if (!isRecord(value.value) || !Array.isArray(value.value.groups)) {
    throw new TypeError('model catalog response must contain provider groups')
  }
  return value.value.groups.map((group, groupIndex) => {
    if (!isRecord(group) || !Array.isArray(group.models)) {
      throw new TypeError(`model catalog group ${String(groupIndex)} is malformed`)
    }
    const models = group.models.map((model, modelIndex): RecentModelCatalogModel => {
      if (!isRecord(model))
        throw new TypeError(`model catalog model ${String(modelIndex)} is malformed`)
      let defaultEffort: string | undefined
      let efforts: RecentModelEffort[] = []
      if (model.reasoning !== undefined) {
        if (!isRecord(model.reasoning) || !Array.isArray(model.reasoning.efforts)) {
          throw new TypeError('model catalog reasoning metadata is malformed')
        }
        if (model.reasoning.defaultEffort !== undefined) {
          defaultEffort = requireString(model.reasoning.defaultEffort, 'reasoning.defaultEffort')
        }
        efforts = model.reasoning.efforts.map((effort, effortIndex) => {
          if (!isRecord(effort)) {
            throw new TypeError(`model catalog effort ${String(effortIndex)} is malformed`)
          }
          return {
            id: requireString(effort.id, `reasoning.efforts[${String(effortIndex)}].id`),
            name: requireString(effort.name, `reasoning.efforts[${String(effortIndex)}].name`),
          }
        })
        if (defaultEffort !== undefined && !efforts.some((effort) => effort.id === defaultEffort)) {
          throw new TypeError('model catalog default reasoning effort is not advertised')
        }
      }
      return {
        id: requireString(
          model.id,
          `groups[${String(groupIndex)}].models[${String(modelIndex)}].id`,
        ),
        name: requireString(
          model.name,
          `groups[${String(groupIndex)}].models[${String(modelIndex)}].name`,
        ),
        ...(defaultEffort === undefined ? {} : { defaultEffort }),
        efforts,
      }
    })
    return {
      id: requireString(group.id, `groups[${String(groupIndex)}].id`),
      name: requireString(group.name, `groups[${String(groupIndex)}].name`),
      models,
    }
  })
}

export function availableRecentModels(
  recent: readonly RecentModelRecord[],
  catalog: readonly RecentModelCatalogGroup[],
): RecentModelChoice[] {
  const available = new Map<string, { providerName: string; model: RecentModelCatalogModel }>()
  for (const group of catalog) {
    for (const model of group.models) {
      available.set(JSON.stringify([group.id, model.id]), { providerName: group.name, model })
    }
  }
  return recent.flatMap((entry) => {
    const match = available.get(JSON.stringify([entry.provider, entry.model]))
    if (match === undefined) return []
    let defaultEffort: RecentModelEffort | undefined
    if (match.model.defaultEffort !== undefined) {
      const effort = match.model.efforts.find((item) => item.id === match.model.defaultEffort)
      if (effort === undefined)
        throw new TypeError('model catalog default reasoning effort is not advertised')
      defaultEffort = effort
    }
    return [
      {
        ...entry,
        providerName: match.providerName,
        modelName: match.model.name,
        ...(defaultEffort === undefined ? {} : { defaultEffort }),
      },
    ]
  })
}

export function assertRemoteSelectionSucceeded(value: unknown): void {
  if (!isRecord(value) || typeof value.ok !== 'boolean') {
    throw new TypeError('model selection response is malformed')
  }
  if (!value.ok) throw new Error(failureText(value.error))
}

export function selectionForRecentModel(model: RecentModelChoice): RecentModelSelection {
  return {
    provider: model.provider,
    model: model.model,
    ...(model.defaultEffort === undefined ? {} : { reasoningEffort: model.defaultEffort.id }),
  }
}

export interface RecentDialogRequest {
  sessionId: string
  signal: AbortSignal
  models: readonly RecentModelChoice[]
  refreshFailure: string | undefined
}

export interface RecentDialogController {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => RecentDialogRequest | null
  open(request: RecentDialogRequest): void
  close(): void
}

export function createRecentDialogController(): RecentDialogController {
  let snapshot: RecentDialogRequest | null = null
  let stopAbort: (() => void) | undefined
  const listeners = new Set<() => void>()
  const publish = (): void => {
    for (const listener of listeners) listener()
  }
  const close = (): void => {
    if (snapshot === null) return
    stopAbort?.()
    stopAbort = undefined
    snapshot = null
    publish()
  }
  return {
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => snapshot,
    open(request) {
      if (request.signal.aborted) return
      stopAbort?.()
      snapshot = request
      const closeOnAbort = (): void => {
        if (snapshot === request) close()
      }
      request.signal.addEventListener('abort', closeOnAbort, { once: true })
      stopAbort = () => request.signal.removeEventListener('abort', closeOnAbort)
      publish()
    },
    close,
  }
}
