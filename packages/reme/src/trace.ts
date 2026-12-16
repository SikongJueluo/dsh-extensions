/** @module reme/trace */

import type { TurnEvent } from './ingest.js'

/** One call as the session log recorded it, after redaction and clipping. */
export interface TraceEventCall {
  readonly callId: string
  readonly name: string
  readonly turn: number
  readonly step: number
  readonly seq?: number
  readonly startedAt?: number
  readonly endedAt?: number
  readonly status: 'ok' | 'error' | 'unknown'
  readonly arguments: string
  readonly result: string
  readonly error?: { readonly name: string; readonly code: string; readonly reason?: string }
  readonly meta?: unknown
}

/** One call on the wire: the forward contract with the ReMe-side trace job. */
export interface TraceCallPayload {
  readonly call_id: string
  readonly name: string
  readonly turn: number
  readonly step: number
  readonly seq?: number
  readonly started_at?: number
  readonly ended_at?: number
  readonly status: 'ok' | 'error' | 'unknown'
  readonly arguments: string
  readonly result: string
  readonly error: { readonly name: string; readonly code: string; readonly reason?: string } | null
  readonly meta?: unknown
  readonly redactions: readonly string[]
  readonly truncated: boolean
}

/** The v1 trace delivery: dialogue delivery keeps its own shape and path. */
export interface TracePayload {
  readonly v: 1
  readonly session_id: string
  readonly turn: number
  readonly cwd?: string
  readonly calls: readonly TraceCallPayload[]
  readonly gaps: readonly string[]
  readonly redactions: readonly string[]
}

/** Transport protection only: how much of one call may leave the process. */
export interface TraceLimits {
  readonly maxCalls: number
  readonly maxItemChars: number
  readonly maxTotalChars: number
}

/** The `trace` row of the plugin config, resolved. */
export interface TraceConfig extends TraceLimits {
  readonly enabled: boolean
  readonly path: string
  readonly timeoutMs: number
  readonly rootOnly: boolean
}

/** One appended session event, with the durable log's own timestamp when present. */
export interface TraceSessionEvent extends TurnEvent {
  readonly time?: number
  readonly seq?: number
}

interface MutableCall {
  callId: string
  name: string
  turn: number
  step: number
  seq?: number
  startedAt?: number
  endedAt?: number
  status: 'ok' | 'error' | 'unknown'
  arguments: string
  result: string
  error?: { name: string; code: string; reason?: string }
  meta?: unknown
}

const REDACTION_PLACEHOLDER = (rule: string): string => `<redacted:${rule}>`

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu
const KEY_PREFIX =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{8,})/gu
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/giu
const USERINFO = /\/\/[^\s/@:]+:[^\s/@]+@/gu
const ASSIGNMENT =
  /\b(api[_-]?key|apikey|token|secret|password|passwd|credential)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/giu
const SENSITIVE_KEY =
  /^(?:api[_-]?key|apikey|token|secret|password|passwd|credential|authorization)$/iu
const ENV_LINE =
  /^[ \t]*(?:export[ \t]+)?([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Za-z0-9_]*)[ \t]*=[ \t]*.*$/gmu

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(value: Record<string, unknown> | undefined, key: string): string {
  const found = value?.[key]
  return typeof found === 'string' ? found : ''
}

function numberField(value: Record<string, unknown> | undefined, key: string): number | undefined {
  const found = value?.[key]
  return typeof found === 'number' && Number.isFinite(found) ? found : undefined
}

function textBlocks(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') continue
    parts.push(block.text)
  }
  return parts.join('\n').trim()
}

function traceError(value: unknown): TraceCallPayload['error'] {
  if (!isRecord(value)) return null
  const name = stringField(value, 'name')
  const code = stringField(value, 'code')
  if (name === '' || code === '') return null
  const reason = stringField(value, 'reason')
  return reason === '' ? { name, code } : { name, code, reason }
}

function callError(value: unknown): { name: string; code: string; reason?: string } | undefined {
  if (!isRecord(value)) return undefined
  const name = stringField(value, 'name')
  const code = stringField(value, 'code')
  if (name === '' || code === '') return undefined
  const reason = stringField(value, 'reason')
  return reason === '' ? { name, code } : { name, code, reason }
}

