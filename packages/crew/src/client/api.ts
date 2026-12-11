/** @module dsh-crew/client/api */

import {
  ACP_STATUS_PATH,
  CATALOG_PATH,
  CONFIG_PATH,
  type AcpStatusView,
  type CatalogView,
  type ConfigConflictView,
  type ConfigReadView,
  type ConfigWriteRequest,
  type ConfigWriteView,
  type CrewEffortView,
  type CrewModelView,
  type CrewPolicy,
  type DelegationRoute,
  type ProviderCatalogView,
  type RouteTarget,
} from '../protocol.js'

/** Browser fetch surface, injectable for tests. */
export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>

/** One read that either produced a decoded payload or reported the refusal. */
export type LoadOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'error'; status: number; message: string }

/** One policy write outcome the settings page renders. */
export type SaveOutcome =
  | { kind: 'ok'; view: ConfigWriteView }
  | { kind: 'conflict'; view: ConfigConflictView | undefined }
  | { kind: 'error'; status: number; message: string }

/** Fetch JSON with a stable accept header; a failed request keeps its status. */
async function requestJson(
  fetcher: Fetcher,
  path: string,
  init?: RequestInit,
): Promise<{ status: number; ok: boolean; body: unknown }> {
  const headers = new Headers(init?.headers)
  if (!headers.has('accept')) headers.set('accept', 'application/json')
  const response = await fetcher(path, {
    ...init,
    headers,
    cache: init?.cache ?? 'no-store',
  })
  let body: unknown
  try {
    body = await response.json()
  } catch {
    body = undefined
  }
  return { status: response.status, ok: response.ok, body }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorOf(body: unknown, status: number): string {
  if (isRecord(body) && typeof body.error === 'string') return body.error
  return `HTTP ${String(status)}`
}

function readEffort(value: unknown): CrewEffortView | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') {
    return undefined
  }
  return {
    id: value.id,
    name: value.name,
    ...(typeof value.description === 'string' ? { description: value.description } : {}),
  }
}

function readModel(value: unknown): CrewModelView | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') {
    return undefined
  }
  const efforts: CrewEffortView[] = []
  if (Array.isArray(value.efforts)) {
    for (const entry of value.efforts) {
      const effort = readEffort(entry)
      if (effort === undefined) return undefined
      efforts.push(effort)
    }
  }
  return {
    id: value.id,
    name: value.name,
    efforts,
    ...(typeof value.defaultEffort === 'string' ? { defaultEffort: value.defaultEffort } : {}),
  }
}

function readTarget(value: unknown): RouteTarget | undefined {
  if (!isRecord(value) || typeof value.provider !== 'string' || typeof value.model !== 'string') {
    return undefined
  }
  return {
    provider: value.provider,
    model: value.model,
    ...(typeof value.reasoningEffort === 'string'
      ? { reasoningEffort: value.reasoningEffort }
      : {}),
    ...(typeof value.preset === 'string' ? { preset: value.preset } : {}),
  }
}

function readRoute(value: unknown): DelegationRoute | undefined {
  if (!isRecord(value) || typeof value.desc !== 'string' || !Array.isArray(value.candidates)) {
    return undefined
  }
  const candidates: RouteTarget[] = []
  for (const entry of value.candidates) {
    const target = readTarget(entry)
    if (target === undefined) return undefined
    candidates.push(target)
  }
  return { desc: value.desc, candidates }
}

/** Decode a policy payload without trusting field types. */
function readPolicy(value: unknown): CrewPolicy | undefined {
  if (!isRecord(value) || !isRecord(value.routes)) return undefined
  const routes: Record<string, DelegationRoute> = {}
  for (const [id, entry] of Object.entries(value.routes)) {
    const route = readRoute(entry)
    if (route === undefined) return undefined
    routes[id] = route
  }
  return { routes }
}

function readConfigReadView(value: unknown): ConfigReadView | undefined {
  if (!isRecord(value) || typeof value.file !== 'string') return undefined
  if (typeof value.exists !== 'boolean' || typeof value.writable !== 'boolean') return undefined
  const policy = readPolicy(value.policy)
  const reason =
    value.reason === 'symlink' || value.reason === 'permissions' ? value.reason : undefined
  return {
    file: value.file,
    exists: value.exists,
    writable: value.writable,
    ...(reason === undefined ? {} : { reason }),
    ...(typeof value.revision === 'string' ? { revision: value.revision } : {}),
    ...(policy === undefined ? {} : { policy }),
    ...(typeof value.error === 'string' ? { error: value.error } : {}),
  }
}

function readWriteView(value: unknown): ConfigWriteView | undefined {
  if (!isRecord(value) || typeof value.revision !== 'string') return undefined
  const policy = readPolicy(value.policy)
  if (policy === undefined) return undefined
  return { revision: value.revision, policy }
}

function readConflict(value: unknown): ConfigConflictView | undefined {
  if (!isRecord(value) || value.error !== 'conflict') return undefined
  const policy = readPolicy(value.policy)
  return {
    error: 'conflict',
    ...(typeof value.revision === 'string' ? { revision: value.revision } : {}),
    ...(policy === undefined ? {} : { policy }),
  }
}

