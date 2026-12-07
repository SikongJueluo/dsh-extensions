import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Buffer } from 'node:buffer'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm/brand'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { ModelSelection } from '@deepseek-ai/dsh-agent/types'
import type { PresetKitService } from './service.js'

const BASE = '/dsh-preset-kit'
const MAX_BODY_BYTES = 64 * 1024

interface SelectModelRequest {
  readonly sessionId: string
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseSelectModel(value: unknown): SelectModelRequest | undefined {
  if (!isRecord(value)) return undefined
  if (
    typeof value.sessionId !== 'string' ||
    value.sessionId.length === 0 ||
    typeof value.provider !== 'string' ||
    value.provider.length === 0 ||
    typeof value.model !== 'string' ||
    value.model.length === 0 ||
    (value.reasoningEffort !== undefined && typeof value.reasoningEffort !== 'string')
  )
    return undefined
  return {
    sessionId: value.sessionId,
    provider: value.provider,
    model: value.model,
    ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }),
  }
}

function respond(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    if (!Buffer.isBuffer(chunk)) throw new TypeError('request body must be bytes')
    bytes += chunk.byteLength
    if (bytes > MAX_BODY_BYTES) throw new RangeError('request body is too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

async function selectModel(
  ctx: Context,
  presetKit: PresetKitService,
  input: SelectModelRequest,
): Promise<ModelSelection> {
  const agent = ctx.agents.get(SessionId(input.sessionId))
  if (agent === undefined)
    throw Object.assign(new Error('session agent is not active'), {
      status: 404,
      code: 'session_unavailable',
    })
  const presetId = presetKit.presetForAgent(agent)
  const policy = presetId === undefined ? undefined : presetKit.policyFor(presetId)
  if (policy?.models?.exclusive !== true) {
    throw Object.assign(new Error('session preset does not use isolated model selection'), {
      status: 403,
      code: 'preset_not_exclusive',
    })
  }
  const selection: ModelSelection = {
    provider: input.provider,
    model: input.model,
    ...(input.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: ReasoningEffortId(input.reasoningEffort) }),
  }
  const verdict = presetKit.checkModel(presetId, selection)
  if (!verdict.allowed) {
    throw Object.assign(new Error(verdict.reason), { status: 403, code: 'model_not_allowed' })
  }
  const resolved = await ctx.llm.resolveCallConfig(selection)
  const selected: ModelSelection = {
    provider: resolved.provider,
    model: resolved.model,
    ...(resolved.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: resolved.reasoningEffort }),
  }
  agent.model.select(selected)
  return selected
}

async function handle(
  ctx: Context,
  presetKit: PresetKitService,
  req: IncomingMessage,
  res: ServerResponse,
  state: DiagnosticsState,
): Promise<void> {
  const rejection = ctx.connection.requestRejection(req)
  if (rejection !== undefined) {
    res.writeHead(rejection)
    res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
    return
  }
  const url = new URL(req.url ?? '/', 'http://dsh.internal')
  const endpoint = url.pathname.slice(BASE.length + 1)
  if (endpoint === 'snapshot' && req.method === 'GET') {
    respond(res, 200, presetKit.snapshot())
    return
  }
  if (endpoint === 'diagnostics') {
    await readDiagnostic(ctx, req, res, state)
    return
  }
  if (endpoint !== 'select-model' || req.method !== 'POST') {
    respond(res, 404, { ok: false, error: { code: 'not_found', message: 'endpoint not found' } })
    return
  }
  if (
    (req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase() !==
    'application/json'
  ) {
    respond(res, 415, {
      ok: false,
      error: { code: 'unsupported_media_type', message: 'expected application/json' },
    })
    return
  }
  let body: unknown
  try {
    body = await readJson(req)
  } catch (error) {
    const tooLarge = error instanceof RangeError
    respond(res, tooLarge ? 413 : 400, {
      ok: false,
      error: { code: tooLarge ? 'body_too_large' : 'invalid_json', message: String(error) },
    })
    return
  }
  const input = parseSelectModel(body)
  if (input === undefined) {
    respond(res, 400, {
      ok: false,
      error: { code: 'invalid_request', message: 'invalid model selection request' },
    })
    return
  }
  try {
    const selected = await selectModel(ctx, presetKit, input)
    respond(res, 200, { ok: true, selected })
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    const status = isRecord(error) && typeof error.status === 'number' ? error.status : 422
    const code =
      isRecord(error) && typeof error.code === 'string' ? error.code : 'model_unavailable'
    respond(res, status, { ok: false, error: { code, message: failure.message } })
  }
}

const DIAGNOSTIC_MIN_INTERVAL_MS = 10_000
const DIAGNOSTIC_CODE_PATTERN = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/u
const DIAGNOSTIC_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u
const DIAGNOSTIC_FIELDS = ['event', 'code', 'attempt', 'generation', 'failures', 'at'] as const

/** One client-observed model catalog failure; every field is client-supplied and only logged. */
export interface CatalogDiagnostic {
  readonly event: 'catalog-load-failed'
  readonly code: string
  readonly attempt: number
  readonly generation: number
  readonly failures: number
  readonly at: string
}

/** Per-route-instance state; the rate limit must outlive one request but not the plugin. */
export interface DiagnosticsState {
  lastDiagnosticAt: number
}

function boundedInteger(value: unknown, max: number): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max
    ? value
    : undefined
}

