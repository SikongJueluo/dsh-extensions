/** @module reme/observer/time */

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u
const OFFSET_PATTERN = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/u
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

interface LocalParts {
  readonly date: string
  readonly clock: string
}

const localFormatters = new Map<string, Intl.DateTimeFormat>()

const offsetFormatters = new Map<string, Intl.DateTimeFormat>()

function localFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = localFormatters.get(timeZone)
  if (cached !== undefined) return cached
  const created = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  localFormatters.set(timeZone, created)
  return created
}

function offsetFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = offsetFormatters.get(timeZone)
  if (cached !== undefined) return cached
  const created = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
  offsetFormatters.set(timeZone, created)
  return created
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function localParts(at: Date, timeZone: string): LocalParts {
  let year = ''
  let month = ''
  let day = ''
  let hour = ''
  let minute = ''
  let second = ''
  for (const part of localFormatter(timeZone).formatToParts(at)) {
    if (part.type === 'year') year = part.value.padStart(4, '0')
    else if (part.type === 'month') month = part.value
    else if (part.type === 'day') day = part.value
    else if (part.type === 'hour') hour = part.value
    else if (part.type === 'minute') minute = part.value
    else if (part.type === 'second') second = part.value
  }
  return { date: `${year}-${month}-${day}`, clock: `${hour}:${minute}:${second}` }
}

function offsetText(at: Date, timeZone: string): string {
  let name = ''
  for (const part of offsetFormatter(timeZone).formatToParts(at)) {
    if (part.type === 'timeZoneName') name = part.value
  }
  if (name === 'GMT' || name === 'UTC' || name === '') return '+00:00'
  const match = OFFSET_PATTERN.exec(name)
  if (match === null) return '+00:00'
  const seconds = match[4] === undefined ? '' : `:${match[4]}`
  return `${match[1]}${match[2]}:${match[3]}${seconds}`
}

function parseDay(day: string): {
  readonly year: number
  readonly month: number
  readonly date: number
} {
  const match = DAY_PATTERN.exec(day)
  if (match === null) throw new RangeError(`invalid local date "${day}"`)
  return { year: Number(match[1]), month: Number(match[2]), date: Number(match[3]) }
}

/** Whether a string names an IANA time zone this runtime accepts. */
export function isTimeZone(timeZone: string): boolean {
  try {
    localFormatter(timeZone)
    return true
  } catch {
    return false
  }
}

/** The calendar date one instant shows in a time zone, as `YYYY-MM-DD`. */
export function localDate(at: Date, timeZone: string): string {
  return localParts(at, timeZone).date
}

/** Move a calendar date by whole days, independent of any time zone. */
export function addDays(day: string, delta: number): string {
  const parts = parseDay(day)
  const at = new Date(Date.UTC(parts.year, parts.month - 1, parts.date) + delta * DAY_MS)
  return `${String(at.getUTCFullYear())}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`
}

/** The first calendar date of the month containing `day`. */
export function monthStart(day: string): string {
  const parts = parseDay(day)
  return `${String(parts.year).padStart(4, '0')}-${pad(parts.month)}-01`
}

/**
 * The first instant whose local date is `day`, found by binary search so a missing or repeated
 * midnight cannot shift the boundary.
 * @param day - local calendar date as `YYYY-MM-DD`.
 * @param timeZone - IANA time zone the date belongs to.
 * @returns that day's first instant.
 */
export function dayStart(day: string, timeZone: string): Date {
  const parts = parseDay(day)
  const utc = Date.UTC(parts.year, parts.month - 1, parts.date)
  let low = utc - 24 * HOUR_MS
  let high = utc + 24 * HOUR_MS
  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2)
    if (localDate(new Date(middle), timeZone) < day) low = middle
    else high = middle
  }
  return new Date(high)
}

/** One instant as local wall time with its offset, down to a six-digit fraction. */
export function instantText(at: Date, timeZone: string, fraction: string): string {
  const parts = localParts(at, timeZone)
  return `${parts.date}T${parts.clock}.${fraction}${offsetText(at, timeZone)}`
}

/**
 * The inclusive filter interval of one local day.
 * The end is a microsecond before the next midnight, so adjacent days never both count a midnight call.
 * @param day - local calendar date as `YYYY-MM-DD`.
 * @param timeZone - IANA time zone the date belongs to.
 * @returns the `since` and `until` values for `POST /observer_usage`.
 */
export function dayBounds(
  day: string,
  timeZone: string,
): { readonly since: string; readonly until: string } {
  const start = dayStart(day, timeZone)
  const end = new Date(dayStart(addDays(day, 1), timeZone).getTime() - 1000)
  return {
    since: instantText(start, timeZone, '000000'),
    until: instantText(end, timeZone, '999999'),
  }
}
