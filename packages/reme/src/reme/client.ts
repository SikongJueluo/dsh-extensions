/** @module reme/client */

/** One recalled memory chunk with its workspace-relative path and line span. */
export interface ReMeHit {
  readonly text: string
  readonly path: string
  readonly startLine: number
  readonly endLine: number
  readonly score: number
}

/** One search result: the service's rendered answer plus the structured hits. */
export interface ReMeSearch {
  readonly answer: string
  readonly hits: readonly ReMeHit[]
}

/**
 * The project a query was filtered to: a `repo:` root or `dir:` key, or `null` when unknown.
 */
export interface ReMeScope {
  readonly owner: string | null
}

/** One scoped search: the hits plus the service's scope receipt. */
export interface ReMeScopedSearch extends ReMeSearch {
  readonly scope: ReMeScope
}

/** Outcome of one service call; transport failures are returned, never thrown. */
export type ReMeOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string }

/** A failed observer read, keeping the transport facts the page classifies on. */
export interface ReMeReadFailure {
  readonly ok: false
  readonly status: number | null
  readonly detail: string
  readonly refused: boolean
  readonly malformed: boolean
}

/** Outcome of one observer read. */
export type ReMeReadOutcome<T> = { readonly ok: true; readonly value: T } | ReMeReadFailure

/** One `POST /observer_usage` filter; times are ISO instants with a time zone. */
export interface ObserverUsageFilter {
  readonly project: string | null
  readonly task?: 'incremental' | 'history'
  readonly since: string
  readonly until: string
}

/** Per-call cancellation and latency budget. */
export interface ReMeCallOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs: number
}

/** The subset of the `POST /{job}` envelope this client reads. */
interface Envelope {
  readonly answer: string
  readonly metadata: unknown
}

/** The untyped answer of one job, for callers that validate its own shape. */
interface RawEnvelope {
  readonly answer: unknown
  readonly metadata: unknown
}

const USERINFO = /\/\/[^/@\s]*@/gu

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function readLine(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined
}

function sanitize(text: string): string {
  return text.replaceAll(USERINFO, '//')
}

function describe(error: unknown): string {
  return sanitize(error instanceof Error ? error.message : String(error))
}

async function errorDetail(response: Response): Promise<string> {
  const raw: unknown = await response.json().catch(() => undefined)
  const detail = isRecord(raw) ? readString(raw.error) : ''
  return detail === '' ? `HTTP ${String(response.status)}` : sanitize(detail)
}

function readHit(entry: unknown): ReMeHit | undefined {
  if (!isRecord(entry)) return undefined
  const text = readString(entry.text).trim()
  const path = readString(entry.path).trim()
  const startLine = readLine(entry.start_line)
  const endLine = readLine(entry.end_line)
  if (text === '' || path === '' || startLine === undefined || endLine === undefined)
    return undefined
  if (endLine < startLine) return undefined
  const scores = isRecord(entry.scores) ? entry.scores : {}
  const score = typeof scores.score === 'number' && Number.isFinite(scores.score) ? scores.score : 0
  return { text, path, startLine, endLine, score }
}

function readHits(metadata: unknown): readonly ReMeHit[] | undefined {
  if (!isRecord(metadata) || !Array.isArray(metadata.results)) return undefined
  const hits: ReMeHit[] = []
  for (const entry of metadata.results) {
    const hit = readHit(entry)
    if (hit !== undefined) hits.push(hit)
  }
  if (metadata.results.length > 0 && hits.length === 0) return undefined
  return hits
}

/**
 * Read the scope receipt for a query sent with `cwd`.
 * The receipt must state that the service applied the scope and echo back the
 * directory it received; a service that ignored `cwd` cannot produce both.
 */
function readScope(metadata: unknown, cwd: string): ReMeScope | undefined {
  if (!isRecord(metadata) || !isRecord(metadata.scope)) return undefined
  const scope = metadata.scope
  if (scope.applied !== true || scope.cwd !== cwd) return undefined
  const owner = scope.owner
  if (owner !== null && typeof owner !== 'string') return undefined
  return { owner }
}

/** Thin HTTP client for one ReMe service, shaped after its official DSH adapter. */
export class ReMeClient {
  readonly #endpoint: string

  /** @param endpoint - service base URL such as `http://127.0.0.1:2333`. */
  constructor(endpoint: string) {
    this.#endpoint = endpoint.replace(/\/+$/u, '')
  }

  /** @param options - cancellation and per-call budget. */
  async healthCheck(options: ReMeCallOptions): Promise<ReMeOutcome<string>> {
    const outcome = await this.#call('health_check', {}, options)
    return outcome.ok ? { ok: true, value: outcome.value.answer } : outcome
  }