/** Read the policy file state the settings page renders. */
export async function loadConfig(fetcher: Fetcher = fetch): Promise<LoadOutcome<ConfigReadView>> {
  const response = await requestJson(fetcher, CONFIG_PATH)
  if (!response.ok)
    return {
      kind: 'error',
      status: response.status,
      message: errorOf(response.body, response.status),
    }
  const view = readConfigReadView(response.body)
  if (view === undefined) {
    return {
      kind: 'error',
      status: response.status,
      message: 'malformed crew configuration response',
    }
  }
  return { kind: 'ok', value: view }
}

/** Compare-and-swap the complete policy; 409 keeps the draft for a reload choice. */
export async function saveConfig(
  request: ConfigWriteRequest,
  fetcher: Fetcher = fetch,
): Promise<SaveOutcome> {
  const response = await requestJson(fetcher, CONFIG_PATH, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  })
  if (response.ok) {
    const view = readWriteView(response.body)
    if (view === undefined)
      return { kind: 'error', status: response.status, message: 'malformed write response' }
    return { kind: 'ok', view }
  }
  if (response.status === 409) return { kind: 'conflict', view: readConflict(response.body) }
  return {
    kind: 'error',
    status: response.status,
    message: errorOf(response.body, response.status),
  }
}

/** List the providers a candidate may target. */
export async function loadCatalog(fetcher: Fetcher = fetch): Promise<LoadOutcome<CatalogView>> {
  const response = await requestJson(fetcher, CATALOG_PATH)
  if (!response.ok)
    return {
      kind: 'error',
      status: response.status,
      message: errorOf(response.body, response.status),
    }
  if (!isRecord(response.body) || !Array.isArray(response.body.providers)) {
    return { kind: 'error', status: response.status, message: 'malformed catalog response' }
  }
  const providers: { id: string; name: string }[] = []
  for (const entry of response.body.providers) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string') {
      return { kind: 'error', status: response.status, message: 'malformed catalog response' }
    }
    providers.push({ id: entry.id, name: entry.name })
  }
  return { kind: 'ok', value: { providers } }
}

/** Load one provider's models and reasoning efforts on demand. */
export async function loadProviderCatalog(
  provider: string,
  fetcher: Fetcher = fetch,
): Promise<LoadOutcome<ProviderCatalogView>> {
  const response = await requestJson(fetcher, `${CATALOG_PATH}/${encodeURIComponent(provider)}`)
  if (!response.ok)
    return {
      kind: 'error',
      status: response.status,
      message: errorOf(response.body, response.status),
    }
  if (!isRecord(response.body) || !Array.isArray(response.body.models)) {
    return { kind: 'error', status: response.status, message: 'malformed model catalog response' }
  }
  const models: CrewModelView[] = []
  for (const entry of response.body.models) {
    const model = readModel(entry)
    if (model === undefined) {
      return { kind: 'error', status: response.status, message: 'malformed model catalog response' }
    }
    models.push(model)
  }
  return { kind: 'ok', value: { models } }
}

/** Why the ACP status read produced no usable backend list. */
export type AcpStatusOutcome =
  | { kind: 'ok'; status: AcpStatusView }
  | { kind: 'absent' }
  | { kind: 'failed'; message: string }

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Read ACP backends; only a 404 means the ACP plugin is not mounted. */
export async function loadAcpStatus(fetcher: Fetcher = fetch): Promise<AcpStatusOutcome> {
  let response: Response
  try {
    response = await fetcher(ACP_STATUS_PATH, {
      headers: { accept: 'application/json' },
      cache: 'no-store',
    })
  } catch (error) {
    return { kind: 'failed', message: describeError(error) }
  }
  if (response.status === 404) return { kind: 'absent' }
  if (!response.ok) {
    let body: unknown
    try {
      body = await response.json()
    } catch (error) {
      return { kind: 'failed', message: describeError(error) }
    }
    return { kind: 'failed', message: errorOf(body, response.status) }
  }
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    return { kind: 'failed', message: describeError(error) }
  }
  if (!isRecord(body) || !Array.isArray(body.backends)) {
    return { kind: 'failed', message: 'malformed ACP status response' }
  }
  const backends: { id: string; presetId?: string; status: string }[] = []
  for (const entry of body.backends) {
    if (!isRecord(entry) || typeof entry.id !== 'string') {
      return { kind: 'failed', message: 'malformed ACP status response' }
    }
    backends.push({
      id: entry.id,
      status: typeof entry.status === 'string' ? entry.status : 'unknown',
      ...(typeof entry.presetId === 'string' ? { presetId: entry.presetId } : {}),
    })
  }
  return { kind: 'ok', status: { backends } }
}

/**
 * Resolve the preset an ACP provider's child agent must carry.
 * @param provider - Candidate provider id.
 * @param status - ACP backend status, when the plugin is mounted.
 * @returns The backend preset for an `acp-` provider, else undefined.
 */
export function acpPresetFor(
  provider: string,
  status: AcpStatusView | undefined,
): string | undefined {
  if (!provider.startsWith('acp-')) return undefined
  const backend = status?.backends.find((entry) => provider === `acp-${entry.id}`)
  return backend?.presetId ?? provider
}