/** Strict whitelist: any unknown or missing field rejects the report instead of logging it. */
export function parseDiagnostic(value: unknown): CatalogDiagnostic | undefined {
  if (!isRecord(value)) return undefined
  if (Object.keys(value).length !== DIAGNOSTIC_FIELDS.length) return undefined
  for (const field of DIAGNOSTIC_FIELDS) if (!Object.hasOwn(value, field)) return undefined
  if (value.event !== 'catalog-load-failed') return undefined
  if (
    typeof value.code !== 'string' ||
    value.code.length > 64 ||
    !DIAGNOSTIC_CODE_PATTERN.test(value.code)
  )
    return undefined
  if (typeof value.at !== 'string' || value.at.length > 40) return undefined
  const at = new Date(value.at)
  if (!DIAGNOSTIC_AT_PATTERN.test(value.at) || Number.isNaN(at.getTime())) return undefined
  if (at.toISOString() !== value.at) return undefined
  const attempt = boundedInteger(value.attempt, 2)
  const generation = boundedInteger(value.generation, Number.MAX_SAFE_INTEGER)
  const failures = boundedInteger(value.failures, Number.MAX_SAFE_INTEGER)
  if (attempt === undefined || attempt < 1) return undefined
  if (generation === undefined || failures === undefined || failures < 1) return undefined
  return {
    event: 'catalog-load-failed',
    code: value.code,
    attempt,
    generation,
    failures,
    at: value.at,
  }
}

function noContent(res: ServerResponse): void {
  res.writeHead(204)
  res.end()
}

async function readDiagnostic(
  ctx: Context,
  req: IncomingMessage,
  res: ServerResponse,
  state: DiagnosticsState,
): Promise<void> {
  if (req.method !== 'POST') {
    respond(res, 404, { ok: false, error: { code: 'not_found', message: 'endpoint not found' } })
    return
  }
  if (
    (req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase() !==
    'application/json'
  ) {
    respond(res, 415, {
      ok: false,
      error: { code: 'unsupported_media_type', message: 'expected application/json' },
    })
    return
  }
  let body: unknown
  try {
    body = await readJson(req)
  } catch (error) {
    const tooLarge = error instanceof RangeError
    respond(res, tooLarge ? 413 : 400, {
      ok: false,
      error: { code: tooLarge ? 'body_too_large' : 'invalid_json', message: String(error) },
    })
    return
  }
  const diagnostic = parseDiagnostic(body)
  if (diagnostic === undefined) {
    respond(res, 400, {
      ok: false,
      error: { code: 'invalid_request', message: 'invalid catalog diagnostic' },
    })
    return
  }
  const now = Date.now()
  if (now - state.lastDiagnosticAt < DIAGNOSTIC_MIN_INTERVAL_MS) {
    noContent(res)
    return
  }
  state.lastDiagnosticAt = now
  const line = `dsh-preset-kit: model catalog load failed code=${
    diagnostic.code
  } attempt=${String(diagnostic.attempt)}/2 generation=${String(
    diagnostic.generation,
  )} failures=${String(diagnostic.failures)} at=${diagnostic.at}`
  ctx.logger.warn(line)
  console.warn(line)
  noContent(res)
}

export function registerPresetKitRoutes(ctx: Context, presetKit: PresetKitService): void {
  const state: DiagnosticsState = { lastDiagnosticAt: 0 }
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: BASE,
        handler: (req, res) => handle(ctx, presetKit, req, res, state),
      }),
    'dsh-preset-kit: HTTP routes',
  )
}