function redactJson(value: unknown): { value: unknown; rules: string[] } {
  if (typeof value === 'string') {
    const redacted = redactText(value)
    return { value: redacted.text, rules: redacted.rules }
  }
  if (Array.isArray(value)) {
    const items: unknown[] = []
    const rules: string[] = []
    for (const item of value) {
      const redacted = redactJson(item)
      items.push(redacted.value)
      rules.push(...redacted.rules)
    }
    return { value: items, rules: [...new Set(rules)] }
  }
  if (isRecord(value)) {
    const entries: Record<string, unknown> = {}
    const rules: string[] = []
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key)) {
        entries[key] = REDACTION_PLACEHOLDER('meta-key')
        rules.push('meta-key')
        continue
      }
      const redacted = redactJson(item)
      entries[key] = redacted.value
      rules.push(...redacted.rules)
    }
    return { value: entries, rules: [...new Set(rules)] }
  }
  return { value, rules: [] }
}

/** Serialized length of a JSON value; budgets compare against this. */
function jsonLength(value: unknown): number {
  const serialized = JSON.stringify(value)
  return serialized === undefined ? 0 : serialized.length
}

/** JSON-escaped length of a string's contents; inner error fields add no quotes. */
function escapedLength(value: unknown): number {
  return Math.max(0, jsonLength(value) - 2)
}

/**
 * Keep the longest code-point prefix whose whole JSON value fits `limit`.
 * Quotes and escape sequences count, because the published field is the
 * serialized string, not only the characters it carries.
 */
function clipSerialized(text: string, limit: number): { text: string; truncated: boolean } {
  if (jsonLength(text) <= limit) return { text, truncated: false }
  const contentBudget = limit - 3
  if (contentBudget < 1) return { text: '', truncated: true }
  let used = 0
  let kept = ''
  for (const point of text) {
    const cost = escapedLength(point)
    if (used + cost > contentBudget) break
    kept += point
    used += cost
  }
  return { text: `${kept}…`, truncated: true }
}

function fitErrorFields(name: string, code: string, room: number): { name: string; code: string } {
  const nameLength = escapedLength(name)
  const codeLength = escapedLength(code)
  if (nameLength + codeLength <= room) return { name, code }
  if (room <= 0) return { name: '', code: '' }
  if (codeLength <= room - 1) return { name: clipSerialized(name, room - codeLength).text, code }
  if (nameLength <= room - 1) return { name, code: clipSerialized(code, room - nameLength).text }
  const nameRoom = Math.max(1, Math.floor(room / 2))
  const codeRoom = room - nameRoom
  return {
    name: clipSerialized(name, nameRoom).text,
    code: clipSerialized(code, codeRoom).text,
  }
}

function clipError(
  error: TraceCallPayload['error'],
  limit: number,
): { value: TraceCallPayload['error']; truncated: boolean } {
  if (error === null) return { value: null, truncated: false }
  if (jsonLength(error) <= limit) return { value: error, truncated: false }
  const overhead = jsonLength({ name: '', code: '' })
  if (limit < overhead + 2) return { value: null, truncated: true }
  if (error.reason !== undefined) {
    const withoutReason = { name: error.name, code: error.code }
    if (jsonLength(withoutReason) <= limit) return { value: withoutReason, truncated: true }
  }
  const fields = fitErrorFields(error.name, error.code, limit - overhead)
  return { value: { name: fields.name, code: fields.code }, truncated: true }
}

const EMPTY_TEXT_COST = 4

/**
 * Fit both text fields into one content budget; every call first spends
 * EMPTY_TEXT_COST because two serialized empty strings carry their quotes.
 */
function fitTexts(
  argumentsText: string,
  resultText: string,
  contentBudget: number,
): { arguments: string; result: string; truncated: boolean } {
  const resultRoom = Math.min(escapedLength(resultText), Math.max(0, contentBudget))
  const keptResult = clipSerialized(resultText, resultRoom + 2)
  const argumentRoom = Math.max(0, contentBudget - escapedLength(keptResult.text))
  const keptArguments = clipSerialized(argumentsText, argumentRoom + 2)
  return {
    arguments: keptArguments.text,
    result: keptResult.text,
    truncated: keptArguments.truncated || keptResult.truncated,
  }
}

/**
 * Remove credentials and sensitive assignments from one outbound field.
 * The replacement names the rule that fired so the receiving side can tell a
 * redaction from ordinary text, and the caller can deduplicate the marker set.
 */
