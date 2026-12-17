import { describe, expect, it } from 'vitest'
import {
  addDays,
  dayBounds,
  dayStart,
  instantText,
  isTimeZone,
  localDate,
  monthStart,
} from '../src/observer/time.js'

const SHANGHAI = 'Asia/Shanghai'
const NEW_YORK = 'America/New_York'
const SANTIAGO = 'America/Santiago'

describe('isTimeZone', () => {
  it('accepts IANA names and rejects junk', () => {
    expect(isTimeZone(SHANGHAI)).toBe(true)
    expect(isTimeZone('Mars/Olympus')).toBe(false)
    expect(isTimeZone('')).toBe(false)
  })
})

describe('localDate', () => {
  it('attributes one instant to the local calendar date, including the midnight boundary', () => {
    expect(localDate(new Date('2026-12-16T15:59:59.999Z'), SHANGHAI)).toBe('2026-12-16')
    expect(localDate(new Date('2026-12-16T16:00:00.000Z'), SHANGHAI)).toBe('2026-12-17')
  })
})

describe('addDays and monthStart', () => {
  it('moves calendar dates across month and year boundaries', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
    expect(addDays('2026-12-17', -6)).toBe('2026-12-11')
  })

  it('names the first day of the containing month', () => {
    expect(monthStart('2026-12-17')).toBe('2026-12-01')
    expect(monthStart('2026-01-01')).toBe('2026-01-01')
  })
})

describe('dayStart', () => {
  it('lands on the exact local midnight', () => {
    expect(dayStart('2026-12-17', SHANGHAI).toISOString()).toBe('2026-12-16T16:00:00.000Z')
  })

  it('handles a daylight-saving switch inside the day', () => {
    expect(dayStart('2026-03-08', NEW_YORK).toISOString()).toBe('2026-03-08T05:00:00.000Z')
    expect(dayStart('2026-03-09', NEW_YORK).toISOString()).toBe('2026-03-09T04:00:00.000Z')
  })

  it('starts a day whose midnight does not exist at the transition instant', () => {
    const start = dayStart('2026-09-06', SANTIAGO)
    expect(start.toISOString()).toBe('2026-09-06T04:00:00.000Z')
    expect(localDate(new Date(start.getTime() - 1), SANTIAGO)).toBe('2026-09-05')
  })
})

describe('instantText', () => {
  it('spells a local instant with its offset and a six-digit fraction', () => {
    expect(instantText(dayStart('2026-12-17', SHANGHAI), SHANGHAI, '000000')).toBe(
      '2026-12-17T00:00:00.000000+08:00',
    )
    expect(instantText(dayStart('2026-12-17', NEW_YORK), NEW_YORK, '000000')).toBe(
      '2026-12-17T00:00:00.000000-05:00',
    )
    expect(instantText(new Date('2026-12-17T00:00:00Z'), 'UTC', '000000')).toBe(
      '2026-12-17T00:00:00.000000+00:00',
    )
  })
})

describe('dayBounds', () => {
  it('covers one local day inclusively and stops a microsecond before the next midnight', () => {
    expect(dayBounds('2026-12-17', SHANGHAI)).toEqual({
      since: '2026-12-17T00:00:00.000000+08:00',
      until: '2026-12-17T23:59:59.999999+08:00',
    })
  })

  it('keeps adjacent days disjoint so one midnight call is billed once', () => {
    const first = dayBounds('2026-12-16', SHANGHAI)
    const second = dayBounds('2026-12-17', SHANGHAI)
    expect(first.until < second.since).toBe(true)
    expect(Date.parse(second.since) - Date.parse(first.since)).toBe(86_400_000)
  })

  it('spans 23 hours across a spring-forward day', () => {
    const bounds = dayBounds('2026-03-08', NEW_YORK)
    expect(bounds.since).toBe('2026-03-08T00:00:00.000000-05:00')
    expect(bounds.until).toBe('2026-03-08T23:59:59.999999-04:00')
    expect(Date.parse(bounds.until) - Date.parse(bounds.since)).toBe(82_799_999)
  })

  it('uses the surviving offset before and after a skipped midnight', () => {
    const bounds = dayBounds('2026-09-06', SANTIAGO)
    expect(bounds.since).toBe('2026-09-06T01:00:00.000000-03:00')
    expect(bounds.until).toBe('2026-09-06T23:59:59.999999-03:00')
  })
})