  /**
   * Recall within the project of one session directory.
   * The service must confirm it filtered episode memory to that project; a
   * service that does not confirm it yields no hits to inject.
   * @param query - what the user just said.
   * @param cwd - absolute session working directory; `''` when the host has none.
   * @param limit - maximum hits the service may return.
   * @param minScore - drop hits the service scored below this value.
   * @param options - cancellation and per-call budget.
   */
  async searchScoped(
    query: string,
    limit: number,
    minScore: number,
    cwd: string,
    options: ReMeCallOptions,
  ): Promise<ReMeOutcome<ReMeScopedSearch>> {
    const outcome = await this.#call(
      'search_scoped',
      { query, limit, min_score: minScore, cwd },
      options,
    )
    if (!outcome.ok) return outcome
    const hits = readHits(outcome.value.metadata)
    if (hits === undefined) return { ok: false, error: 'malformed search payload' }
    const scope = readScope(outcome.value.metadata, cwd)
    if (scope === undefined) {
      return { ok: false, error: 'the service did not confirm project-scoped recall' }
    }
    return { ok: true, value: { answer: outcome.value.answer, hits, scope } }
  }

  /**
   * POST one job payload and read only the transport status.
   * @param path - job path such as `/ingest_turn`.
   * @param body - JSON body to send as-is.
   * @param options - cancellation and per-call budget.
   */
  async dispatch(
    path: string,
    body: unknown,
    options: ReMeCallOptions,
  ): Promise<ReMeOutcome<void>> {
    const timeout = AbortSignal.timeout(options.timeoutMs)
    const signal =
      options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
    const suffix = path.startsWith('/') ? path : `/${path}`
    try {
      const response = await fetch(`${this.#endpoint}${suffix}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      })
      if (!response.ok) return { ok: false, error: `HTTP ${String(response.status)}` }
      return { ok: true, value: undefined }
    } catch (error) {
      return { ok: false, error: describe(error) }
    }
  }

  /**
   * Read `POST /observer_status`; the caller owns the shape check on the answer.
   * @param options - cancellation and per-call budget.
   */
  async observerStatus(options: ReMeCallOptions): Promise<ReMeReadOutcome<unknown>> {
    return this.#read('observer_status', {}, options)
  }

  /**
   * Read `POST /observer_usage` for one filter; an absent task or project is omitted, never blanked.
   * @param filter - the project, task, and inclusive time window.
   * @param options - cancellation and per-call budget.
   */
  async observerUsage(
    filter: ObserverUsageFilter,
    options: ReMeCallOptions,
  ): Promise<ReMeReadOutcome<unknown>> {
    const payload: Record<string, unknown> = { since: filter.since, until: filter.until }
    if (filter.task !== undefined) payload.task = filter.task
    if (filter.project !== null && filter.project !== '') payload.project = filter.project
    return this.#read('observer_usage', payload, options)
  }

  async #read(
    job: string,
    payload: Record<string, unknown>,
    options: ReMeCallOptions,
  ): Promise<ReMeReadOutcome<unknown>> {
    const timeout = AbortSignal.timeout(options.timeoutMs)
    const signal =
      options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
    try {
      const response = await fetch(`${this.#endpoint}/${job}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      })
      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          detail: await errorDetail(response),
          refused: false,
          malformed: false,
        }
      }
      let raw: unknown
      try {
        raw = await response.json()
      } catch (error) {
        if (error instanceof SyntaxError) {
          return {
            ok: false,
            status: response.status,
            detail: 'invalid JSON response',
            refused: false,
            malformed: true,
          }
        }
        return {
          ok: false,
          status: null,
          detail: describe(error),
          refused: false,
          malformed: false,
        }
      }
      if (!isRecord(raw)) {
        return {
          ok: false,
          status: response.status,
          detail: 'invalid JSON response',
          refused: false,
          malformed: true,
        }
      }
      if (raw.success === false) {
        return {
          ok: false,
          status: null,
          detail: sanitize(readString(raw.error)),
          refused: true,
          malformed: false,
        }
      }
      return { ok: true, value: raw.answer }
    } catch (error) {
      return { ok: false, status: null, detail: describe(error), refused: false, malformed: false }
    }
  }

  async #call(
    job: string,
    payload: Record<string, unknown>,
    options: ReMeCallOptions,
  ): Promise<ReMeOutcome<Envelope>> {
    const outcome = await this.#callRaw(job, payload, options)
    if (!outcome.ok) return outcome
    return {
      ok: true,
      value: { answer: readString(outcome.value.answer), metadata: outcome.value.metadata },
    }
  }

  async #callRaw(
    job: string,
    payload: Record<string, unknown>,
    options: ReMeCallOptions,
  ): Promise<ReMeOutcome<RawEnvelope>> {
    const timeout = AbortSignal.timeout(options.timeoutMs)
    const signal =
      options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
    try {
      const response = await fetch(`${this.#endpoint}/${job}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      })
      if (!response.ok) return { ok: false, error: await errorDetail(response) }
      const raw: unknown = await response.json().catch(() => undefined)
      if (!isRecord(raw)) return { ok: false, error: 'invalid JSON response' }
      if (raw.success === false) {
        const detail = readString(raw.error)
        return {
          ok: false,
          error: detail === '' ? 'service refused the request' : sanitize(detail),
        }
      }
      return { ok: true, value: { answer: raw.answer, metadata: raw.metadata } }
    } catch (error) {
      return { ok: false, error: describe(error) }
    }
  }
}