export function redactText(text: string): { text: string; rules: string[] } {
  const rules: string[] = []
  let result = text
  const apply = (
    rule: string,
    pattern: RegExp,
    replace: (match: string, ...groups: string[]) => string,
  ): void => {
    if (!pattern.test(result)) {
      pattern.lastIndex = 0
      return
    }
    pattern.lastIndex = 0
    result = result.replace(pattern, (match: string, ...groups: string[]) =>
      replace(match, ...groups),
    )
    rules.push(rule)
  }
  apply('private-key', PRIVATE_KEY, () => REDACTION_PLACEHOLDER('private-key'))
  apply('key-prefix', KEY_PREFIX, () => REDACTION_PLACEHOLDER('key-prefix'))
  apply('bearer', BEARER, () => `Bearer ${REDACTION_PLACEHOLDER('bearer')}`)
  apply('userinfo', USERINFO, () => `//${REDACTION_PLACEHOLDER('userinfo')}@`)
  apply(
    'assignment',
    ASSIGNMENT,
    (_match, key: string, separator: string) =>
      `${key}${separator}${REDACTION_PLACEHOLDER('assignment')}`,
  )
  apply('env', ENV_LINE, (match: string, key: string) => {
    const prefix = match.slice(0, match.length - match.trimStart().length)
    const exported = /^[ \t]*export[ \t]+/u.test(match) ? 'export ' : ''
    return `${prefix}${exported}${key}=${REDACTION_PLACEHOLDER('env')}`
  })
  return { text: result, rules }
}

/**
 * Collects one session's tool calls from the post-commit `session/event` feed.
 * Reasoning blocks never reach this buffer: it reads `tool/call` and
 * `tool/result` events only, which carry tool facts, not model thinking.
 */
export class TraceBuffer {
  #turn: number | undefined
  #calls = new Map<string, MutableCall>()

  /** Fold one appended event; calls outside the open turn are ignored. */
  observe(event: TraceSessionEvent): void {
    const data = isRecord(event.data) ? event.data : undefined
    if (event.type === 'turn/start') {
      this.#turn = numberField(data, 'turn')
      this.#calls.clear()
      return
    }
    if (this.#turn === undefined || data === undefined) return
    const turn = numberField(data, 'turn')
    if (turn !== this.#turn) return
    if (event.type === 'tool/call') {
      this.#observeCall(data, event.time, event.seq)
      return
    }
    if (event.type === 'tool/result') this.#observeResult(data, event.time)
  }

  /** Take the collected calls of one finished turn and reset the buffer. */
  take(turn: number): readonly TraceEventCall[] {
    const calls = this.#turn === turn ? [...this.#calls.values()] : []
    this.#turn = undefined
    this.#calls.clear()
    return calls.toSorted(compareCalls)
  }

  #observeCall(
    data: Record<string, unknown>,
    time: number | undefined,
    seq: number | undefined,
  ): void {
    const callId = stringField(data, 'callId')
    const name = stringField(data, 'name')
    if (callId === '' || name === '') return
    this.#calls.set(callId, {
      callId,
      name,
      turn: numberField(data, 'turn') ?? 0,
      step: numberField(data, 'step') ?? 0,
      seq,
      startedAt: time,
      status: 'unknown',
      arguments: stringField(data, 'arguments'),
      result: '',
    })
  }

  #observeResult(data: Record<string, unknown>, time: number | undefined): void {
    const message = isRecord(data.message) ? data.message : undefined
    const callId =
      stringField(message, 'toolCallId') ||
      stringField(isRecord(message?.source) ? message.source : undefined, 'callId')
    const call = this.#calls.get(callId)
    if (call === undefined) return
    const failure = callError(data.error)
    const text = textBlocks(message?.content)
    const failed = failure !== undefined || message?.isError === true
    call.result = text
    call.status = failed ? 'error' : text === '' ? 'unknown' : 'ok'
    call.endedAt = time
    if (failure !== undefined) call.error = failure
    if (data.meta !== undefined) call.meta = data.meta
  }
}

function compareCalls(left: TraceEventCall, right: TraceEventCall): number {
  const leftKey = left.seq ?? left.startedAt ?? 0
  const rightKey = right.seq ?? right.startedAt ?? 0
  if (leftKey !== rightKey) return leftKey - rightKey
  return left.callId < right.callId ? -1 : left.callId > right.callId ? 1 : 0
}

