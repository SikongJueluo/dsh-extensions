/** @module reme/client/observer-format */

import type { ObserverAmount, ObserverTrendDay } from '../observer/contract.js'

const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  CNY: '¥',
  USD: '$',
  EUR: '€',
  JPY: 'JP¥',
  GBP: '£',
}

const CURRENCY_PATTERN = /^[A-Z]{3}$/u

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u

function safeLocale(locale: string): string {
  try {
    return Intl.NumberFormat.supportedLocalesOf(locale).length > 0 ? locale : 'en'
  } catch {
    return 'en'
  }
}

function currencyPrefix(currency: string): string {
  const code = typeof currency === 'string' ? currency.trim().toUpperCase() : ''
  const symbol = CURRENCY_SYMBOLS[code]
  if (symbol !== undefined) return symbol
  return CURRENCY_PATTERN.test(code) ? `${code} ` : ''
}

function formatDecimal(value: number, locale: string): string {
  return new Intl.NumberFormat(safeLocale(locale), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value)
}

function formatParts(
  at: Date,
  options: Intl.DateTimeFormatOptions,
  timeZone: string | undefined,
): Record<string, string> {
  const fields: Record<string, string> = {}
  const attempts =
    timeZone === undefined || timeZone === '' ? [options] : [{ ...options, timeZone }, options]
  for (const attempt of attempts) {
    try {
      for (const part of new Intl.DateTimeFormat('en-US', attempt).formatToParts(at)) {
        if (part.type !== 'literal') fields[part.type] = part.value
      }
      return fields
    } catch {
      for (const key of Object.keys(fields)) delete fields[key]
    }
  }
  return fields
}

/**
 * Format one amount without converting currency; tiny positive values never round to zero.
 * @param currency - ISO currency code from the ledger.
 * @param value - estimated amount in that currency.
 * @param locale - Intl locale for grouping.
 * @returns the display text, with a symbol or with the code before the number.
 */
export function formatAmount(currency: string, value: number, locale: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  const tiny = value > 0 && value < 0.005
  const magnitude = tiny ? 0.01 : Math.abs(value)
  const body = `${currencyPrefix(currency)}${formatDecimal(magnitude, locale)}`
  if (tiny) return `<${body}`
  return value < 0 ? `-${body}` : body
}

/**
 * Join one selection's per-currency totals without converting or adding currencies.
 * @param amounts - one entry per currency.
 * @param locale - Intl locale for grouping.
 * @param separator - text placed between currencies.
 * @returns the joined text, or an empty string when no currency entry exists.
 */
export function formatAmounts(
  amounts: readonly ObserverAmount[],
  locale: string,
  separator: string,
): string {
  return amounts
    .map((amount) => formatAmount(amount.currency, amount.total, locale))
    .join(separator)
}

/**
 * Format a count or token total as a grouped integer.
 * @param value - finite count from the snapshot.
 * @returns the grouped integer, or an em dash when the value is unusable.
 */
export function formatCount(value: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(Math.round(value))
}

/**
 * Resolve the Intl locale from the document language, mapping Chinese variants to one catalog.
 * @param lang - documentElement.lang, or undefined during server rendering.
 * @returns a locale tag for Intl; empty input falls back to English.
 */
export function resolveLocale(lang: string | null | undefined): string {
  const trimmed = typeof lang === 'string' ? lang.trim() : ''
  if (trimmed === '') return 'en'
  return trimmed.toLowerCase().startsWith('zh') ? 'zh-CN' : trimmed
}

/**
 * Format a local calendar day as a month/day label; callers keep the full ISO day in a title.
 * @param day - YYYY-MM-DD date from the snapshot.
 * @param locale - Intl locale for month names.
 * @returns the label, or the input unchanged when it is not a valid day.
 */
export function formatDay(day: string, locale: string): string {
  if (typeof day !== 'string') return ''
  const match = DAY_PATTERN.exec(day)
  if (match === null) return day
  const [, year, month, date] = match
  if (year === undefined || month === undefined || date === undefined) return day
  const at = new Date(Date.UTC(Number(year), Number(month) - 1, Number(date)))
  if (Number.isNaN(at.getTime())) return day
  return new Intl.DateTimeFormat(safeLocale(locale), {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(at)
}

/**
 * Format an ISO instant as local wall time with seconds in the snapshot's time zone.
 * @param iso - ISO instant from the snapshot.
 * @param timeZone - IANA time zone; an invalid zone falls back to the runtime zone.
 * @returns `YYYY-MM-DD HH:mm:ss`, or the input unchanged when it is not a valid instant.
 */
export function formatTimestamp(iso: string, timeZone?: string): string {
  if (typeof iso !== 'string') return ''
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return iso
  const fields = formatParts(
    at,
    {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    },
    timeZone,
  )
  const { year, month, day, hour, minute, second } = fields
  if (
    year === undefined ||
    month === undefined ||
    day === undefined ||
    hour === undefined ||
    minute === undefined ||
    second === undefined
  ) {
    return iso
  }
  return `${year.padStart(4, '0')}-${month}-${day} ${hour}:${minute}:${second}`
}

/**
 * Calendar date of an instant in a time zone, as YYYY-MM-DD.
 * @param iso - ISO instant from the snapshot.
 * @param timeZone - IANA time zone; an invalid zone falls back to the runtime zone.
 * @returns the local date, or undefined when the instant is unreadable.
 */
export function localDayOf(iso: string, timeZone?: string): string | undefined {
  if (typeof iso !== 'string') return undefined
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return undefined
  const fields = formatParts(at, { year: 'numeric', month: '2-digit', day: '2-digit' }, timeZone)
  const { year, month, day } = fields
  if (year === undefined || month === undefined || day === undefined) return undefined
  return `${year.padStart(4, '0')}-${month}-${day}`
}

/**
 * Join one status model into provider/model for display.
 * @param model - model identity from the status, or null when none is configured.
 * @returns the joined name, or null when neither field is non-empty.
 */
export function formatModel(
  model: { readonly provider: string; readonly model: string } | null | undefined,
): string | null {
  if (model === null || model === undefined) return null
  const provider = typeof model.provider === 'string' ? model.provider.trim() : ''
  const name = typeof model.model === 'string' ? model.model.trim() : ''
  if (provider !== '' && name !== '') return `${provider}/${name}`
  if (provider !== '') return provider
  if (name !== '') return name
  return null
}

/**
 * The first currency any figure reports, so a zero amount can keep its unit when another
 * day or figure already named one; undefined when the whole page has no priced amount.
 * @param lists - amount lists to scan in display order.
 * @returns the first non-empty currency code.
 */
export function primaryCurrency(
  lists: readonly (readonly ObserverAmount[] | null | undefined)[],
): string | undefined {
  for (const list of lists) {
    for (const amount of list ?? []) {
      const code = amount.currency.trim()
      if (code !== '') return code
    }
  }
  return undefined
}

/**
 * Largest known day total per currency, used to scale trend bars without mixing currencies.
 * @param trend - automatic-organization days; unknown days contribute nothing.
 * @returns a map from normalized currency code to its largest known total.
 */
export function maxByCurrency(trend: readonly ObserverTrendDay[]): ReadonlyMap<string, number> {
  const maxima = new Map<string, number>()
  for (const day of trend) {
    if (!day.known || day.amounts === null) continue
    for (const amount of day.amounts) {
      const code = amount.currency.trim().toUpperCase()
      if (code === '') continue
      const total = Number.isFinite(amount.total) ? Math.max(0, amount.total) : 0
      const current = maxima.get(code)
      if (current === undefined || total > current) maxima.set(code, total)
    }
  }
  return maxima
}
