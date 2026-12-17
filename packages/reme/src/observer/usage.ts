/** @module reme/observer/usage */

import type { ObserverAmount, ObserverStatus, ObserverSummary } from './contract.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined
}

function readAmounts(value: unknown): readonly ObserverAmount[] | null | undefined {
  if (value === null) return null
  if (!Array.isArray(value)) return undefined
  const amounts: ObserverAmount[] = []
  for (const entry of value) {
    if (!isRecord(entry)) return undefined
    const currency = typeof entry.currency === 'string' ? entry.currency.trim() : ''
    const total = readNumber(entry.total)
    const input = readNumber(entry.input)
    const output = readNumber(entry.output)
    const cacheRead = readNumber(entry.cache_read)
    const cacheWrite = readNumber(entry.cache_write)
    if (currency === '' || total === undefined || input === undefined) return undefined
    if (output === undefined || cacheRead === undefined || cacheWrite === undefined)
      return undefined
    amounts.push({ currency, total, input, output, cacheRead, cacheWrite })
  }
  return amounts
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readModel(
  value: unknown,
): { readonly provider: string; readonly model: string } | null | undefined {
  if (value === null || value === undefined) return null
  if (!isRecord(value)) return undefined
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (provider === '' && model === '') return undefined
  return { provider, model }
}

/**
 * Read the `answer` of `POST /observer_status`.
 * @param answer - the service answer, untrusted.
 * @returns the status, or undefined when the answer does not have the documented shape.
 */
export function readStatus(answer: unknown): ObserverStatus | undefined {
  if (!isRecord(answer) || !isRecord(answer.observer)) return undefined
  const observer = answer.observer
  if (typeof observer.configured !== 'boolean' || typeof observer.enabled !== 'boolean')
    return undefined
  const model = readModel(observer.model)
  if (model === undefined) return undefined
  let startedAt: string | null = null
  if (observer.started_at !== null && observer.started_at !== undefined) {
    if (typeof observer.started_at !== 'string' || Number.isNaN(Date.parse(observer.started_at)))
      return undefined
    startedAt = observer.started_at
  }
  return {
    configured: observer.configured,
    enabled: observer.enabled,
    model,
    startedAt,
    pendingEvents: readCount(observer.pending_events) ?? 0,
    unownedEvents: readCount(observer.unowned_events) ?? 0,
    processedEvents: readCount(observer.processed_events) ?? 0,
    episodes: readCount(observer.episodes) ?? 0,
    blockedBatches: readCount(observer.blocked_batches) ?? 0,
  }
}

/**
 * Read the `answer` of `POST /observer_usage`, keeping unknown usage and unknown cost unknown.
 * @param answer - the service answer, untrusted.
 * @returns the summary, or undefined when the answer does not have the documented shape.
 */
export function readUsage(answer: unknown): ObserverSummary | undefined {
  if (!isRecord(answer) || !isRecord(answer.tokens)) return undefined
  const tokens = answer.tokens
  const calls = readCount(answer.calls)
  const callsWithUsage = readCount(tokens.calls_with_usage)
  const callsWithoutUsage = readCount(tokens.calls_without_usage)
  const input = readCount(tokens.input)
  const output = readCount(tokens.output)
  const cacheInput = readCount(tokens.cache_input)
  const cacheCreationInput = readCount(tokens.cache_creation_input)
  const amounts = readAmounts(answer.cost)
  if (calls === undefined || callsWithUsage === undefined || callsWithoutUsage === undefined)
    return undefined
  if (input === undefined || output === undefined || cacheInput === undefined) return undefined
  if (cacheCreationInput === undefined || amounts === undefined) return undefined
  if (typeof answer.usage_complete !== 'boolean') return undefined
  const unpriced: string[] = []
  if (Array.isArray(answer.unpriced_models)) {
    for (const entry of answer.unpriced_models) {
      if (typeof entry === 'string' && entry.trim() !== '') unpriced.push(entry.trim())
    }
  }
  const known = calls === 0 ? [] : amounts
  const money = known !== null && known.length > 0 ? known : null
  return {
    calls,
    successes: readCount(answer.successes) ?? 0,
    failures: readCount(answer.failures) ?? 0,
    retries: readCount(answer.retries) ?? 0,
    tokens: { input, output, cacheInput, cacheCreationInput, callsWithUsage, callsWithoutUsage },
    amounts: calls === 0 ? [] : money,
    complete: calls === 0 || (answer.usage_complete && callsWithoutUsage === 0 && money !== null),
    unpricedModels: [...new Set(unpriced)].toSorted(),
  }
}

/** Sum per-currency amounts without converting or adding different currencies together. */
export function combineAmounts(...parts: readonly (readonly ObserverAmount[])[]): ObserverAmount[] {
  const merged = new Map<string, ObserverAmount>()
  for (const part of parts) {
    for (const amount of part) {
      const known = merged.get(amount.currency)
      if (known === undefined) {
        merged.set(amount.currency, { ...amount })
        continue
      }
      merged.set(amount.currency, {
        currency: amount.currency,
        total: known.total + amount.total,
        input: known.input + amount.input,
        output: known.output + amount.output,
        cacheRead: known.cacheRead + amount.cacheRead,
        cacheWrite: known.cacheWrite + amount.cacheWrite,
      })
    }
  }
  return [...merged.values()].toSorted((left, right) => left.currency.localeCompare(right.currency))
}

function knownAmounts(summary: ObserverSummary): readonly ObserverAmount[] | null {
  if (summary.calls === 0) return []
  return summary.amounts
}

/** Add two selections; the money stays unknown when either side's known calls lack a price. */
export function mergeSummaries(left: ObserverSummary, right: ObserverSummary): ObserverSummary {
  const calls = left.calls + right.calls
  const mergedLeft = knownAmounts(left)
  const mergedRight = knownAmounts(right)
  const amounts =
    mergedLeft === null || mergedRight === null ? null : combineAmounts(mergedLeft, mergedRight)
  return {
    calls,
    successes: left.successes + right.successes,
    failures: left.failures + right.failures,
    retries: left.retries + right.retries,
    tokens: {
      input: left.tokens.input + right.tokens.input,
      output: left.tokens.output + right.tokens.output,
      cacheInput: left.tokens.cacheInput + right.tokens.cacheInput,
      cacheCreationInput: left.tokens.cacheCreationInput + right.tokens.cacheCreationInput,
      callsWithUsage: left.tokens.callsWithUsage + right.tokens.callsWithUsage,
      callsWithoutUsage: left.tokens.callsWithoutUsage + right.tokens.callsWithoutUsage,
    },
    amounts: calls === 0 ? [] : amounts,
    complete:
      calls === 0 ||
      (amounts !== null &&
        (left.calls === 0 || left.complete) &&
        (right.calls === 0 || right.complete)),
    unpricedModels: [...new Set([...left.unpricedModels, ...right.unpricedModels])].toSorted(),
  }
}

/** The average of a multi-day sum, keeping every currency separate. */
export function averageAmounts(
  amounts: readonly ObserverAmount[],
  days: number,
): readonly ObserverAmount[] {
  if (days <= 0) return []
  return amounts.map((amount) => ({
    currency: amount.currency,
    total: amount.total / days,
    input: amount.input / days,
    output: amount.output / days,
    cacheRead: amount.cacheRead / days,
    cacheWrite: amount.cacheWrite / days,
  }))
}