/**
 * Build the v1 trace payload from one finished turn.
 * Calls are redacted, clipped and capped; a call whose call id fits but whose
 * observable result never arrived is recorded in `gaps` rather than guessed.
 * @param input - collected calls, the turn, its session facts, and the transport caps.
 * @returns the payload, or `undefined` when the turn recorded no call.
 */
export function buildTracePayload(input: {
  readonly calls: readonly TraceEventCall[]
  readonly turn: number
  readonly sessionId: string
  readonly cwd?: string
  readonly limits: TraceLimits
}): TracePayload | undefined {
  if (input.calls.length === 0) return undefined
  const ordered = input.calls.toSorted(compareCalls)
  const calls: TraceCallPayload[] = []
  const gaps: string[] = []
  const rules = new Set<string>()
  let total = 0
  for (const [index, call] of ordered.entries()) {
    if (calls.length >= input.limits.maxCalls) {
      gaps.push(call.callId)
      continue
    }
    const remaining = input.limits.maxTotalChars - total
    if (remaining <= 0) {
      for (const dropped of ordered.slice(index)) gaps.push(dropped.callId)
      break
    }
    const redactedArguments = redactText(call.arguments)
    const redactedResult = redactText(call.result)
    const redactedError = call.error === undefined ? undefined : redactJson(call.error)
    const redactedMeta = call.meta === undefined ? undefined : redactJson(call.meta)
    const clippedArguments = clipSerialized(redactedArguments.text, input.limits.maxItemChars)
    const clippedResult = clipSerialized(redactedResult.text, input.limits.maxItemChars)
    let argumentText = clippedArguments.text
    let resultText = clippedResult.text
    let textTruncated = clippedArguments.truncated || clippedResult.truncated
    const boundedError = clipError(traceError(redactedError?.value), input.limits.maxItemChars)
    let errorValue = boundedError.value
    let errorTruncated = boundedError.truncated
    let meta = redactedMeta?.value
    let metaTruncated = false
    if (meta !== undefined && jsonLength(meta) > input.limits.maxItemChars) {
      meta = undefined
      metaTruncated = true
    }
    let errorSize = errorValue === null ? 0 : jsonLength(errorValue)
    let metaSize = meta === undefined ? 0 : jsonLength(meta)
    if (errorSize + metaSize > remaining) {
      if (errorValue !== null && errorSize > remaining) {
        errorValue = null
        errorTruncated = true
        errorSize = 0
      }
      if (meta !== undefined && errorSize + metaSize > remaining) {
        meta = undefined
        metaTruncated = true
        metaSize = 0
      }
    }
    const fitted = fitTexts(
      argumentText,
      resultText,
      Math.max(0, remaining - errorSize - metaSize - EMPTY_TEXT_COST),
    )
    argumentText = fitted.arguments
    resultText = fitted.result
    textTruncated = textTruncated || fitted.truncated
    const callSize =
      EMPTY_TEXT_COST +
      escapedLength(argumentText) +
      escapedLength(resultText) +
      errorSize +
      metaSize
    if (callSize > remaining) {
      for (const dropped of ordered.slice(index)) gaps.push(dropped.callId)
      break
    }
    total += callSize
    const callRules = [
      ...redactedArguments.rules,
      ...redactedResult.rules,
      ...(redactedError?.rules ?? []),
      ...(redactedMeta?.rules ?? []),
    ]
    for (const rule of callRules) rules.add(rule)
    calls.push({
      call_id: call.callId,
      name: call.name,
      turn: call.turn,
      step: call.step,
      ...(call.seq === undefined ? {} : { seq: call.seq }),
      ...(call.startedAt === undefined ? {} : { started_at: call.startedAt }),
      ...(call.endedAt === undefined ? {} : { ended_at: call.endedAt }),
      status: call.status,
      arguments: argumentText,
      result: resultText,
      error: errorValue ?? null,
      ...(meta === undefined ? {} : { meta }),
      redactions: callRules.filter((rule, ruleIndex, all) => all.indexOf(rule) === ruleIndex),
      truncated: textTruncated || metaTruncated || errorTruncated,
    })
    if (call.endedAt === undefined) gaps.push(call.callId)
  }
  if (calls.length === 0) return undefined
  const payload: TracePayload = {
    v: 1,
    session_id: input.sessionId,
    turn: input.turn,
    calls,
    gaps,
    redactions: [...rules],
  }
  return input.cwd === undefined ? payload : { ...payload, cwd: input.cwd }
}
