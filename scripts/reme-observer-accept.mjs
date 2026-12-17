#!/usr/bin/env node
/**
 * Browser acceptance for the Loop 7.2 memory observer settings page: isolated DSH home,
 * a range-aware fake ReMe ledger, real Chromium over CDP, seven contract scenarios,
 * screenshots, and process/temp cleanup.
 * @module scripts/reme-observer-accept
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'

process.env.TZ = 'Asia/Shanghai'
process.env.no_proxy = 'localhost,127.0.0.1,::1'
process.env.NO_PROXY = 'localhost,127.0.0.1,::1'

const ROOT = join(import.meta.dirname, '..')
const PACKAGE = join(ROOT, 'packages/reme')
const PROVIDER = join(PACKAGE, 'test/fixtures/fake-turn-provider.mjs')
const OUTPUT = join(ROOT, '.tmp/shots/reme-observer')
const PROXY_BYPASS = 'localhost,127.0.0.1,::1'
const TIME_ZONE = 'Asia/Shanghai'
const OFFSET = '+08:00'
const DAY_MS = 86_400_000
const DEFAULT_CLOCK = '2026-12-17T10:30:00+08:00'
const CROSS_MONTH_CLOCK = '2027-01-02T10:30:00+08:00'
const FIXED_NOW_MS = Date.parse(DEFAULT_CLOCK)
const FIXED_NOW_UTC = new Date(FIXED_NOW_MS).toISOString()
const CROSS_MONTH_NOW_MS = Date.parse(CROSS_MONTH_CLOCK)
const CROSS_MONTH_NOW_UTC = new Date(CROSS_MONTH_NOW_MS).toISOString()
const LEDGER_STARTED_AT = '2026-12-28T09:00:00+08:00'
const DESKTOP = { width: 1280, height: 800 }
const NARROW = { width: 390, height: 844 }
const CHROMIUM_CANDIDATES = ['chromium', 'chromium-browser', 'google-chrome-stable']

class AcceptanceError extends Error {}

let assertionCount = 0

function check(condition, message) {
  if (!condition) throw new AcceptanceError(message)
  assertionCount += 1
  console.log(`  ok  ${message}`)
}

function step(message) {
  console.log(`\n${message}`)
}

function pause(ms) {
  return new Promise((done) => {
    setTimeout(done, ms)
  })
}

function pad(value) {
  return String(value).padStart(2, '0')
}

function localDateOf(at) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at)
}

function offsetOf(at) {
  let name = ''
  for (const part of new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    timeZoneName: 'longOffset',
  }).formatToParts(at)) {
    if (part.type === 'timeZoneName') name = part.value
  }
  if (name === 'GMT' || name === 'UTC' || name === '') return '+00:00'
  return name.replace('GMT', '')
}

function addDays(day, delta) {
  const [year, month, date] = day.split('-').map(Number)
  const at = new Date(Date.UTC(year, month - 1, date) + delta * DAY_MS)
  return `${String(at.getUTCFullYear())}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`
}

function monthStart(day) {
  return `${day.slice(0, 7)}-01`
}

function instant(day, clock) {
  return `${day}T${clock}${OFFSET}`
}

function midnight(day) {
  return instant(day, '00:00:00.000000')
}

function dayRange(day) {
  return { since: midnight(day), until: instant(day, '23:59:59.999999') }
}

function startedAtOf(day) {
  return instant(day, '09:00:00')
}

/**
 * Build the document-start script that pins `Date` to one instant while keeping real parsing and
 * explicit arguments, so the browser and the Host agree on "today" during the acceptance run.
 * @param fixedMs - epoch milliseconds the page should treat as now.
 * @returns an IIFE source string for `Page.addScriptToEvaluateOnNewDocument`.
 */
function clockSource(fixedMs) {
  return `(() => {
  const RealDate = Date
  const FIXED = ${String(fixedMs)}
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(FIXED)
      else super(...args)
    }
    static now() {
      return FIXED
    }
  }
  FakeDate.parse = RealDate.parse
  FakeDate.UTC = RealDate.UTC
  globalThis.Date = FakeDate
})()`
}

const TODAY = localDateOf(new Date(FIXED_NOW_MS))
const CROSS_MONTH_TODAY = localDateOf(new Date(CROSS_MONTH_NOW_MS))
const D1 = addDays(TODAY, -3)
const D2 = addDays(TODAY, -2)
const D3 = addDays(TODAY, -1)
const DEFAULT_STARTED_AT = startedAtOf(addDays(TODAY, -4))
const PARTIAL_FAILURE_DAY = D3
const DAY_COSTS = new Map([
  [D1, 0.6],
  [D2, 0],
  [D3, 0.3],
])
const LEDGER_DAYS = ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01']
const LEDGER_RECORDS = [
  {
    started_at: '2026-12-31T23:59:59.999+08:00',
    task: 'incremental',
    owner: 'alpha',
    currency: 'CNY',
    total: 0.1,
    tokens: { input: 10000, output: 1000, cache_input: 100, cache_creation_input: 10 },
  },
  {
    started_at: '2027-01-01T00:00:00.000+08:00',
    task: 'incremental',
    owner: 'alpha',
    currency: 'CNY',
    total: 0.2,
    tokens: { input: 20000, output: 2000, cache_input: 200, cache_creation_input: 20 },
  },
  {
    started_at: '2027-01-01T12:00:00.000+08:00',
    task: 'incremental',
    owner: 'alpha',
    currency: 'CNY',
    total: 0.3,
    tokens: { input: 30000, output: 3000, cache_input: 300, cache_creation_input: 30 },
  },
  {
    started_at: '2027-01-02T00:00:00.000+08:00',
    task: 'incremental',
    owner: 'alpha',
    currency: 'CNY',
    total: 0.4,
    tokens: { input: 40000, output: 4000, cache_input: 400, cache_creation_input: 40 },
  },
  {
    started_at: '2027-01-02T05:00:00.000+08:00',
    task: 'history',
    owner: 'alpha',
    currency: 'CNY',
    total: 2,
    tokens: { input: 50000, output: 5000, cache_input: 500, cache_creation_input: 50 },
  },
]
const LEDGER_EXPECTED = {
  today: '¥2.40',
  todayHistory: '¥2.00',
  month: '¥2.90',
  average: '¥0.15',
  averageDays: 4,
  trend: [
    { day: '2026-12-29', amount: '¥0.00' },
    { day: '2026-12-30', amount: '¥0.00' },
    { day: '2026-12-31', amount: '¥0.10' },
    { day: '2027-01-01', amount: '¥0.50' },
    { day: '2027-01-02', amount: '¥0.40' },
  ],
  todayAutoSince: '2027-01-02T00:00:00.000000+08:00',
  monthSince: '2027-01-01T00:00:00.000000+08:00',
  day31: {
    since: '2026-12-31T00:00:00.000000+08:00',
    until: '2026-12-31T23:59:59.999999+08:00',
  },
  dayJan1: {
    since: '2027-01-01T00:00:00.000000+08:00',
    until: '2027-01-01T23:59:59.999999+08:00',
  },
}

const COPY = {
  zh: {
    title: '记忆整理与费用',
    nav: '记忆',
    refresh: '刷新',
    allProjects: '全部项目',
    filterByProject: '项目筛选',
    filterByProjectValue: (value) => `项目筛选：${value}`,
    historyPart: '其中补处理',
    averageDays: '近',
    noCompleteDay: '暂无完整日',
    trendToday: '今天（未结束）',
    unknownDay: '未知',
    unknownAmount: '金额未知',
    details: '明细',
    incomplete: '不完整',
    incompleteNote: '部分调用缺用量，金额仅含已知部分。',
    unpriced: '缺单价：',
    statusEnabled: '已启用整理',
    statusDisabled: '未启用整理',
    statusUnconfigured: '未配置模型',
    failMissing: '当前 ReMe 服务不提供记忆整理接口',
    failUnreachable: '无法连接 ReMe 服务',
    refreshFailed: '刷新失败，上次成功更新于',
    loadFailed: '读取失败',
    notUpdated: '尚未成功更新',
    averageMissing: (days) => `另有 ${String(days)} 天记录不全，未计入`,
    averageDaysText: (days) => `近 ${String(days)} 天`,
    calls: (count) => `调用 ${String(count)}`,
    failures: (count) => `失败 ${String(count)}`,
    retries: (count) => `重试 ${String(count)}`,
    statusModel: (model) => `模型 ${model}`,
    statusStarted: (date) => `统计起点 ${date}`,
    statusPending: (count) => `待整理 ${String(count)}`,
    statusUnowned: (count) => `未归属 ${String(count)}`,
    statusProcessed: (count) => `已处理 ${String(count)}`,
    statusEpisodes: (count) => `记忆 ${String(count)} 条`,
    statusBlocked: (count) => `阻塞 ${String(count)}`,
    running: '运行中',
  },
  en: {
    title: 'Memory organization and cost',
    nav: 'Memory',
    refresh: 'Refresh',
    allProjects: 'All projects',
    filterByProject: 'Filter by project',
    filterByProjectValue: (value) => `Filter by project: ${value}`,
    historyPart: 'incl. backfill',
    averageDays: 'over',
    noCompleteDay: 'No complete day yet',
    trendToday: 'Today (in progress)',
    unknownDay: 'Unknown',
    unknownAmount: 'Amount unknown',
    details: 'Details',
    incomplete: 'Incomplete',
    incompleteNote: 'Some calls lack usage; the amount covers known calls only.',
    unpriced: 'No price: ',
    statusEnabled: 'Organization enabled',
    statusDisabled: 'Organization disabled',
    statusUnconfigured: 'No model configured',
    failMissing: 'This ReMe service does not provide the observer endpoints',
    failUnreachable: 'Cannot reach the ReMe service',
    refreshFailed: 'Refresh failed; last successful update',
    loadFailed: 'Could not load.',
    notUpdated: 'Not updated yet',
    averageMissing: (days) => `${String(days)} day(s) incomplete, excluded`,
    averageDaysText: (days) => `over ${String(days)} days`,
    calls: (count) => `Calls ${String(count)}`,
    failures: (count) => `Failures ${String(count)}`,
    retries: (count) => `Retries ${String(count)}`,
    statusModel: (model) => `Model ${model}`,
    statusStarted: (date) => `Tracking since ${date}`,
    statusPending: (count) => `Pending ${String(count)}`,
    statusUnowned: (count) => `Unowned ${String(count)}`,
    statusProcessed: (count) => `Processed ${String(count)}`,
    statusEpisodes: (count) => `Memories ${String(count)}`,
    statusBlocked: (count) => `Blocked ${String(count)}`,
    running: 'Running',
  },
}

function averageWindow(startedAt, today) {
  if (startedAt === null || startedAt === undefined) return []
  const startDay = addDays(localDateOf(new Date(startedAt)), 1)
  const endDay = addDays(today, -1)
  if (startDay > endDay) return []
  const earliest = addDays(endDay, -6)
  const start = startDay < earliest ? earliest : startDay
  const days = []
  for (let day = start; day <= endDay; day = addDays(day, 1)) days.push(day)
  return days
}

function isFullDayUntil(until) {
  return typeof until === 'string' && /T23:59:59\.999999[+-]\d{2}:\d{2}$/u.test(until)
}

function hasExplicitOffset(value) {
  return typeof value === 'string' && /[+-]\d{2}:\d{2}$/u.test(value)
}

function hasTimeZone(value) {
  return typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6
}

function zeroTokens() {
  return {
    input: 0,
    output: 0,
    cache_input: 0,
    cache_creation_input: 0,
    calls_with_usage: 0,
    calls_without_usage: 0,
  }
}

function tokenCounts(input, output, cacheInput, cacheCreation, callsWithUsage, callsWithoutUsage) {
  return {
    input,
    output,
    cache_input: cacheInput,
    cache_creation_input: cacheCreation,
    calls_with_usage: callsWithUsage,
    calls_without_usage: callsWithoutUsage,
  }
}

function costOf(input, output, cacheRead, cacheWrite) {
  return [
    {
      currency: 'CNY',
      input,
      output,
      cache_read: cacheRead,
      cache_write: cacheWrite,
      total: round6(input + output + cacheRead + cacheWrite),
    },
  ]
}

function makeAnswer({
  calls = 0,
  successes = calls,
  failures = 0,
  retries = 0,
  tokens = zeroTokens(),
  complete = false,
  cost = null,
  unpriced = [],
}) {
  return {
    calls,
    successes,
    failures,
    retries,
    tokens,
    usage_complete: complete,
    cost,
    unpriced_models: unpriced,
  }
}

function emptyAnswer() {
  return makeAnswer({ tokens: zeroTokens(), complete: false, cost: null, unpriced: [] })
}

function sumCosts(parts) {
  const byCurrency = new Map()
  for (const amounts of parts) {
    for (const amount of amounts ?? []) {
      const known = byCurrency.get(amount.currency)
      if (known === undefined) {
        byCurrency.set(amount.currency, { ...amount })
        continue
      }
      byCurrency.set(amount.currency, {
        currency: amount.currency,
        input: round6(known.input + amount.input),
        output: round6(known.output + amount.output),
        cache_read: round6(known.cache_read + amount.cache_read),
        cache_write: round6(known.cache_write + amount.cache_write),
        total: round6(known.total + amount.total),
      })
    }
  }
  return [...byCurrency.values()].toSorted((left, right) =>
    left.currency.localeCompare(right.currency),
  )
}

function aggregate(parts) {
  const nonEmpty = parts.filter((part) => part.calls > 0)
  const sum = (pick) => round6(parts.reduce((total, part) => total + pick(part), 0))
  const callsWithUsage = sum((part) => part.tokens.calls_with_usage)
  const callsWithoutUsage = sum((part) => part.tokens.calls_without_usage)
  const unpriced = [...new Set(parts.flatMap((part) => part.unpriced_models ?? []))].toSorted(
    (left, right) => left.localeCompare(right),
  )
  let cost = null
  if (callsWithUsage > 0 && unpriced.length === 0 && nonEmpty.every((part) => part.cost !== null)) {
    cost = sumCosts(nonEmpty.map((part) => part.cost))
  }
  return {
    calls: sum((part) => part.calls),
    successes: sum((part) => part.successes),
    failures: sum((part) => part.failures),
    retries: sum((part) => part.retries),
    tokens: {
      input: sum((part) => part.tokens.input),
      output: sum((part) => part.tokens.output),
      cache_input: sum((part) => part.tokens.cache_input),
      cache_creation_input: sum((part) => part.tokens.cache_creation_input),
      calls_with_usage: callsWithUsage,
      calls_without_usage: callsWithoutUsage,
    },
    usage_complete: nonEmpty.length > 0 && nonEmpty.every((part) => part.usage_complete),
    cost,
    unpriced_models: unpriced,
  }
}

function normalAlpha() {
  const day1 = makeAnswer({
    calls: 1,
    tokens: tokenCounts(100000, 10000, 5000, 2000, 1, 0),
    complete: true,
    cost: costOf(0.5, 0.08, 0.01, 0.01),
  })
  const day2 = emptyAnswer()
  const day3 = makeAnswer({
    calls: 1,
    tokens: tokenCounts(50000, 5000, 2500, 1000, 1, 0),
    complete: true,
    cost: costOf(0.24, 0.04, 0.01, 0.01),
  })
  const todayAuto = makeAnswer({
    calls: 1,
    tokens: tokenCounts(123456, 23456, 34567, 45678, 1, 0),
    complete: true,
    cost: costOf(0.12, 0.05, 0.02, 0.01),
  })
  const todayHistory = makeAnswer({
    calls: 1,
    tokens: tokenCounts(200000, 20000, 10000, 5000, 1, 0),
    complete: true,
    cost: costOf(1.5, 0.4, 0.06, 0.04),
  })
  return {
    day1,
    day2,
    day3,
    todayAuto,
    todayHistory,
    month: aggregate([day1, day2, day3, todayAuto, todayHistory]),
  }
}

function betaZero() {
  return {
    day1: emptyAnswer(),
    day2: emptyAnswer(),
    day3: emptyAnswer(),
    todayAuto: emptyAnswer(),
    todayHistory: emptyAnswer(),
    month: emptyAnswer(),
  }
}

function betaTwo() {
  const day1 = emptyAnswer()
  const day2 = emptyAnswer()
  const day3 = emptyAnswer()
  const todayAuto = makeAnswer({
    calls: 1,
    tokens: tokenCounts(987654, 87654, 76543, 65432, 1, 0),
    complete: true,
    cost: costOf(0.7, 0.2, 0.05, 0.05),
  })
  const todayHistory = emptyAnswer()
  return {
    day1,
    day2,
    day3,
    todayAuto,
    todayHistory,
    month: aggregate([day1, day2, day3, todayAuto, todayHistory]),
  }
}

function alphaUnpriced() {
  const unpriced = ['deepseek-chat']
  const day1 = makeAnswer({
    calls: 1,
    tokens: tokenCounts(100000, 10000, 5000, 2000, 1, 0),
    complete: true,
    cost: null,
    unpriced,
  })
  const day2 = makeAnswer({
    calls: 1,
    tokens: tokenCounts(11111, 1111, 111, 11, 1, 0),
    complete: true,
    cost: null,
    unpriced,
  })
  const day3 = makeAnswer({
    calls: 1,
    tokens: tokenCounts(50000, 5000, 2500, 1000, 1, 0),
    complete: true,
    cost: null,
    unpriced,
  })
  const todayAuto = makeAnswer({
    calls: 1,
    tokens: tokenCounts(123456, 23456, 34567, 45678, 1, 0),
    complete: true,
    cost: null,
    unpriced,
  })
  const todayHistory = makeAnswer({
    calls: 1,
    tokens: tokenCounts(200000, 20000, 10000, 5000, 1, 0),
    complete: true,
    cost: null,
    unpriced,
  })
  return {
    day1,
    day2,
    day3,
    todayAuto,
    todayHistory,
    month: aggregate([day1, day2, day3, todayAuto, todayHistory]),
  }
}

function alphaPartial() {
  const day1 = makeAnswer({
    calls: 1,
    tokens: tokenCounts(100000, 10000, 5000, 2000, 1, 0),
    complete: true,
    cost: costOf(0.5, 0.08, 0.01, 0.01),
  })
  const day2 = emptyAnswer()
  const day3 = makeAnswer({
    calls: 2,
    tokens: tokenCounts(50000, 5000, 2500, 1000, 1, 1),
    complete: false,
    cost: costOf(0.24, 0.04, 0.01, 0.01),
  })
  const todayAuto = makeAnswer({
    calls: 2,
    tokens: tokenCounts(123456, 23456, 34567, 45678, 1, 1),
    complete: false,
    cost: costOf(0.12, 0.05, 0.02, 0.01),
  })
  const todayHistory = makeAnswer({
    calls: 1,
    tokens: tokenCounts(200000, 20000, 10000, 5000, 1, 0),
    complete: true,
    cost: costOf(1.5, 0.4, 0.06, 0.04),
  })
  return {
    day1,
    day2,
    day3,
    todayAuto,
    todayHistory,
    month: aggregate([day1, day2, day3, todayAuto, todayHistory]),
  }
}

function alphaPartialFailure() {
  const day1 = makeAnswer({
    calls: 1,
    tokens: tokenCounts(100000, 10000, 5000, 2000, 1, 0),
    complete: true,
    cost: costOf(0.5, 0.08, 0.01, 0.01),
  })
  const day2 = emptyAnswer()
  const day3 = makeAnswer({
    calls: 1,
    tokens: tokenCounts(50000, 5000, 2500, 1000, 1, 0),
    complete: true,
    cost: costOf(0.24, 0.04, 0.01, 0.01),
  })
  const todayAuto = makeAnswer({
    calls: 1,
    tokens: tokenCounts(123456, 23456, 34567, 45678, 1, 0),
    complete: true,
    cost: costOf(0.12, 0.05, 0.02, 0.01),
  })
  const todayHistory = makeAnswer({
    calls: 2,
    successes: 1,
    failures: 1,
    retries: 1,
    tokens: tokenCounts(200000, 20000, 10000, 5000, 2, 0),
    complete: true,
    cost: costOf(1.5, 0.4, 0.06, 0.04),
  })
  return {
    day1,
    day2,
    day3,
    todayAuto,
    todayHistory,
    month: aggregate([day1, day2, day3, todayAuto, todayHistory]),
  }
}

function symbolsAlpha() {
  const day1 = emptyAnswer()
  const day2 = emptyAnswer()
  const day3 = emptyAnswer()
  const todayAuto = makeAnswer({
    calls: 1,
    tokens: tokenCounts(10000, 1000, 500, 100, 1, 0),
    complete: true,
    cost: [
      { currency: 'CNY', input: 0.8, output: 0.1, cache_read: 0.05, cache_write: 0.05, total: 1 },
    ],
  })
  const todayHistory = makeAnswer({
    calls: 1,
    tokens: tokenCounts(20000, 2000, 1000, 200, 1, 0),
    complete: true,
    cost: [
      { currency: 'JPY', input: 1.5, output: 0.3, cache_read: 0.1, cache_write: 0.1, total: 2 },
    ],
  })
  return {
    day1,
    day2,
    day3,
    todayAuto,
    todayHistory,
    month: aggregate([day1, day2, day3, todayAuto, todayHistory]),
  }
}

/**
 * Aggregate synthetic ledger calls the way formem answers `/observer_usage`: filter by inclusive
 * `started_at` milliseconds and exact task/project, then sum counts, tokens, and cost per currency.
 * @param records - selected ledger calls.
 * @returns the formem-shaped aggregate answer.
 */
function summarizeLedger(records) {
  if (records.length === 0) return emptyAnswer()
  const totals = new Map()
  for (const record of records) {
    totals.set(record.currency, round6((totals.get(record.currency) ?? 0) + record.total))
  }
  const cost = [...totals.entries()]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([currency, total]) => ({
      currency,
      input: total,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      total,
    }))
  const sum = (pick) => records.reduce((total, record) => total + pick(record), 0)
  return {
    calls: records.length,
    successes: records.length,
    failures: 0,
    retries: 0,
    tokens: {
      input: sum((record) => record.tokens.input),
      output: sum((record) => record.tokens.output),
      cache_input: sum((record) => record.tokens.cache_input),
      cache_creation_input: sum((record) => record.tokens.cache_creation_input),
      calls_with_usage: records.length,
      calls_without_usage: 0,
    },
    usage_complete: true,
    cost,
    unpriced_models: [],
  }
}

const LEDGERS = new Map()

function ledgerPair(mode) {
  const key =
    mode === 'two-projects' || mode === 'slow-project-b' || mode === 'fail-alpha'
      ? 'two-projects'
      : mode === 'unpriced'
        ? 'unpriced'
        : mode === 'partial-usage'
          ? 'partial-usage'
          : mode === 'partial-failure'
            ? 'partial-failure'
            : mode === 'symbols'
              ? 'symbols'
              : 'contract'
  if (!LEDGERS.has(key)) {
    if (key === 'two-projects') LEDGERS.set(key, { alpha: normalAlpha(), beta: betaTwo() })
    else if (key === 'unpriced') LEDGERS.set(key, { alpha: alphaUnpriced(), beta: betaZero() })
    else if (key === 'partial-usage') LEDGERS.set(key, { alpha: alphaPartial(), beta: betaZero() })
    else if (key === 'partial-failure') {
      LEDGERS.set(key, { alpha: alphaPartialFailure(), beta: betaZero() })
    } else if (key === 'symbols') LEDGERS.set(key, { alpha: symbolsAlpha(), beta: betaZero() })
    else LEDGERS.set(key, { alpha: normalAlpha(), beta: betaZero() })
  }
  return LEDGERS.get(key)
}

const DECOY_USAGE = {
  calls: 424242,
  successes: 424242,
  failures: 0,
  retries: 0,
  tokens: {
    input: 424242,
    output: 424242,
    cache_input: 0,
    cache_creation_input: 0,
    calls_with_usage: 424242,
    calls_without_usage: 0,
  },
  usage_complete: true,
  cost: [
    { currency: 'CNY', input: 424242, output: 0, cache_read: 0, cache_write: 0, total: 424242 },
  ],
  unpriced_models: [],
}

const DECOY_HISTORY = {
  open_tasks: 777,
  tasks: [{ task_id: 'decoy-history-task', state: 'pending' }],
}

function sendJson(response, status, payload) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(payload))
}

function rangeOf(body) {
  const since = typeof body?.since === 'string' ? body.since : ''
  const until = typeof body?.until === 'string' ? body.until : ''
  const sinceDate =
    since !== '' && !Number.isNaN(Date.parse(since)) ? localDateOf(new Date(since)) : ''
  const fullDay = isFullDayUntil(until)
  const task = body?.task
  if (task === 'history') return { kind: sinceDate === TODAY ? 'todayHistory' : 'empty', day: null }
  if (task === 'incremental') {
    if (fullDay) return { kind: 'day', day: sinceDate }
    if (sinceDate === TODAY) return { kind: 'todayAuto', day: null }
    return { kind: 'day', day: sinceDate }
  }
  if (task === undefined) {
    if (sinceDate === monthStart(TODAY)) return { kind: 'month', day: null }
    if (fullDay) return { kind: 'day', day: sinceDate }
  }
  return { kind: 'empty', day: null }
}

function pickRange(ledger, range) {
  if (range.kind === 'todayAuto') return ledger.todayAuto
  if (range.kind === 'todayHistory') return ledger.todayHistory
  if (range.kind === 'month') return ledger.month
  if (range.kind === 'day') {
    if (range.day === D1) return ledger.day1
    if (range.day === D2) return ledger.day2
    if (range.day === D3) return ledger.day3
  }
  return emptyAnswer()
}

function createFakeReme({ port }) {
  const state = {
    mode: 'normal',
    startedAt: DEFAULT_STARTED_AT,
    projects: { alpha: null, beta: null },
    requests: [],
  }
  let server = null
  const url = `http://127.0.0.1:${String(port)}`

  const projectOf = (body) => {
    const requested = body?.project
    if (requested === undefined || requested === null || requested === '') return 'all'
    if (requested === state.projects.alpha) return 'alpha'
    if (requested === state.projects.beta) return 'beta'
    return 'unknown'
  }

  const usageAnswer = (body) => {
    const project = projectOf(body)
    if (project === 'unknown') return { status: 404, payload: null }
    if (state.mode === 'ledger') {
      const sinceMs = Date.parse(body?.since)
      const untilMs = Date.parse(body?.until)
      if (Number.isNaN(sinceMs) || Number.isNaN(untilMs)) {
        return { status: 200, payload: { success: true, answer: emptyAnswer(), metadata: {} } }
      }
      const selected = LEDGER_RECORDS.filter((record) => {
        const at = Date.parse(record.started_at)
        if (at < sinceMs || at > untilMs) return false
        if (body?.task !== undefined && record.task !== body.task) return false
        if (project !== 'all' && record.owner !== project) return false
        return true
      })
      return {
        status: 200,
        payload: { success: true, answer: summarizeLedger(selected), metadata: {} },
      }
    }
    const pair = ledgerPair(state.mode)
    const range = rangeOf(body)
    let answer
    if (project === 'all') {
      if (range.kind === 'todayAuto') {
        answer = aggregate([pair.alpha.todayAuto, pair.beta.todayAuto])
      } else if (range.kind === 'todayHistory') {
        answer = aggregate([pair.alpha.todayHistory, pair.beta.todayHistory])
      } else if (range.kind === 'month') {
        answer = aggregate([pair.alpha.month, pair.beta.month])
      } else if (range.kind === 'day') {
        answer = aggregate([pickRange(pair.alpha, range), pickRange(pair.beta, range)])
      } else {
        answer = emptyAnswer()
      }
    } else {
      answer = pickRange(pair[project], range)
    }
    return { status: 200, payload: { success: true, answer, metadata: {} } }
  }

  const statusAnswer = () => {
    const observer = {
      configured: true,
      enabled: true,
      model: { provider: 'deepseek', model: 'deepseek-chat' },
      started_at: state.startedAt,
      pending_events: 3,
      unowned_events: 1,
      processed_events: 42,
      episodes: 12,
      blocked_batches: 1,
    }
    if (state.mode === 'disabled') observer.enabled = false
    if (state.mode === 'unconfigured') {
      observer.configured = false
      observer.model = null
    }
    return {
      success: true,
      answer: { observer, usage: DECOY_USAGE, history: DECOY_HISTORY },
      metadata: {},
    }
  }

  const handle = async (request, response) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    let raw = ''
    for await (const chunk of request) raw += String(chunk)
    let body = null
    if (raw !== '') {
      try {
        body = JSON.parse(raw)
      } catch {
        body = raw
      }
    }
    state.requests.push({
      path,
      method: request.method ?? 'GET',
      body,
      at: performance.now(),
    })
    if (path === '/__observer') {
      sendJson(response, 200, {
        mode: state.mode,
        startedAt: state.startedAt,
        projects: state.projects,
        requests: state.requests,
      })
      return
    }
    if (path === '/__mode') {
      if (body !== null && typeof body === 'object') {
        if (body.mode !== undefined) state.mode = String(body.mode)
        if (body.projects !== undefined) state.projects = { ...state.projects, ...body.projects }
        if ('startedAt' in body) {
          state.startedAt =
            body.startedAt === null || body.startedAt === undefined
              ? DEFAULT_STARTED_AT
              : String(body.startedAt)
        }
      }
      sendJson(response, 200, { ok: true, mode: state.mode, startedAt: state.startedAt })
      return
    }
    if (state.mode === 'missing' && (path === '/observer_status' || path === '/observer_usage')) {
      response.writeHead(404).end('not found')
      return
    }
    if (path === '/observer_status' && request.method === 'POST') {
      sendJson(response, 200, statusAnswer())
      return
    }
    if (path === '/observer_usage' && request.method === 'POST') {
      if (state.mode === 'slow-project-b' && body?.project === state.projects.beta) {
        await pause(900)
      }
      if (state.mode === 'fail-alpha' && body?.project === state.projects.alpha) {
        response.writeHead(500).end('observer alpha failed')
        return
      }
      if (
        state.mode === 'partial-failure' &&
        body?.task === 'incremental' &&
        isFullDayUntil(body?.until) &&
        typeof body?.since === 'string' &&
        localDateOf(new Date(body.since)) === PARTIAL_FAILURE_DAY
      ) {
        response.writeHead(500).end('observer day failed')
        return
      }
      const result = usageAnswer(body)
      if (result.status !== 200) {
        response
          .writeHead(result.status)
          .end(result.status === 500 ? 'observer day failed' : 'not found')
        return
      }
      sendJson(response, 200, result.payload)
      return
    }
    response.writeHead(404).end('not found')
  }

  const listenOnce = () =>
    new Promise((resolve, reject) => {
      const created = createServer((request, response) => {
        void handle(request, response).catch(() => {
          response.writeHead(500).end('server error')
        })
      })
      created.once('error', reject)
      created.listen(port, '127.0.0.1', () => {
        created.off('error', reject)
        server = created
        resolve()
      })
    })

  const listen = async () => {
    let lastError
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        await listenOnce()
        return
      } catch (error) {
        lastError = error
        await pause(100)
      }
    }
    throw lastError
  }

  const start = async () => {
    await listen()
  }

  const close = async () => {
    if (server === null) return
    const current = server
    server = null
    current.closeAllConnections()
    await new Promise((resolve) => {
      current.close(() => {
        resolve()
      })
    })
  }

  const reopen = async () => {
    await listen()
  }

  const setFakeMode = async (mode, options = {}) => {
    const payload = { mode }
    if (options.projects !== undefined) payload.projects = options.projects
    if ('startedAt' in options) payload.startedAt = options.startedAt
    const response = await fetch(`${url}/__mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!response.ok) {
      throw new AcceptanceError(`fake /__mode failed with HTTP ${String(response.status)}`)
    }
    return response.json()
  }

  return {
    url,
    port,
    state,
    start,
    close,
    reopen,
    setMode: setFakeMode,
    requests: () => state.requests,
    appRequests: () => state.requests.filter((entry) => !entry.path.startsWith('/__')),
    observerRequests: () =>
      state.requests.filter(
        (entry) => entry.path === '/observer_status' || entry.path === '/observer_usage',
      ),
  }
}

function describeRanges(ranges) {
  return {
    status: ranges.status.length,
    todayAuto: ranges.todayAuto.body,
    todayHistory: ranges.todayHistory.body,
    month: ranges.month.body,
    days: ranges.days.map((entry) => entry.body),
  }
}

function validateCostRanges(requests, { today, days, clockUtc, label = 'cost ranges' }) {
  const app = requests.filter(
    (entry) => entry.path === '/observer_status' || entry.path === '/observer_usage',
  )
  const status = app.filter((entry) => entry.path === '/observer_status')
  const usage = app.filter((entry) => entry.path === '/observer_usage')
  check(status.length === 1, `${label}: exactly one /observer_status request`)
  const todayMid = midnight(today)
  const monthMid = midnight(monthStart(today))
  const todayAuto = usage.filter(
    (entry) =>
      entry.body?.task === 'incremental' &&
      entry.body?.since === todayMid &&
      !isFullDayUntil(entry.body?.until),
  )
  const todayHistory = usage.filter(
    (entry) => entry.body?.task === 'history' && entry.body?.since === todayMid,
  )
  const month = usage.filter(
    (entry) => entry.body?.task === undefined && entry.body?.since === monthMid,
  )
  const dayRequests = usage.filter(
    (entry) => entry.body?.task === 'incremental' && isFullDayUntil(entry.body?.until),
  )
  check(todayAuto.length === 1, `${label}: one incremental range for today`)
  check(todayHistory.length === 1, `${label}: one history range for today`)
  check(month.length === 1, `${label}: one untasked month range`)
  check(dayRequests.length === days.length, `${label}: ${String(days.length)} complete-day ranges`)
  const classified = new Set([...todayAuto, ...todayHistory, ...month, ...dayRequests])
  const unclassified = usage.filter((entry) => !classified.has(entry))
  check(unclassified.length === 0, `${label}: every usage request is a known range`)
  check(
    usage.length === 3 + days.length,
    `${label}: ${String(usage.length)} usage requests in total`,
  )

  const cutoff = todayAuto[0].body.until
  check(hasTimeZone(cutoff), `${label}: today cutoff carries a time zone`)
  check(localDateOf(new Date(cutoff)) === today, `${label}: today cutoff falls on the local date`)
  if (clockUtc !== undefined) {
    check(cutoff === clockUtc, `${label}: today cutoff is the fixed test clock (${clockUtc})`)
  }
  check(
    todayHistory[0].body.until === cutoff && month[0].body.until === cutoff,
    `${label}: today auto, today history and month share one cutoff`,
  )
  for (const entry of [todayAuto[0], todayHistory[0], month[0]]) {
    check(
      hasExplicitOffset(entry.body.since),
      `${label}: ${entry.body.task ?? 'month'} since has an explicit offset`,
    )
    check(
      entry.body.since.endsWith(`T00:00:00.000000${OFFSET}`),
      `${label}: ${entry.body.task ?? 'month'} since is an exact local midnight`,
    )
    check(
      Date.parse(entry.body.until) >= Date.parse(entry.body.since),
      `${label}: ${entry.body.task ?? 'month'} range is not inverted`,
    )
  }
  check(month[0].body.since === monthMid, `${label}: month range starts at the first of the month`)
  check(
    todayAuto[0].body.since === todayMid,
    `${label}: today auto starts at today's local midnight`,
  )
  check(
    todayHistory[0].body.since === todayMid,
    `${label}: today history starts at today's local midnight`,
  )

  const sorted = [...dayRequests].toSorted(
    (left, right) => Date.parse(left.body.since) - Date.parse(right.body.since),
  )
  const expectedDays = [...days]
  for (const [index, day] of expectedDays.entries()) {
    const entry = sorted[index]
    if (entry === undefined) throw new AcceptanceError(`${label}: missing day range for ${day}`)
    check(entry.body.since === midnight(day), `${label}: day ${day} starts at local midnight`)
    check(
      entry.body.until === instant(day, '23:59:59.999999'),
      `${label}: day ${day} ends one microsecond before the next midnight`,
    )
    check(hasExplicitOffset(entry.body.since), `${label}: day ${day} since has an explicit offset`)
    check(hasExplicitOffset(entry.body.until), `${label}: day ${day} until has an explicit offset`)
    check(
      entry.body.since.endsWith(`T00:00:00.000000${OFFSET}`) &&
        entry.body.until.endsWith(`T23:59:59.999999${OFFSET}`),
      `${label}: day ${day} keeps the ${OFFSET} offset on both ends`,
    )
    check(
      localDateOf(new Date(entry.body.since)) === day &&
        localDateOf(new Date(entry.body.until)) === day,
      `${label}: day ${day} range stays on one local date`,
    )
    check(day !== today, `${label}: day ${day} is not today`)
  }
  check(
    new Set(sorted.map((entry) => entry.body.since)).size === sorted.length,
    `${label}: complete-day ranges are unique`,
  )
  for (let index = 0; index + 1 < sorted.length; index += 1) {
    const left = sorted[index]
    const right = sorted[index + 1]
    check(
      Date.parse(left.body.until) < Date.parse(right.body.since),
      `${label}: day ${localDateOf(new Date(left.body.since))} and ${localDateOf(new Date(right.body.since))} do not overlap`,
    )
    check(
      Date.parse(left.body.until) <
        Date.parse(midnight(addDays(localDateOf(new Date(left.body.since)), 1))),
      `${label}: day ${localDateOf(new Date(left.body.since))} never reaches the next local midnight`,
    )
  }
  check(
    !sorted.some((entry) => entry.body.since === todayMid),
    `${label}: today is not also requested as a complete day`,
  )
  return {
    status,
    usage,
    todayAuto: todayAuto[0],
    todayHistory: todayHistory[0],
    month: month[0],
    days: sorted,
  }
}

async function postJson(url, path, body) {
  const response = await fetch(`${url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  let payload = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  return { status: response.status, payload }
}

async function freePort() {
  const server = createNetServer()
  await new Promise((done) => {
    server.listen(0, '127.0.0.1', () => {
      done()
    })
  })
  const { port } = server.address()
  await new Promise((done) => {
    server.close(() => {
      done()
    })
  })
  return port
}

function runCommand(command, args, options) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', fail)
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      fail(new AcceptanceError(`${command} exceeded ${String(options.timeoutMs)}ms`))
    }, options.timeoutMs)
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ code, stdout, stderr })
    })
  })
}

function ownerKey(directory) {
  const resolved = realpathSync(directory)
  let current = resolved
  for (;;) {
    if (existsSync(join(current, '.git')) || existsSync(join(current, '.jj'))) {
      return `repo:${current}`
    }
    const parent = dirname(current)
    if (parent === current) return `dir:${resolved}`
    current = parent
  }
}

async function writeLocale(home, locale) {
  await writeFile(
    join(home, 'profiles/web/cordis.patch.yml'),
    ['- id: locale', '  config:', `    preference: ${locale}`, ''].join('\n'),
  )
}

async function writeHome(home, remeUrl, locale) {
  const profile = join(home, 'profiles/web')
  await mkdir(join(profile, 'node_modules'), { recursive: true })
  await writeFile(
    join(profile, 'package.json'),
    JSON.stringify(
      {
        name: 'dsh-profile-web',
        private: true,
        dependencies: { 'dsh-reme': '0.1.0' },
        dsh: {
          profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-reme'] },
        },
      },
      null,
      2,
    ),
  )
  await symlink(PACKAGE, join(profile, 'node_modules/dsh-reme'), 'dir')
  const patch = join(home, 'overlay.patch.yml')
  await writeFile(
    patch,
    [
      '- insert:',
      '    - id: reme-fake-provider',
      `      name: '${PROVIDER}'`,
      '    - id: reme',
      `      name: '${join(PACKAGE, 'lib/index.js')}'`,
      '      config:',
      `        endpoint: '${remeUrl}'`,
      '        enabled: false',
      '        ingest:',
      '          enabled: false',
      '        trace:',
      '          enabled: false',
      '- id: agent-default-model',
      '  config:',
      '    provider: reme-fake',
      '    model: reme-fake',
      '- id: session-title-llm',
      '  disabled: true',
      '',
    ].join('\n'),
  )
  await writeLocale(home, locale)
  return patch
}

async function runTurn(home, patch, workspace, prompt) {
  const result = await runCommand('dsh', ['headless', '--patch', patch, prompt], {
    cwd: workspace,
    env: {
      DSH_HOME: home,
      DSH_TELEMETRY_DISABLED: '1',
      TZ: TIME_ZONE,
      no_proxy: PROXY_BYPASS,
      NO_PROXY: PROXY_BYPASS,
    },
    timeoutMs: 180_000,
  })
  if (result.code !== 0) {
    throw new AcceptanceError(
      `headless turn failed (${String(result.code)}):\n${result.stdout}\n${result.stderr}`.slice(
        0,
        4000,
      ),
    )
  }
}

function startWeb(home, patch, port) {
  const command = `dsh --profile web --patch ${patch} --no-open --host 127.0.0.1 --port ${String(port)}`
  const child = spawn(
    'dsh',
    [
      '--profile',
      'web',
      '--patch',
      patch,
      '--no-open',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
    ],
    {
      env: {
        ...process.env,
        DSH_HOME: home,
        DSH_TELEMETRY_DISABLED: '1',
        TZ: TIME_ZONE,
        no_proxy: PROXY_BYPASS,
        NO_PROXY: PROXY_BYPASS,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let output = ''
  let errors = ''
  child.stdout.on('data', (chunk) => {
    output += String(chunk)
  })
  child.stderr.on('data', (chunk) => {
    errors += String(chunk)
  })
  child.on('exit', (code) => {
    if (code !== 0 && code !== null) {
      console.error(`dsh web exited ${String(code)}\n${errors.slice(0, 2000)}`)
    }
  })
  return {
    command,
    url: async () => {
      const deadline = Date.now() + 90_000
      while (Date.now() < deadline) {
        const match = /http:\/\/127\.0\.0\.1:\d+\/\S*/u.exec(output)
        if (match !== null) return match[0]
        if (child.exitCode !== null) {
          throw new AcceptanceError(
            `dsh web exited before printing a URL:\n${output}\n${errors}`.slice(0, 4000),
          )
        }
        await pause(250)
      }
      throw new AcceptanceError(`dsh web printed no URL:\n${output}\n${errors}`.slice(0, 4000))
    },
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill('SIGKILL')
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
    output: () => `${output}\n${errors}`,
  }
}

function chromiumBinary() {
  for (const name of CHROMIUM_CANDIDATES) {
    const probe = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' })
    if (probe.status === 0 && probe.stdout.trim() !== '') return probe.stdout.trim()
  }
  throw new AcceptanceError('no chromium binary found; install chromium or set PATH')
}

function launchChromium(userDataDir, port) {
  const binary = chromiumBinary()
  const child = spawn(
    binary,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      `--remote-debugging-port=${String(port)}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
  })
  return { child, port, binary, stderr: () => stderr }
}

async function connectChromium(browser) {
  const deadline = Date.now() + 20_000
  for (;;) {
    const pages = await fetch(`http://127.0.0.1:${String(browser.port)}/json/list`)
      .then((response) => response.json())
      .catch(() => undefined)
    const page = pages?.find((candidate) => candidate.type === 'page')
    if (page !== undefined) {
      const socket = new WebSocket(page.webSocketDebuggerUrl)
      await new Promise((done, fail) => {
        socket.addEventListener('open', done, { once: true })
        socket.addEventListener('error', fail, { once: true })
      })
      return createCdp(socket)
    }
    if (Date.now() > deadline) {
      throw new AcceptanceError(`chromium exposed no page: ${browser.stderr()}`)
    }
    await pause(200)
  }
}

function createCdp(socket) {
  let nextId = 0
  const pending = new Map()
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    const entry = pending.get(message.id)
    if (entry === undefined) return
    pending.delete(message.id)
    if (message.error) entry.fail(new Error(JSON.stringify(message.error)))
    else entry.done(message.result)
  })
  const send = (method, params = {}) =>
    new Promise((done, fail) => {
      const id = (nextId += 1)
      pending.set(id, { done, fail })
      socket.send(JSON.stringify({ id, method, params }))
    })
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    if (result.exceptionDetails) throw new AcceptanceError(JSON.stringify(result.exceptionDetails))
    return result.result.value
  }
  return { send, evaluate, close: () => socket.close() }
}

async function waitFor(probe, timeoutMs = 20_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== undefined && value !== false && value !== null) return value
    if (Date.now() > deadline) throw new AcceptanceError(`timed out waiting for ${label}`)
    await pause(150)
  }
}

async function clickLabel(cdp, label) {
  return cdp.evaluate(`(() => {
    const nodes = [...document.querySelectorAll('button,[role="button"],a,[role="treeitem"]')]
    const hit = nodes.find((node) => ((node.getAttribute('aria-label') ?? node.innerText) ?? '').trim() === ${JSON.stringify(label)})
    if (hit === undefined) return false
    hit.click()
    return true
  })()`)
}

async function pressMouse(cdp, point) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y })
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: point.x,
    y: point.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  })
  await pause(60)
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: point.x,
    y: point.y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  })
  await pause(250)
}

async function pressTouch(cdp, point) {
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: point.x, y: point.y, radiusX: 8, radiusY: 8, force: 1 }],
  })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await pause(350)
}

async function pressKey(cdp, key) {
  const code = key === ' ' ? 'Space' : key
  const virtualKeyCode = key === 'Enter' ? 13 : key === ' ' ? 32 : key === 'Escape' ? 27 : 0
  const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined
  const event = {
    key,
    code,
    windowsVirtualKeyCode: virtualKeyCode,
    nativeVirtualKeyCode: virtualKeyCode,
    ...(text === undefined ? {} : { text, unmodifiedText: text }),
  }
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...event })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event })
  await pause(250)
}

const DOM_SNAPSHOT = `(() => {
  const q = (selector, root) => (root || document).querySelector(selector);
  const text = (selector, root) => {
    const el = q(selector, root);
    return el === null ? null : (el.innerText || el.textContent || '').trim();
  };
  const attr = (el, name) => (el === null ? null : el.getAttribute(name));
  const dialog = q('[data-shortcut-modal="settings"]');
  const nav = dialog === null
    ? []
    : [...dialog.querySelectorAll('nav button')].map((el) => (el.innerText || el.textContent || '').trim());
  const page = q('[data-observer-page]');
  if (page === null) return { present: false, nav, dialog: dialog !== null };
  const details = q('[data-observer-details]', page);
  const panel = q('[data-observer-details-panel]', page);
  const average = q('[data-observer-average]', page);
  const status = q('[data-observer-status]', page);
  const refresh = q('[data-observer-refresh]', page);
  const project = q('[data-observer-project]', page);
  const projectTrigger = project === null
    ? null
    : project.matches('[role="combobox"], button')
      ? project
      : (project.querySelector('[role="combobox"], button') ?? project);
  const projectText = projectTrigger === null ? null : (projectTrigger.innerText || projectTrigger.textContent || '').trim();
  const projectAria = projectTrigger === null ? null : projectTrigger.getAttribute('aria-label');
  const trend = [...page.querySelectorAll('[data-observer-day]')].map((el) => ({
    day: attr(el, 'data-day'),
    knownAttr: attr(el, 'data-known'),
    knownHas: el.hasAttribute('data-known'),
    todayAttr: attr(el, 'data-today'),
    todayHas: el.hasAttribute('data-today'),
    text: (el.innerText || el.textContent || '').trim(),
  }));
  const notices = [...page.querySelectorAll('[data-observer-notice]')].map((el) => ({
    kind: attr(el, 'data-kind'),
    text: (el.innerText || el.textContent || '').trim(),
  }));
  return {
    present: true,
    text: (page.innerText || page.textContent || '').trim(),
    title: text('[data-observer-title]', page),
    updated: text('[data-observer-updated]', page),
    refresh: { disabled: refresh === null ? null : refresh.disabled, text: text('[data-observer-refresh]', page) },
    project: { text: projectText, ariaLabel: projectAria, accessibleName: projectAria || projectText },
    status: { state: attr(status, 'data-state'), text: status === null ? null : (status.innerText || status.textContent || '').trim() },
    today: text('[data-observer-today]', page),
    todayHistory: text('[data-observer-today-history]', page),
    average: {
      present: average !== null,
      text: average === null ? null : (average.innerText || average.textContent || '').trim(),
      days: attr(average, 'data-days'),
      unknownDays: attr(average, 'data-unknown-days'),
    },
    month: text('[data-observer-month]', page),
    trend,
    details: {
      expanded: attr(details, 'aria-expanded'),
      panel: panel !== null,
      panelText: panel === null ? null : (panel.innerText || panel.textContent || '').trim(),
    },
    notices,
    nav,
    overflow: {
      innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      pageScrollWidth: page.scrollWidth,
      pageClientWidth: page.clientWidth,
    },
  };
})()`

async function snapshotDom(cdp) {
  return cdp.evaluate(DOM_SNAPSHOT)
}

function flag(row, key) {
  const has = row[`${key}Has`]
  const value = row[`${key}Attr`]
  if (!has) return false
  if (value === null || value === '' || value === 'true') return true
  if (value === 'false') return false
  return Boolean(value)
}

function digitsOf(text) {
  return (text ?? '').replaceAll(',', '').match(/\d+/gu) ?? []
}

function hasNumber(text, value) {
  return digitsOf(text).includes(String(value))
}

function includesText(value, expected, label) {
  check(typeof value === 'string' && value.includes(expected), `${label} shows "${expected}"`)
}

function excludesText(value, forbidden, label) {
  check(typeof value !== 'string' || !value.includes(forbidden), `${label} omits "${forbidden}"`)
}

function expectPageText(dom, expected, label) {
  check(typeof dom.text === 'string' && dom.text.includes(expected), `${label} shows "${expected}"`)
}

function checkNumber(text, value, label) {
  check(hasNumber(text, value), `${label} shows ${String(value)}`)
}

function checkNoNumber(text, value, label) {
  check(!hasNumber(text, value), `${label} omits ${String(value)}`)
}

function dateVariants(day, locale) {
  const [year, month, date] = day.split('-').map(Number)
  const at = new Date(`${day}T12:00:00${OFFSET}`)
  const variants = [
    day,
    day.replaceAll('-', '/'),
    `${String(month)}/${String(date)}`,
    `${String(month)}月${String(date)}日`,
    `${String(month)}.${String(date)}`,
    `${String(year)}年${String(month)}月${String(date)}日`,
  ]
  if (locale === 'en') {
    variants.push(
      new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(at),
      new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric' }).format(
        at,
      ),
    )
  }
  return variants
}

function assertStatusStarted(run, dom, day) {
  const copy = run.copy
  check(
    typeof dom.status.text === 'string' && dom.status.text.includes(copy.statusStarted('').trim()),
    `status strip names the tracking start`,
  )
  const variants = dateVariants(day, run.locale)
  check(
    variants.some((variant) => (dom.status.text ?? '').includes(variant)),
    `status strip shows the tracking start date (${day})`,
  )
}

function assertStatusFacts(run, dom) {
  const copy = run.copy
  includesText(dom.status.text, copy.statusModel('deepseek/deepseek-chat'), 'status model')
  includesText(dom.status.text, copy.statusPending(3), 'status pending count')
  includesText(dom.status.text, copy.statusUnowned(1), 'status unowned count')
  includesText(dom.status.text, copy.statusProcessed(42), 'status processed count')
  includesText(dom.status.text, copy.statusEpisodes(12), 'status episode count')
  includesText(dom.status.text, copy.statusBlocked(1), 'status blocked count')
}

function assertProjectName(run, dom, visible, label) {
  const expected = run.copy.filterByProjectValue(visible)
  const name = dom.project.accessibleName ?? ''
  check(name === expected, `${label}: project Select accessible name is "${expected}"`)
  check(
    typeof dom.project.text === 'string' && dom.project.text.includes(visible),
    `${label}: project Select shows the visible choice "${visible}"`,
  )
  check(name.includes(visible), `${label}: accessible name includes the visible choice`)
}

async function assertBrowserClock(run, expectedUtc) {
  const state = await run.cdp.evaluate(`(() => ({
    now: new Date().toISOString(),
    nowMs: Date.now(),
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    explicit: new Date(0).toISOString(),
    parse: Date.parse('2026-12-17T10:30:00+08:00'),
    utc: Date.UTC(2026, 11, 17, 2, 30),
  }))()`)
  check(state.now === expectedUtc, `browser new Date() is pinned to ${expectedUtc}`)
  check(
    state.nowMs === Date.parse(expectedUtc),
    `browser Date.now() is pinned to the fixed instant`,
  )
  check(state.tz === TIME_ZONE, `browser time zone is pinned to ${TIME_ZONE}`)
  check(state.explicit === '1970-01-01T00:00:00.000Z', 'browser keeps explicit Date arguments')
  check(state.parse === FIXED_NOW_MS, 'browser keeps Date.parse')
  check(state.utc === FIXED_NOW_MS, 'browser keeps Date.UTC')
}

function currentDays(run) {
  return averageWindow(run.startedAt, run.today)
}

function expectedFetchCount(run, { statusOk = true } = {}) {
  return 4 + (statusOk ? currentDays(run).length : 0)
}

function logRequestSummary(label, requests) {
  const status = requests.filter((entry) => entry.path === '/observer_status').length
  const usage = requests.filter((entry) => entry.path === '/observer_usage')
  const tasks = usage.map((entry) => {
    if (entry.body?.task === 'incremental') {
      return isFullDayUntil(entry.body?.until)
        ? `incremental:${String(entry.body.since).slice(0, 10)}`
        : 'incremental:today'
    }
    if (entry.body?.task === 'history') return 'history:today'
    return 'untasked:month'
  })
  console.log(
    `  request-summary ${label}: status=${String(status)} usage=${String(usage.length)} [${tasks.join(', ')}]`,
  )
}

async function applyClock(run, clock) {
  const fixedMs = Date.parse(clock)
  if (Number.isNaN(fixedMs)) throw new AcceptanceError(`invalid fixed clock ${clock}`)
  if (run.clockId !== null) {
    await run.cdp.send('Page.removeScriptToEvaluateOnNewDocument', {
      identifier: run.clockId,
    })
    run.clockId = null
  }
  const result = await run.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: clockSource(fixedMs),
  })
  run.clockId = result.identifier
  run.clock = clock
  run.clockMs = fixedMs
  run.clockUtc = new Date(fixedMs).toISOString()
  run.today = localDateOf(new Date(fixedMs))
  await run.cdp.send('Emulation.setTimezoneOverride', { timezoneId: TIME_ZONE })
  run.clockHistory.push({
    clock,
    utc: run.clockUtc,
    today: run.today,
    requestsBefore: run.fake.appRequests().length,
  })
}

async function openPage(cdp, url) {
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: 'light' }],
  })
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Page.navigate', { url })
  await waitFor(
    async () => (await cdp.evaluate('document.readyState')) === 'complete',
    60_000,
    'page load',
  )
  await pause(2500)
  for (const label of ['Continue', '继续', 'Open sidebar', '打开侧栏', 'Skip', '跳过']) {
    if (await clickLabel(cdp, label)) await pause(700)
  }
  await waitForSettingsEntry(cdp)
}

async function waitForSettingsEntry(cdp) {
  await waitFor(
    async () =>
      (await cdp.evaluate(`(() => {
        const labels = [...document.querySelectorAll('button[aria-label]')].map((button) => button.getAttribute('aria-label'))
        return labels.some((label) => ['设置', 'Settings', '账号菜单', 'Account menu'].includes(label)) || document.querySelector('[data-shortcut-modal="settings"]') !== null
      })()`)) === true,
    45_000,
    'settings entry',
  )
}

async function openSettings(cdp) {
  const hasDialog = async () =>
    (await cdp.evaluate(`document.querySelector('[data-shortcut-modal="settings"]') !== null`)) ===
    true
  if (await hasDialog()) return
  const clickAria = async (labels) =>
    cdp.evaluate(`(() => {
      const labels = ${JSON.stringify(labels)}
      const button = [...document.querySelectorAll('button[aria-label]')].find((node) => labels.includes(node.getAttribute('aria-label') ?? ''))
      if (button === undefined) return false
      button.click()
      return true
    })()`)
  const clickMenuItem = async (labels) =>
    cdp.evaluate(`(() => {
      const labels = ${JSON.stringify(labels)}
      const items = [...document.querySelectorAll('[role="menuitem"], [role="menu"] button, [role="menu"] [role="option"], [role="menu"] li')]
      const hit = items.find((node) => {
        const text = (node.innerText ?? node.textContent ?? '').trim()
        return labels.some((label) => text === label || text.startsWith(label + ' ') || text.includes(label))
      })
      if (hit === undefined) return { clicked: false, items: items.map((node) => (node.innerText ?? node.textContent ?? '').trim()) }
      hit.click()
      return { clicked: true }
    })()`)
  const waitDialog = async (timeout) => {
    try {
      await waitFor(
        async () =>
          (await cdp.evaluate(
            `document.querySelector('[data-shortcut-modal="settings"]') !== null`,
          )) === true,
        timeout,
        'settings dialog',
      )
      return true
    } catch {
      return false
    }
  }
  if ((await clickAria(['设置', 'Settings'])) === true && (await waitDialog(1500))) return
  for (const label of ['设置', 'Settings']) {
    if ((await clickLabel(cdp, label)) === true && (await waitDialog(1500))) return
  }
  for (const labels of [
    ['账号菜单', 'Account menu'],
    ['更多', 'More'],
  ]) {
    if ((await clickAria(labels)) !== true) continue
    await pause(500)
    const picked = await clickMenuItem(['设置', 'Settings'])
    if (picked.clicked === true && (await waitDialog(3000))) return
  }
  const menuTrigger = await cdp.evaluate(`(() => {
    const button = document.querySelector('button[aria-haspopup="menu"]')
    if (button === null) return false
    button.click()
    return true
  })()`)
  if (menuTrigger === true) {
    await pause(500)
    const picked = await clickMenuItem(['设置', 'Settings'])
    if (picked.clicked === true && (await waitDialog(3000))) return
  }
  const buttons = await cdp.evaluate(
    `[...document.querySelectorAll('button[aria-label]')].map((button) => button.getAttribute('aria-label')).slice(0, 30)`,
  )
  throw new AcceptanceError(`settings dialog did not open; aria-labels: ${JSON.stringify(buttons)}`)
}

async function openObserverSection(cdp, copy) {
  await waitFor(
    async () =>
      (await cdp.evaluate(
        `document.querySelector('[data-shortcut-modal="settings"]') !== null`,
      )) === true,
    5000,
    'settings dialog',
  )
  const nav = await cdp.evaluate(`(() => {
    const dialog = document.querySelector('[data-shortcut-modal="settings"]')
    const buttons = [...(dialog?.querySelectorAll('nav button') ?? [])]
    const wanted = ${JSON.stringify(copy.nav)}
    const hit = buttons.find((button) => (button.innerText ?? '').trim() === wanted)
    if (hit === undefined) return { clicked: false, labels: buttons.map((button) => (button.innerText ?? '').trim()) }
    hit.click()
    return { clicked: true, label: (hit.innerText ?? '').trim() }
  })()`)
  if (nav.clicked !== true) {
    throw new AcceptanceError(
      `memory settings section not found; nav labels: ${JSON.stringify(nav.labels)}`,
    )
  }
  await waitFor(
    async () =>
      (await cdp.evaluate(`document.querySelector('[data-observer-page]') !== null`)) === true,
    10_000,
    'observer page',
  )
}

async function reloadAndOpen(run) {
  await run.cdp.send('Page.reload')
  await waitFor(
    async () => (await run.cdp.evaluate('document.readyState')) === 'complete',
    60_000,
    'reload',
  )
  await pause(2500)
  for (const label of ['Continue', '继续', 'Open sidebar', '打开侧栏', 'Skip', '跳过']) {
    if (await clickLabel(run.cdp, label)) await pause(700)
  }
  await waitForSettingsEntry(run.cdp)
  await openSettings(run.cdp)
  await openObserverSection(run.cdp, run.copy)
}

async function closeSettings(cdp) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (
      (await cdp.evaluate(
        `document.querySelector('[data-shortcut-modal="settings"]') === null`,
      )) === true
    ) {
      return
    }
    await pressKey(cdp, 'Escape')
    await pause(350)
  }
  if (
    (await cdp.evaluate(`document.querySelector('[data-shortcut-modal="settings"]') === null`)) !==
    true
  ) {
    throw new AcceptanceError('settings dialog did not close')
  }
}

async function centerOf(cdp, selector) {
  const found = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (el === null) return false
    el.scrollIntoView({ block: 'center', inline: 'center' })
    return true
  })()`)
  if (found !== true) throw new AcceptanceError(`missing element ${selector}`)
  await pause(200)
  const point = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (el === null) return null
    const box = el.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) return { error: 'zero size' }
    return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2), rect: { left: Math.round(box.left), top: Math.round(box.top), right: Math.round(box.right), bottom: Math.round(box.bottom) }, viewport: { width: innerWidth, height: innerHeight } }
  })()`)
  if (point === null) throw new AcceptanceError(`missing element ${selector}`)
  if (point.error !== undefined)
    throw new AcceptanceError(`${selector} has no clickable box: ${point.error}`)
  return point
}

async function optionCenter(cdp, index) {
  const found = await cdp.evaluate(`(() => {
    const el = document.querySelectorAll('[role="option"]')[${String(index)}]
    if (el === undefined) return false
    el.scrollIntoView({ block: 'center', inline: 'center' })
    return true
  })()`)
  if (found !== true) throw new AcceptanceError(`missing project option ${String(index)}`)
  await pause(150)
  const point = await cdp.evaluate(`(() => {
    const el = document.querySelectorAll('[role="option"]')[${String(index)}]
    if (el === undefined) return null
    const box = el.getBoundingClientRect()
    return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }
  })()`)
  if (point === null) throw new AcceptanceError(`missing project option ${String(index)}`)
  return point
}

async function chooseProject(run, target, { touch = false } = {}) {
  const cdp = run.cdp
  const matcher =
    target === 'all'
      ? (text) => /全部项目|All projects/u.test(text)
      : target === 'alpha'
        ? (text) => /proj-alpha/u.test(text)
        : (text) => /proj-beta/u.test(text)
  const trigger = await centerOf(cdp, '[data-observer-project]')
  if (touch) await pressTouch(cdp, trigger)
  else await pressMouse(cdp, trigger)
  const options = await waitFor(
    async () => {
      const list = await cdp.evaluate(
        `(() => [...document.querySelectorAll('[role="option"]')].map((el) => ({ text: (el.innerText || el.textContent || '').trim(), selected: el.getAttribute('data-selected') })))()`,
      )
      return list.length > 0 ? list : null
    },
    5000,
    'project options',
  )
  const index = options.findIndex((option) => matcher(option.text))
  if (index < 0) {
    throw new AcceptanceError(
      `project option ${target} not found among ${JSON.stringify(options.map((option) => option.text))}`,
    )
  }
  const point = await optionCenter(cdp, index)
  if (touch) await pressTouch(cdp, point)
  else await pressMouse(cdp, point)
  await waitFor(
    async () =>
      (await cdp.evaluate(`(() => {
        const trigger = document.querySelector('[data-observer-project]')
        return document.querySelectorAll('[role="option"]').length === 0 || trigger?.getAttribute('aria-expanded') === 'false'
      })()`)) === true,
    5000,
    'project popup to close',
  )
  run.project = target === 'all' ? null : run.keys[target]
  await pause(200)
  return options
}

async function setMode(run, mode, { startedAt } = {}) {
  const options = { projects: run.keys }
  if (startedAt !== undefined) options.startedAt = startedAt
  await run.fake.setMode(mode, options)
  run.mode = mode
  if (startedAt !== undefined) {
    run.startedAt = startedAt === null ? DEFAULT_STARTED_AT : startedAt
  }
}

async function waitForFetch(run, { start, statusOk = true, label = 'observer fetch' }) {
  const expected = start + expectedFetchCount(run, { statusOk })
  await waitFor(
    () => run.fake.appRequests().length >= expected,
    15_000,
    `${label} requests (${String(expected - start)})`,
  )
  return expected
}

async function waitForSnapshot(run, predicate, label, timeout = 15_000) {
  return waitFor(
    async () => {
      const dom = await snapshotDom(run.cdp)
      if (dom.present !== true) return null
      return predicate(dom) ? dom : null
    },
    timeout,
    label,
  )
}

async function clickRefreshDom(run) {
  const clicked = await run.cdp.evaluate(`(() => {
    const button = document.querySelector('[data-observer-refresh]')
    if (button === null) return false
    button.click()
    return true
  })()`)
  if (clicked !== true) throw new AcceptanceError('refresh button not found')
}

async function clickRefreshMouse(run) {
  const point = await centerOf(run.cdp, '[data-observer-refresh]')
  await pressMouse(run.cdp, point)
}

async function clickRefreshTouch(run) {
  const point = await centerOf(run.cdp, '[data-observer-refresh]')
  await pressTouch(run.cdp, point)
}

async function refreshWith(run, options) {
  if (options.mode !== undefined) {
    await setMode(run, options.mode, { startedAt: options.startedAt })
  }
  const start = run.fake.appRequests().length
  if (options.click === 'mouse') await clickRefreshMouse(run)
  else if (options.click === 'touch') await clickRefreshTouch(run)
  else await clickRefreshDom(run)
  await waitForFetch(run, {
    start,
    statusOk: options.statusOk ?? true,
    label: options.label ?? 'refresh',
  })
  if (options.predicate !== undefined) {
    return waitForSnapshot(run, options.predicate, options.label ?? 'refresh data')
  }
  await pause(200)
  return snapshotDom(run.cdp)
}

async function ensureDetails(run, expanded) {
  const dom = await snapshotDom(run.cdp)
  if (dom.present !== true) throw new AcceptanceError('observer page not mounted')
  if ((dom.details.expanded === 'true') === expanded) return dom
  const clicked = await run.cdp.evaluate(`(() => {
    const button = document.querySelector('[data-observer-details]')
    if (button === null) return false
    button.click()
    return true
  })()`)
  if (clicked !== true) throw new AcceptanceError('details button not found')
  return waitForSnapshot(
    run,
    (next) => (next.details.expanded === 'true') === expanded && next.details.panel === expanded,
    expanded ? 'details to expand' : 'details to collapse',
  )
}

async function selectProjectAndWait(run, target, { touch = false, predicate, label } = {}) {
  const start = run.fake.appRequests().length
  await chooseProject(run, target, { touch })
  await waitForFetch(run, { start, statusOk: true, label: label ?? `select ${target}` })
  if (predicate !== undefined) {
    return waitForSnapshot(run, predicate, label ?? `select ${target}`)
  }
  await pause(200)
  return snapshotDom(run.cdp)
}

async function setViewport(
  cdp,
  viewport,
  { scheme = 'light', mobile = false, touch = false, scale = 2 } = {},
) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: scale,
    mobile,
  })
  await cdp.send('Emulation.setTouchEmulationEnabled', {
    enabled: touch,
    maxTouchPoints: touch ? 5 : 1,
  })
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: scheme }],
  })
  await pause(500)
}

async function scrollPageTop(cdp) {
  await cdp.evaluate(`(() => {
    let node = document.querySelector('[data-observer-page]')?.parentElement ?? null
    while (node !== null) {
      if (node.scrollHeight > node.clientHeight + 20 && ['auto', 'scroll'].includes(getComputedStyle(node).overflowY)) {
        node.scrollTop = 0
        return true
      }
      node = node.parentElement
    }
    window.scrollTo(0, 0)
    return false
  })()`)
  await pause(250)
}

async function screenshot(run, name) {
  const shot = await run.cdp.send('Page.captureScreenshot', { format: 'png' })
  const file = join(OUTPUT, `${name}.png`)
  writeFileSync(file, Buffer.from(shot.data, 'base64'))
  run.screenshots.push(file)
  console.log(`  shot ${file}`)
  return file
}

async function focusSelector(cdp, selector) {
  const focused = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (el === null) return false
    el.focus()
    return document.activeElement === el
  })()`)
  if (focused !== true) throw new AcceptanceError(`could not focus ${selector}`)
}

async function clickDetailsMouse(run) {
  const point = await centerOf(run.cdp, '[data-observer-details]')
  await pressMouse(run.cdp, point)
}

async function clickDetailsTouch(run) {
  const point = await centerOf(run.cdp, '[data-observer-details]')
  await pressTouch(run.cdp, point)
}

async function checkNarrowLayout(run, label) {
  const result = await run.cdp.evaluate(`(() => {
    const page = document.querySelector('[data-observer-page]')
    if (page === null) return { missing: true }
    const textNodes = []
    for (const el of page.querySelectorAll('*')) {
      const hasText = [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '')
      if (!hasText) continue
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) continue
      textNodes.push({
        tag: el.tagName,
        text: (el.textContent ?? '').trim().slice(0, 60),
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      })
    }
    return {
      missing: false,
      innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      pageScrollWidth: page.scrollWidth,
      pageClientWidth: page.clientWidth,
      textNodes,
    }
  })()`)
  if (result.missing === true) throw new AcceptanceError(`${label}: observer page missing`)
  check(
    result.docScrollWidth <= result.innerWidth + 1,
    `${label}: document has no horizontal overflow (${String(result.docScrollWidth)} <= ${String(result.innerWidth + 1)})`,
  )
  check(
    result.bodyScrollWidth <= result.innerWidth + 1,
    `${label}: body has no horizontal overflow (${String(result.bodyScrollWidth)} <= ${String(result.innerWidth + 1)})`,
  )
  check(
    result.pageScrollWidth <= result.pageClientWidth + 1,
    `${label}: page root has no horizontal overflow`,
  )
  const outside = result.textNodes.filter(
    (node) => node.left < -1 || node.right > result.innerWidth + 1,
  )
  check(
    outside.length === 0,
    `${label}: all text stays inside the viewport (${
      outside
        .slice(0, 3)
        .map((node) => `${node.tag}:${node.text}`)
        .join(' | ') || 'none outside'
    })`,
  )
  const clipped = result.textNodes.filter(
    (node) => node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1,
  )
  check(
    clipped.length === 0,
    `${label}: amounts, trend dates and status text are not clipped (${
      clipped
        .slice(0, 3)
        .map((node) => `${node.tag}:${node.text}`)
        .join(' | ') || 'none clipped'
    })`,
  )
  console.log(
    `  layout-summary ${label}: innerWidth=${String(result.innerWidth)} docScrollWidth=${String(result.docScrollWidth)} textNodes=${String(result.textNodes.length)}`,
  )
}

async function checkTouchTargets(run, label) {
  const info = await run.cdp.evaluate(`(() => {
    const selectors = ['[data-observer-refresh]', '[data-observer-details]', '[data-observer-project]']
    const targets = selectors.map((selector) => {
      const el = document.querySelector(selector)
      if (el === null) return { selector, missing: true }
      const rect = el.getBoundingClientRect()
      return { selector, width: Math.round(rect.width), height: Math.round(rect.height) }
    })
    return {
      coarse: matchMedia('(pointer: coarse)').matches,
      anyCoarse: matchMedia('(any-pointer: coarse)').matches,
      targets,
    }
  })()`)
  check(
    info.coarse === true || info.anyCoarse === true,
    `${label}: touch emulation reports a coarse pointer`,
  )
  for (const target of info.targets) {
    if (target.missing === true)
      throw new AcceptanceError(`${label}: missing touch target ${target.selector}`)
    check(
      target.height >= 44 && target.width >= 44,
      `${label}: ${target.selector} keeps a ${String(target.width)}x${String(target.height)} touch target`,
    )
  }
}

function preflight() {
  const pageSource = existsSync(join(PACKAGE, 'src/client/observer.tsx'))
  const channelSource = existsSync(join(PACKAGE, 'src/channel.ts'))
  const clientFile = join(PACKAGE, 'lib/client.js')
  const indexFile = join(PACKAGE, 'lib/index.js')
  console.log(
    `  sources: observer.tsx=${pageSource ? 'present' : 'missing'} channel.ts=${channelSource ? 'present' : 'missing'}`,
  )
  check(existsSync(indexFile), 'host bundle exists (run pnpm -C packages/reme run build)')
  check(existsSync(clientFile), 'client bundle exists (run pnpm -C packages/reme run build)')
  const clientText = readFileSync(clientFile, 'utf8')
  const indexText = readFileSync(indexFile, 'utf8')
  const clientReady = clientText.includes('data-observer-page')
  const hostReady = indexText.includes('dsh-reme/observer') && indexText.includes('observer_status')
  const clientFeaturesReady =
    clientText.includes('JP¥') && clientText.includes('filterByProjectValue')
  check(clientText.includes('settings.section'), 'client bundle registers the settings section')
  check(
    !clientText.includes('settings.plugins.tab'),
    'client bundle no longer nests under the plugins tab',
  )
  console.log(
    `  bundles: client data-observer-page=${clientReady ? 'present' : 'missing'} host observer channel=${hostReady ? 'present' : 'missing'} client project-name-and-jpy=${clientFeaturesReady ? 'present' : 'missing'}`,
  )
  if (!clientReady || !hostReady || !clientFeaturesReady) {
    throw new AcceptanceError(
      `observer page/channel is not ready (client=${clientReady ? 'ready' : 'not ready'}, host=${hostReady ? 'ready' : 'not ready'}, client-features=${clientFeaturesReady ? 'ready' : 'not ready'}); run pnpm -C packages/reme run build once the implementations land`,
    )
  }
}

function parseArgs(argv) {
  const options = { keep: false, build: false, fakeOnly: false }
  for (const arg of argv) {
    if (arg === '--keep') options.keep = true
    else if (arg === '--build') options.build = true
    else if (arg === '--fake-only') options.fakeOnly = true
    else
      throw new AcceptanceError(`unknown argument ${arg} (supported: --keep, --build, --fake-only)`)
  }
  return options
}

function selfTestClock() {
  const sandbox = {}
  runInNewContext(clockSource(FIXED_NOW_MS), sandbox)
  const fake = sandbox.Date
  check(typeof fake === 'function', 'clock script replaces globalThis.Date')
  check(fake.now() === FIXED_NOW_MS, 'clock script pins Date.now()')
  check(new fake().toISOString() === FIXED_NOW_UTC, 'clock script pins new Date()')
  check(
    new fake(0).toISOString() === '1970-01-01T00:00:00.000Z',
    'clock script keeps explicit Date arguments',
  )
  check(fake.parse(DEFAULT_CLOCK) === FIXED_NOW_MS, 'clock script keeps Date.parse')
  check(fake.UTC(2026, 11, 17, 2, 30) === FIXED_NOW_MS, 'clock script keeps Date.UTC')
  check(new fake() instanceof fake, 'clock script keeps Date instances')
  const cross = {}
  runInNewContext(clockSource(CROSS_MONTH_NOW_MS), cross)
  check(
    new cross.Date().toISOString() === CROSS_MONTH_NOW_UTC,
    'clock script switches to the cross-month instant',
  )
  check(cross.Date.now() === CROSS_MONTH_NOW_MS, 'cross-month clock pins Date.now()')
}

async function fakeSelfTest() {
  step('fake service self-test')
  selfTestClock()
  const port = await freePort()
  const fake = createFakeReme({ port })
  await fake.start()
  try {
    const keys = { alpha: 'dir:/tmp/self-alpha', beta: 'dir:/tmp/self-beta' }
    await fake.setMode('normal', { projects: keys })
    const status = await postJson(fake.url, '/observer_status', {})
    check(
      status.status === 200 && status.payload?.success === true,
      'status endpoint answers 200 with success',
    )
    check(status.payload?.answer?.observer?.enabled === true, 'status carries the observer object')
    check(
      status.payload?.answer?.observer?.started_at === DEFAULT_STARTED_AT,
      'status carries the configured start',
    )
    check(
      status.payload?.answer?.usage?.calls === 424242,
      'status carries a usage decoy the page must ignore',
    )
    check(
      Array.isArray(status.payload?.answer?.history?.tasks) &&
        status.payload.answer.history.tasks[0]?.task_id === 'decoy-history-task',
      'status carries a history decoy the page must ignore',
    )

    const asOf = FIXED_NOW_UTC
    const usage = async (body) => {
      const result = await postJson(fake.url, '/observer_usage', body)
      check(result.status === 200, `usage ${JSON.stringify(body.task ?? 'month')} answers 200`)
      return result.payload.answer
    }
    const todayAuto = await usage({ task: 'incremental', since: midnight(TODAY), until: asOf })
    check(todayAuto.calls === 1 && todayAuto.cost?.[0]?.total === 0.2, 'today auto is 0.20 CNY')
    const todayHistory = await usage({ task: 'history', since: midnight(TODAY), until: asOf })
    check(
      todayHistory.calls === 1 && todayHistory.cost?.[0]?.total === 2,
      'today history is 2.00 CNY',
    )
    const month = await usage({ since: midnight(monthStart(TODAY)), until: asOf })
    check(month.calls === 4 && month.cost?.[0]?.total === 3.1, 'month untasked is 3.10 CNY')
    for (const [day, total] of [
      [D1, 0.6],
      [D2, 0],
      [D3, 0.3],
    ]) {
      const bounds = dayRange(day)
      const answer = await usage({ task: 'incremental', since: bounds.since, until: bounds.until })
      check(
        answer.cost?.[0]?.total === total || (total === 0 && answer.calls === 0),
        `day ${day} is ${String(total)} CNY`,
      )
    }
    const emptyDay = await usage({ ...dayRange(addDays(TODAY, -6)), task: 'incremental' })
    check(
      emptyDay.calls === 0 && emptyDay.usage_complete === false,
      'an empty day is zero calls and incomplete usage',
    )

    await fake.setMode('two-projects', { projects: keys })
    const twoTodayAuto = await usage({ task: 'incremental', since: midnight(TODAY), until: asOf })
    check(
      twoTodayAuto.calls === 2 && twoTodayAuto.cost?.[0]?.total === 1.2,
      'two-project today auto is 1.20 CNY',
    )
    const twoTodayHistory = await usage({ task: 'history', since: midnight(TODAY), until: asOf })
    check(
      twoTodayHistory.calls === 1 && twoTodayHistory.cost?.[0]?.total === 2,
      'two-project backfill stays 2.00 CNY',
    )
    const twoMonth = await usage({ since: midnight(monthStart(TODAY)), until: asOf })
    check(
      twoMonth.calls === 5 && twoMonth.cost?.[0]?.total === 4.1,
      'two-project month is 4.10 CNY',
    )
    const betaToday = await usage({
      project: keys.beta,
      task: 'incremental',
      since: midnight(TODAY),
      until: asOf,
    })
    check(betaToday.calls === 1 && betaToday.cost?.[0]?.total === 1, 'beta today auto is 1.00 CNY')
    const betaMonth = await usage({
      project: keys.beta,
      since: midnight(monthStart(TODAY)),
      until: asOf,
    })
    check(betaMonth.cost?.[0]?.total === 1, 'beta month is 1.00 CNY')
    const betaHistory = await usage({
      project: keys.beta,
      task: 'history',
      since: midnight(TODAY),
      until: asOf,
    })
    check(betaHistory.calls === 0 && betaHistory.cost === null, 'beta has no backfill')

    await fake.setMode('partial-usage', { projects: keys })
    const partialDay3 = await usage({ ...dayRange(D3), task: 'incremental' })
    check(
      partialDay3.calls === 2 &&
        partialDay3.tokens.calls_without_usage === 1 &&
        partialDay3.usage_complete === false &&
        partialDay3.cost?.[0]?.total === 0.3,
      'partial-usage D3 is incomplete with a known partial cost',
    )
    const partialMonth = await usage({ since: midnight(monthStart(TODAY)), until: asOf })
    check(
      partialMonth.calls === 6 &&
        partialMonth.tokens.calls_without_usage === 2 &&
        partialMonth.cost?.[0]?.total === 3.1,
      'partial-usage month is incomplete with a known partial cost',
    )

    await fake.setMode('unpriced', { projects: keys })
    const unpriced = await usage({ task: 'incremental', since: midnight(TODAY), until: asOf })
    check(
      unpriced.calls === 1 &&
        unpriced.cost === null &&
        unpriced.unpriced_models?.includes('deepseek-chat'),
      'unpriced mode has calls, no cost, and names the unpriced model',
    )
    const unpricedDay2 = await usage({ ...dayRange(D2), task: 'incremental' })
    check(
      unpricedDay2.calls === 1 && unpricedDay2.cost === null,
      'unpriced mode keeps every day unpriced',
    )

    await fake.setMode('partial-failure', { projects: keys })
    const failedDay = await postJson(fake.url, '/observer_usage', {
      task: 'incremental',
      ...dayRange(PARTIAL_FAILURE_DAY),
    })
    check(failedDay.status === 500, `partial-failure answers 500 for ${PARTIAL_FAILURE_DAY}`)
    const partialFailureHistory = await usage({
      task: 'history',
      since: midnight(TODAY),
      until: asOf,
    })
    check(
      partialFailureHistory.failures === 1 &&
        partialFailureHistory.retries === 1 &&
        partialFailureHistory.cost?.[0]?.total === 2,
      'partial-failure history counts one failure and one retry without doubling the cost',
    )
    const partialFailureMonth = await usage({ since: midnight(monthStart(TODAY)), until: asOf })
    check(
      partialFailureMonth.calls === 5 &&
        partialFailureMonth.failures === 1 &&
        partialFailureMonth.retries === 1 &&
        partialFailureMonth.cost?.[0]?.total === 3.1,
      'partial-failure month keeps 3.10 with one failure and one retry',
    )
    const okStatus = await postJson(fake.url, '/observer_status', {})
    check(okStatus.status === 200, 'partial-failure keeps status readable')

    await fake.setMode('missing', { projects: keys })
    const missingStatus = await postJson(fake.url, '/observer_status', {})
    const missingUsage = await postJson(fake.url, '/observer_usage', {
      task: 'incremental',
      since: midnight(TODAY),
      until: asOf,
    })
    check(
      missingStatus.status === 404 && missingUsage.status === 404,
      'missing mode answers 404 on both observer endpoints',
    )

    await fake.setMode('slow-project-b', { projects: keys })
    const slowStart = performance.now()
    await usage({ project: keys.beta, task: 'incremental', since: midnight(TODAY), until: asOf })
    const slowElapsed = performance.now() - slowStart
    check(slowElapsed >= 800, `slow-project-b delays beta by ${String(Math.round(slowElapsed))}ms`)
    const fastStart = performance.now()
    await usage({ project: keys.alpha, task: 'incremental', since: midnight(TODAY), until: asOf })
    const fastElapsed = performance.now() - fastStart
    check(
      fastElapsed < 500,
      `slow-project-b leaves alpha fast (${String(Math.round(fastElapsed))}ms)`,
    )

    await fake.setMode('symbols', { projects: keys })
    const symbolAuto = await usage({ task: 'incremental', since: midnight(TODAY), until: asOf })
    const symbolHistory = await usage({ task: 'history', since: midnight(TODAY), until: asOf })
    const symbolMonth = await usage({ since: midnight(monthStart(TODAY)), until: asOf })
    check(
      symbolAuto.cost?.length === 1 &&
        symbolAuto.cost[0].currency === 'CNY' &&
        symbolAuto.cost[0].total === 1,
      'symbols today auto is 1.00 CNY',
    )
    check(
      symbolHistory.cost?.length === 1 &&
        symbolHistory.cost[0].currency === 'JPY' &&
        symbolHistory.cost[0].total === 2,
      'symbols today history is 2.00 JPY',
    )
    check(
      symbolMonth.cost?.length === 2 &&
        symbolMonth.cost.some((amount) => amount.currency === 'CNY' && amount.total === 1) &&
        symbolMonth.cost.some((amount) => amount.currency === 'JPY' && amount.total === 2),
      'symbols month keeps CNY and JPY separate',
    )

    await fake.setMode('fail-alpha', { projects: keys })
    const failStatus = await postJson(fake.url, '/observer_status', {})
    const failAlpha = await postJson(fake.url, '/observer_usage', {
      project: keys.alpha,
      task: 'incremental',
      since: midnight(TODAY),
      until: asOf,
    })
    const failAll = await usage({ task: 'incremental', since: midnight(TODAY), until: asOf })
    const failBeta = await usage({
      project: keys.beta,
      task: 'incremental',
      since: midnight(TODAY),
      until: asOf,
    })
    check(failStatus.status === 200, 'fail-alpha keeps status readable')
    check(failAlpha.status === 500, 'fail-alpha answers 500 only for alpha usage')
    check(
      failAll.calls === 2 && failAll.cost?.[0]?.total === 1.2,
      'fail-alpha keeps the all-project total at 1.20 CNY',
    )
    check(
      failBeta.calls === 1 && failBeta.cost?.[0]?.total === 1,
      'fail-alpha keeps beta at 1.00 CNY',
    )

    await fake.setMode('ledger', { projects: keys, startedAt: LEDGER_STARTED_AT })
    const ledgerStatus = await postJson(fake.url, '/observer_status', {})
    check(
      ledgerStatus.payload?.answer?.observer?.started_at === LEDGER_STARTED_AT,
      'ledger status carries the 2026-12-28 start',
    )
    const ledgerTodayAuto = await usage({
      project: keys.alpha,
      task: 'incremental',
      since: LEDGER_EXPECTED.todayAutoSince,
      until: CROSS_MONTH_NOW_UTC,
    })
    check(
      ledgerTodayAuto.calls === 1 &&
        ledgerTodayAuto.cost?.[0]?.total === 0.4 &&
        ledgerTodayAuto.cost?.[0]?.input === 0.4 &&
        ledgerTodayAuto.tokens.input === 40000,
      'ledger today auto is the 00:00 call of 0.40 CNY',
    )
    const ledgerTodayHistory = await usage({
      project: keys.alpha,
      task: 'history',
      since: LEDGER_EXPECTED.todayAutoSince,
      until: CROSS_MONTH_NOW_UTC,
    })
    check(
      ledgerTodayHistory.calls === 1 &&
        ledgerTodayHistory.cost?.[0]?.total === 2 &&
        ledgerTodayHistory.tokens.input === 50000,
      'ledger today history is the 05:00 call of 2.00 CNY',
    )
    const ledgerMonth = await usage({
      project: keys.alpha,
      since: LEDGER_EXPECTED.monthSince,
      until: CROSS_MONTH_NOW_UTC,
    })
    check(
      ledgerMonth.calls === 4 &&
        ledgerMonth.cost?.[0]?.total === 2.9 &&
        ledgerMonth.cost?.[0]?.input === 2.9 &&
        ledgerMonth.tokens.input === 140000,
      'ledger January month is 2.90 CNY and excludes 2026-12-31',
    )
    const ledgerDec31 = await usage({
      project: keys.alpha,
      task: 'incremental',
      ...LEDGER_EXPECTED.day31,
    })
    check(
      ledgerDec31.calls === 1 &&
        ledgerDec31.cost?.[0]?.total === 0.1 &&
        ledgerDec31.tokens.input === 10000,
      'ledger 2026-12-31 contains only its 23:59:59.999 call',
    )
    const ledgerJan1 = await usage({
      project: keys.alpha,
      task: 'incremental',
      ...LEDGER_EXPECTED.dayJan1,
    })
    check(
      ledgerJan1.calls === 2 &&
        ledgerJan1.cost?.[0]?.total === 0.5 &&
        ledgerJan1.tokens.input === 50000,
      'ledger 2027-01-01 contains the 00:00 call and the noon call',
    )
    const ledgerDec29 = await usage({
      project: keys.alpha,
      task: 'incremental',
      since: '2026-12-29T00:00:00.000000+08:00',
      until: '2026-12-29T23:59:59.999999+08:00',
    })
    check(
      ledgerDec29.calls === 0 && ledgerDec29.usage_complete === false,
      'ledger empty day is zero calls and incomplete usage',
    )
    const ledgerIncremental = await usage({
      project: keys.alpha,
      task: 'incremental',
      since: LEDGER_EXPECTED.monthSince,
      until: CROSS_MONTH_NOW_UTC,
    })
    check(
      ledgerIncremental.calls === 3 && ledgerIncremental.cost?.[0]?.total === 0.9,
      'ledger incremental filter excludes the 2.00 history call',
    )
    const ledgerAll = await usage({
      since: LEDGER_EXPECTED.monthSince,
      until: CROSS_MONTH_NOW_UTC,
    })
    check(
      ledgerAll.calls === 4 && ledgerAll.cost?.[0]?.total === 2.9,
      'ledger all-project month matches the alpha ledger',
    )
    const ledgerBeta = await usage({
      project: keys.beta,
      since: LEDGER_EXPECTED.monthSince,
      until: CROSS_MONTH_NOW_UTC,
    })
    check(ledgerBeta.calls === 0, 'ledger beta has no records')
    check(
      averageWindow(LEDGER_STARTED_AT, CROSS_MONTH_TODAY).join(',') === LEDGER_DAYS.join(','),
      'cross-month average window is 2026-12-29..2027-01-01',
    )

    await fake.setMode('normal', { projects: keys })
    await fake.close()
    let unreachable = false
    try {
      await fetch(`${fake.url}/observer_status`, { method: 'POST', body: '{}' })
    } catch {
      unreachable = true
    }
    check(unreachable, 'closed fake service refuses connections')
    await fake.reopen()
    await fake.setMode('normal', { projects: keys })
    const afterReopen = await postJson(fake.url, '/observer_status', {})
    check(afterReopen.status === 200, 'fake service reopens on the same port')

    const synthetic = [
      { path: '/observer_status', method: 'POST', body: {}, at: 1 },
      {
        path: '/observer_usage',
        method: 'POST',
        body: { task: 'incremental', since: midnight(TODAY), until: asOf },
        at: 2,
      },
      {
        path: '/observer_usage',
        method: 'POST',
        body: { task: 'history', since: midnight(TODAY), until: asOf },
        at: 3,
      },
      {
        path: '/observer_usage',
        method: 'POST',
        body: { since: midnight(monthStart(TODAY)), until: asOf },
        at: 4,
      },
      ...[D1, D2, D3].map((day, index) => ({
        path: '/observer_usage',
        method: 'POST',
        body: { task: 'incremental', ...dayRange(day) },
        at: 5 + index,
      })),
    ]
    const valid = validateCostRanges(synthetic, {
      today: TODAY,
      days: [D1, D2, D3],
      clockUtc: FIXED_NOW_UTC,
      label: 'self-test valid',
    })
    check(valid.days.length === 3, 'range validator accepts a well-formed request set')
    const overlapping = structuredClone(synthetic)
    const day3Entry = overlapping.find((entry) => entry.body?.since === midnight(D3))
    day3Entry.body.since = instant(D2, '23:59:59.999999')
    let rejected = false
    try {
      validateCostRanges(overlapping, {
        today: TODAY,
        days: [D1, D2, D3],
        clockUtc: FIXED_NOW_UTC,
        label: 'self-test overlap',
      })
    } catch (error) {
      rejected = error instanceof AcceptanceError
    }
    check(rejected, 'range validator rejects overlapping day ranges')
    const crossSynthetic = [
      { path: '/observer_status', method: 'POST', body: {}, at: 1 },
      {
        path: '/observer_usage',
        method: 'POST',
        body: {
          task: 'incremental',
          since: LEDGER_EXPECTED.todayAutoSince,
          until: CROSS_MONTH_NOW_UTC,
        },
        at: 2,
      },
      {
        path: '/observer_usage',
        method: 'POST',
        body: {
          task: 'history',
          since: LEDGER_EXPECTED.todayAutoSince,
          until: CROSS_MONTH_NOW_UTC,
        },
        at: 3,
      },
      {
        path: '/observer_usage',
        method: 'POST',
        body: { since: LEDGER_EXPECTED.monthSince, until: CROSS_MONTH_NOW_UTC },
        at: 4,
      },
      ...LEDGER_DAYS.map((day, index) => ({
        path: '/observer_usage',
        method: 'POST',
        body: { task: 'incremental', ...dayRange(day) },
        at: 5 + index,
      })),
    ]
    const crossValid = validateCostRanges(crossSynthetic, {
      today: CROSS_MONTH_TODAY,
      days: LEDGER_DAYS,
      clockUtc: CROSS_MONTH_NOW_UTC,
      label: 'self-test cross-month',
    })
    check(crossValid.days.length === 4, 'range validator accepts the cross-month request set')
    const app = fake.appRequests()
    check(
      app.every((entry) => entry.path === '/observer_status' || entry.path === '/observer_usage'),
      'fake log holds only observer endpoints',
    )
    console.log(`  fake-self-test passed with ${String(fake.requests().length)} recorded requests`)
  } finally {
    await fake.close().catch(() => {})
  }
}

function assertContractDom(run, dom) {
  const copy = run.copy
  includesText(dom.title, copy.title, 'page title')
  includesText(dom.updated, '2026-12-17 10:30:00', 'update time reflects the fixed clock')
  includesText(dom.today, '¥2.20', 'today total')
  includesText(dom.todayHistory, copy.historyPart, 'today backfill label')
  includesText(dom.todayHistory, '¥2.00', 'today backfill amount')
  includesText(dom.average.text, '¥0.30', 'average amount')
  check(dom.average.days === '3', 'average data-days is 3')
  check(dom.average.unknownDays === '0', 'average data-unknown-days is 0')
  expectPageText(dom, copy.averageDaysText(3), 'average window label')
  includesText(dom.month, '¥3.10', 'month total')
  check(dom.trend.length === 4, 'trend has four rows')
  check(
    dom.trend.map((row) => row.day).join(',') === [D1, D2, D3, TODAY].join(','),
    'trend days are D1..D3 plus today',
  )
  check(flag(dom.trend[3], 'today') === true, 'today row is flagged data-today')
  check(
    dom.trend.slice(0, 3).every((row) => flag(row, 'today') === false),
    'complete days are not flagged data-today',
  )
  check(flag(dom.trend[0], 'known') === true, 'D1 is a known day')
  includesText(dom.trend[0].text, '¥0.60', 'D1 amount')
  check(flag(dom.trend[1], 'known') === true, 'D2 is a known day')
  includesText(dom.trend[1].text, '¥0.00', 'D2 known zero')
  excludesText(dom.trend[1].text, copy.unknownDay, 'D2 known zero day')
  check(flag(dom.trend[2], 'known') === true, 'D3 is a known day')
  includesText(dom.trend[2].text, '¥0.30', 'D3 amount')
  check(flag(dom.trend[3], 'known') === true, 'today auto is known')
  includesText(dom.trend[3].text, '¥0.20', 'today auto amount')
  includesText(dom.trend[3].text, copy.trendToday, 'today label')
  check(
    dom.average.days === '3' && dom.trend.length === 4,
    'today is excluded from the average window',
  )
  check(dom.status.state === 'enabled', 'status data-state is enabled')
  includesText(dom.status.text, copy.statusEnabled, 'status enabled copy')
  assertStatusFacts(run, dom)
  assertStatusStarted(run, dom, addDays(TODAY, -4))
  excludesText(dom.text, copy.running, 'page')
  excludesText(dom.text, '424242', 'page ignores the status usage decoy')
  excludesText(dom.text, 'decoy-history-task', 'page ignores the status history decoy')
}

function assertStatusState(run, dom, state, text) {
  check(dom.status.state === state, `status data-state is ${state}`)
  includesText(dom.status.text, text, `status ${state} copy`)
  check(
    dom.notices.some((notice) => notice.kind === 'status' && notice.text.includes(text)),
    `status ${state} is surfaced as a status notice`,
  )
  check(
    dom.notices.every((notice) => notice.kind === 'status'),
    `status ${state} has no usage or refresh failure notice`,
  )
  excludesText(dom.text, run.copy.running, 'page')
  if (state === 'disabled') {
    excludesText(dom.status.text, run.copy.statusEnabled, 'disabled status')
  }
  if (state === 'unconfigured') {
    excludesText(dom.status.text, run.copy.statusEnabled, 'unconfigured status')
    excludesText(dom.status.text, run.copy.statusDisabled, 'unconfigured status')
  }
}

async function assertFailureState(run, dom, options) {
  const copy = run.copy
  if (options.statusNotice !== null) {
    check(
      dom.notices.some(
        (notice) => notice.kind === 'status' && notice.text.includes(options.statusNotice),
      ),
      `status failure notice names "${options.statusNotice}"`,
    )
    check(
      dom.status.state === 'error' || dom.status.state === 'enabled',
      `status strip keeps a defined state on failure (${String(dom.status.state)})`,
    )
  } else {
    check(dom.status.state === 'enabled', 'partial failure keeps the healthy status strip')
    check(
      !dom.notices.some((notice) => notice.kind === 'status'),
      'partial failure has no status notice',
    )
  }
  check(
    dom.notices.some(
      (notice) => notice.kind === 'usage' && notice.text.includes(options.usageNotice),
    ),
    `usage failure notice names "${options.usageNotice}"`,
  )
  check(
    dom.notices.some(
      (notice) =>
        notice.kind === 'refresh' &&
        notice.text.includes(copy.refreshFailed) &&
        notice.text.includes('2026-12-17 10:30:00'),
    ),
    'failed refresh shows the refresh-failed notice with the last success time',
  )
  check(
    dom.updated === options.expectedUpdated,
    'failed refresh does not update the last-success time',
  )
  check(dom.today === options.expectedToday, 'failed refresh keeps the previous snapshot amount')
  check(dom.today !== null && !dom.today.includes('¥0.00'), 'failure is not shown as a zero amount')
  excludesText(dom.text, copy.running, 'failure page')
  const details = await ensureDetails(run, true)
  checkNumber(details.details.panelText, 323456, 'failure keeps known tokens readable')
}

async function scenarioCostRanges(run, startIndex) {
  step('1. Cost ranges requested on open')
  const dom = await waitForSnapshot(
    run,
    (value) => value.today?.includes('¥2.20') && value.trend.length === 4,
    'contract example on open',
  )
  await assertBrowserClock(run, FIXED_NOW_UTC)
  includesText(dom.updated, '2026-12-17 10:30:00', 'open page update time')
  const pageRequests = run.fake.appRequests().slice(startIndex)
  const ranges = validateCostRanges(pageRequests, {
    today: TODAY,
    days: currentDays(run),
    clockUtc: FIXED_NOW_UTC,
    label: 'open',
  })
  check(ranges.todayAuto.body.task === 'incremental', 'today automatic range is task=incremental')
  check(ranges.todayHistory.body.task === 'history', 'today backfill range is task=history')
  check(ranges.month.body.task === undefined, 'month range is untasked')
  check(ranges.days.length === 3, 'three complete average days are requested')
  check(
    ranges.days.map((entry) => localDateOf(new Date(entry.body.since))).join(',') ===
      [D1, D2, D3].join(','),
    'average days are D1..D3 in order',
  )
  check(
    !ranges.days.some((entry) => entry.body.since === midnight(TODAY)),
    'today is not requested as a complete day',
  )
  check(
    ranges.todayAuto.body.until === ranges.todayHistory.body.until &&
      ranges.todayHistory.body.until === ranges.month.body.until,
    'today and month ranges share one cutoff instant',
  )
  check(ranges.usage.length === 6, 'exactly six usage requests are made on open')
  check(ranges.status.length === 1, 'exactly one status request is made on open')
  logRequestSummary('open', pageRequests)
  run.evidence.ranges = describeRanges(ranges)
  return dom
}

async function scenarioLedgerCrossMonth(run) {
  step('1b. Fixed-clock cross-month ledger: midnight calls counted once')
  const copy = run.copy
  await setMode(run, 'ledger', { startedAt: LEDGER_STARTED_AT })
  await applyClock(run, CROSS_MONTH_CLOCK)
  const reloadStart = run.fake.appRequests().length
  await reloadAndOpen(run)
  await waitForFetch(run, { start: reloadStart, statusOk: true, label: 'cross-month reload' })
  let dom = await waitForSnapshot(
    run,
    (value) =>
      value.today?.includes(LEDGER_EXPECTED.today) &&
      value.trend.length === LEDGER_EXPECTED.trend.length &&
      value.average.days === String(LEDGER_EXPECTED.averageDays),
    'cross-month all-project page',
  )
  await assertBrowserClock(run, CROSS_MONTH_NOW_UTC)
  includesText(dom.updated, '2027-01-02 10:30:00', 'cross-month update time')

  const alphaStart = run.fake.appRequests().length
  dom = await selectProjectAndWait(run, 'alpha', {
    predicate: (value) =>
      value.today?.includes(LEDGER_EXPECTED.today) &&
      value.project.text?.includes('proj-alpha') &&
      value.trend.length === LEDGER_EXPECTED.trend.length,
    label: 'cross-month alpha',
  })
  assertProjectName(run, dom, 'proj-alpha', 'cross-month alpha')
  const alphaRequests = run.fake.appRequests().slice(alphaStart)
  const ranges = validateCostRanges(alphaRequests, {
    today: CROSS_MONTH_TODAY,
    days: LEDGER_DAYS,
    clockUtc: CROSS_MONTH_NOW_UTC,
    label: 'cross-month ledger',
  })
  check(ranges.status.length === 1, 'cross-month alpha makes one status request')
  check(ranges.usage.length === 7, 'cross-month alpha makes seven usage requests')
  check(ranges.days.length === LEDGER_DAYS.length, 'cross-month requests cover four complete days')
  const day31 = ranges.days.find(
    (entry) => localDateOf(new Date(entry.body.since)) === '2026-12-31',
  )
  check(day31 !== undefined, 'cross-month requests include 2026-12-31')
  check(day31.body.since === LEDGER_EXPECTED.day31.since, '2026-12-31 since is the local midnight')
  check(
    day31.body.until === LEDGER_EXPECTED.day31.until,
    '2026-12-31 until is the last microsecond',
  )
  const dayJan1 = ranges.days.find(
    (entry) => localDateOf(new Date(entry.body.since)) === '2027-01-01',
  )
  check(dayJan1 !== undefined, 'cross-month requests include 2027-01-01')
  check(
    dayJan1.body.since === LEDGER_EXPECTED.dayJan1.since,
    '2027-01-01 since is the local midnight',
  )
  check(
    dayJan1.body.until === LEDGER_EXPECTED.dayJan1.until,
    '2027-01-01 until is the last microsecond',
  )
  check(
    ranges.month.body.since === LEDGER_EXPECTED.monthSince,
    'January month range starts on 2027-01-01',
  )
  check(
    ranges.todayAuto.body.since === LEDGER_EXPECTED.todayAutoSince,
    'today auto starts on 2027-01-02',
  )
  check(
    ranges.todayHistory.body.since === LEDGER_EXPECTED.todayAutoSince,
    'today history starts on 2027-01-02',
  )
  check(ranges.todayAuto.body.until === CROSS_MONTH_NOW_UTC, 'today auto ends at the fixed clock')
  logRequestSummary('cross-month alpha', alphaRequests)

  includesText(dom.today, LEDGER_EXPECTED.today, 'cross-month today total')
  includesText(dom.todayHistory, LEDGER_EXPECTED.todayHistory, 'cross-month backfill amount')
  includesText(dom.month, LEDGER_EXPECTED.month, 'cross-month month total')
  excludesText(dom.month, '¥3.00', 'cross-month month excludes 2026-12-31')
  includesText(dom.average.text, LEDGER_EXPECTED.average, 'cross-month average')
  check(
    dom.average.days === String(LEDGER_EXPECTED.averageDays),
    'cross-month average uses four complete days',
  )
  check(dom.average.unknownDays === '0', 'cross-month average has no unknown days')
  expectPageText(
    dom,
    copy.averageDaysText(LEDGER_EXPECTED.averageDays),
    'cross-month average window label',
  )
  check(dom.trend.length === LEDGER_EXPECTED.trend.length, 'cross-month trend has five rows')
  check(
    dom.trend.map((row) => row.day).join(',') ===
      LEDGER_EXPECTED.trend.map((row) => row.day).join(','),
    'cross-month trend lists 12-29..01-01 plus today',
  )
  for (const [index, expected] of LEDGER_EXPECTED.trend.entries()) {
    const row = dom.trend[index]
    includesText(row.text, expected.amount, `cross-month trend ${expected.day}`)
    check(flag(row, 'known') === true, `cross-month trend ${expected.day} is known`)
    check(
      flag(row, 'today') === (expected.day === CROSS_MONTH_TODAY),
      `cross-month trend ${expected.day} today flag`,
    )
  }
  excludesText(dom.trend[2].text, '¥0.30', '2026-12-31 does not absorb the 01-01 midnight call')
  includesText(dom.trend[3].text, '¥0.50', '2027-01-01 includes its midnight and noon calls')
  excludesText(dom.trend[3].text, '¥0.30', '2027-01-01 does not lose the midnight call')
  includesText(dom.trend[4].text, '¥0.40', 'today trend row is automatic cost only')
  excludesText(dom.trend[4].text, '¥2.40', 'today trend row excludes backfill')
  excludesText(dom.text, '¥3.00', 'cross-month page never counts 2026-12-31 in January')
  assertStatusStarted(run, dom, '2026-12-28')

  dom = await ensureDetails(run, true)
  checkNumber(dom.details.panelText, 90000, 'cross-month today input tokens')
  checkNumber(dom.details.panelText, 140000, 'cross-month month input tokens')
  run.evidence.ledger = {
    clock: run.clock,
    clockUtc: run.clockUtc,
    startedAt: run.startedAt,
    records: LEDGER_RECORDS,
    expected: LEDGER_EXPECTED,
    ranges: describeRanges(ranges),
    today: dom.today,
    todayHistory: dom.todayHistory,
    month: dom.month,
    average: dom.average,
    trend: dom.trend.map((row) => ({ day: row.day, known: flag(row, 'known'), text: row.text })),
    detailsTokens: { todayInput: 90000, monthInput: 140000 },
  }

  await setMode(run, 'normal', { startedAt: null })
  await applyClock(run, DEFAULT_CLOCK)
  const restoreStart = run.fake.appRequests().length
  await reloadAndOpen(run)
  await waitForFetch(run, { start: restoreStart, statusOk: true, label: 'restore default clock' })
  await waitForSnapshot(
    run,
    (value) => value.today?.includes('¥2.20') && value.trend.length === 4,
    'restored default clock page',
  )
  await assertBrowserClock(run, FIXED_NOW_UTC)
}

async function scenarioContractExample(run) {
  step('2. Contract example: today 2.20, average 0.30 over 3 days, month 3.10')
  let dom = await refreshWith(run, {
    mode: 'contract',
    predicate: (value) => value.today?.includes('¥2.20') && value.trend.length === 4,
    label: 'contract example',
  })
  assertContractDom(run, dom)
  dom = await ensureDetails(run, true)
  checkNumber(dom.details.panelText, 323456, 'details today total input tokens')
  checkNumber(dom.details.panelText, 473456, 'details month input tokens')
  run.evidence.contract = {
    today: dom.today,
    todayHistory: dom.todayHistory,
    average: dom.average,
    month: dom.month,
    trend: dom.trend.map((row) => ({ day: row.day, text: row.text })),
  }

  const copy = run.copy
  dom = await refreshWith(run, {
    mode: 'partial-usage',
    predicate: (value) =>
      value.trend.length === 4 &&
      flag(value.trend[2], 'known') === false &&
      value.average.days === '2',
    label: 'partial-usage unknown day',
  })
  dom = await ensureDetails(run, true)
  check(flag(dom.trend[1], 'known') === true, 'D2 stays known in partial-usage mode')
  includesText(dom.trend[1].text, '¥0.00', 'D2 known zero')
  excludesText(dom.trend[1].text, copy.unknownDay, 'D2 known zero day')
  check(flag(dom.trend[2], 'known') === false, 'D3 is unknown in partial-usage mode')
  includesText(dom.trend[2].text, copy.unknownDay, 'D3 unknown day')
  excludesText(dom.trend[2].text, '¥0.30', 'D3 unknown day hides its partial amount')
  check(flag(dom.trend[3], 'known') === false, 'today auto is unknown in partial-usage mode')
  check(
    dom.average.days === '2' && dom.average.unknownDays === '1',
    'average counts two known days and one unknown day',
  )
  includesText(dom.average.text, '¥0.30', 'average over known days only')
  expectPageText(dom, copy.averageMissing(1), 'average missing note')
  includesText(dom.today, '¥2.20', 'today total keeps the known part')
  expectPageText(dom, copy.incomplete, 'incomplete marker')
  includesText(dom.details.panelText, copy.incompleteNote, 'incomplete note')
  checkNumber(dom.details.panelText, 323456, 'partial-usage keeps known tokens')
  run.evidence.unknownDay = {
    trend: dom.trend.map((row) => ({ day: row.day, known: flag(row, 'known'), text: row.text })),
    average: dom.average,
  }
  await refreshWith(run, {
    mode: 'normal',
    predicate: (value) =>
      value.today?.includes('¥2.20') && value.trend.length === 4 && value.average.days === '3',
    label: 'restore normal after contract',
  })
}

async function scenarioFirstEnable(run) {
  step('3. First enable and the seven-day average cap')
  const todayStarted = startedAtOf(TODAY)
  let start = run.fake.appRequests().length
  await setMode(run, 'normal', { startedAt: todayStarted })
  await reloadAndOpen(run)
  await waitForFetch(run, { start, statusOk: true, label: 'first-enable reload' })
  let dom = await waitForSnapshot(
    run,
    (value) => value.today?.includes('¥2.20') && value.trend.length === 1,
    'first-enable page',
  )
  const firstRanges = validateCostRanges(run.fake.appRequests().slice(start), {
    today: TODAY,
    days: [],
    label: 'first enable',
  })
  check(
    firstRanges.usage.length === 3,
    'first enable makes three usage requests (no complete-day ranges)',
  )
  expectPageText(dom, run.copy.noCompleteDay, 'no complete day')
  check(
    dom.average.present === false ||
      dom.average.days === null ||
      dom.average.days === '' ||
      dom.average.days === '0',
    'average hook is absent or empty',
  )
  check(dom.trend.length === 1 && flag(dom.trend[0], 'today') === true, 'trend shows only today')
  includesText(dom.trend[0].text, '¥0.20', 'first-enable today auto')
  includesText(dom.today, '¥2.20', 'first-enable today total')
  includesText(dom.month, '¥3.10', 'first-enable month total')
  assertStatusStarted(run, dom, TODAY)

  const twentyAgo = startedAtOf(addDays(TODAY, -20))
  start = run.fake.appRequests().length
  await setMode(run, 'normal', { startedAt: twentyAgo })
  await reloadAndOpen(run)
  await waitForFetch(run, { start, statusOk: true, label: 'twenty-day reload' })
  dom = await waitForSnapshot(
    run,
    (value) => value.today?.includes('¥2.20') && value.trend.length === 8,
    'twenty-day page',
  )
  const sevenRanges = validateCostRanges(run.fake.appRequests().slice(start), {
    today: TODAY,
    days: currentDays(run),
    label: 'seven-day window',
  })
  check(sevenRanges.days.length === 7, 'seven complete-day ranges are requested')
  const expectedWindow = Array.from({ length: 7 }, (_, index) => addDays(TODAY, -(7 - index)))
  check(
    dom.trend.map((row) => row.day).join(',') === [...expectedWindow, TODAY].join(','),
    'trend lists the seven newest complete days plus today',
  )
  check(
    dom.average.days === '7' && dom.average.unknownDays === '0',
    'average uses seven complete days',
  )
  includesText(dom.average.text, '¥0.13', 'seven-day average')
  expectPageText(dom, run.copy.averageDaysText(7), 'seven-day count')
  const d2Index = expectedWindow.indexOf(D2)
  const d3Index = expectedWindow.indexOf(D3)
  const d1Index = expectedWindow.indexOf(D1)
  check(d2Index >= 0 && d3Index >= 0 && d1Index >= 0, 'average window contains D1..D3')
  check(flag(dom.trend[d2Index], 'known') === true, 'D2 is known in the seven-day window')
  includesText(dom.trend[d2Index].text, '¥0.00', 'empty complete day is a known zero')
  includesText(dom.trend[d1Index].text, '¥0.60', 'D1 stays 0.60 in the seven-day window')
  includesText(dom.trend[d3Index].text, '¥0.30', 'D3 stays 0.30 in the seven-day window')
  assertStatusStarted(run, dom, addDays(TODAY, -20))

  dom = await refreshWith(run, {
    mode: 'partial-usage',
    predicate: (value) =>
      value.trend.length === 8 &&
      value.average.days === '6' &&
      flag(value.trend[6], 'known') === false,
    label: 'seven-day partial-usage',
  })
  check(
    flag(dom.trend[d2Index], 'known') === true,
    'known zero day stays known in partial-usage mode',
  )
  includesText(dom.trend[d2Index].text, '¥0.00', 'known zero day amount')
  excludesText(dom.trend[d2Index].text, run.copy.unknownDay, 'known zero day label')
  check(flag(dom.trend[d3Index], 'known') === false, 'D3 is unknown in the seven-day window')
  includesText(dom.trend[d3Index].text, run.copy.unknownDay, 'unknown day label')
  excludesText(dom.trend[d3Index].text, '¥0.30', 'unknown day hides its partial amount')
  check(
    dom.average.days === '6' && dom.average.unknownDays === '1',
    'average excludes the unknown day',
  )
  includesText(dom.average.text, '¥0.10', 'average over six known days')
  expectPageText(dom, run.copy.averageMissing(1), 'unknown-day note')
  run.evidence.firstEnable = {
    firstRequests: firstRanges.usage.map((entry) => entry.body),
    windowRequests: sevenRanges.days.map((entry) => entry.body),
    windowDays: expectedWindow,
  }
  await setMode(run, 'normal', { startedAt: null })
  await refreshWith(run, {
    mode: 'normal',
    predicate: (value) => value.trend.length === 4 && value.average.days === '3',
    label: 'restore default window',
  })
}

async function scenarioProjectFilter(run) {
  step('4. Project filter, sums, and late responses')
  let dom = await refreshWith(run, {
    mode: 'two-projects',
    predicate: (value) => value.today?.includes('¥3.20') && value.trend.length === 4,
    label: 'two-projects default',
  })
  const statusDefault = dom.status.text
  assertProjectName(run, dom, run.copy.allProjects, 'two-projects default')
  includesText(dom.today, '¥3.20', 'default today sum')
  includesText(dom.todayHistory, '¥2.00', 'default backfill')
  includesText(dom.month, '¥4.10', 'default month sum')
  includesText(dom.average.text, '¥0.30', 'default average')
  check(dom.average.days === '3', 'default average days 3')
  check(dom.trend.length === 4, 'default trend rows 4')
  includesText(dom.trend[0].text, '¥0.60', 'default D1')
  includesText(dom.trend[1].text, '¥0.00', 'default D2')
  includesText(dom.trend[2].text, '¥0.30', 'default D3')
  includesText(dom.trend[3].text, '¥1.20', 'default today auto')
  dom = await ensureDetails(run, true)
  checkNumber(dom.details.panelText, 1311110, 'default today total input tokens')
  checkNumber(dom.details.panelText, 1461110, 'default month input tokens')

  dom = await selectProjectAndWait(run, 'alpha', {
    predicate: (value) =>
      value.today?.includes('¥2.20') && value.project.text?.includes('proj-alpha'),
    label: 'select alpha',
  })
  dom = await ensureDetails(run, true)
  assertProjectName(run, dom, 'proj-alpha', 'alpha project filter')
  check(dom.status.text === statusDefault, 'status text is unchanged on alpha')
  assertContractDom(run, dom)
  checkNumber(dom.details.panelText, 323456, 'alpha today input tokens')
  checkNumber(dom.details.panelText, 473456, 'alpha month input tokens')
  checkNoNumber(dom.details.panelText, 987654, 'alpha details omit beta tokens')

  dom = await selectProjectAndWait(run, 'beta', {
    predicate: (value) =>
      value.today?.includes('¥1.00') && value.project.text?.includes('proj-beta'),
    label: 'select beta',
  })
  dom = await ensureDetails(run, true)
  assertProjectName(run, dom, 'proj-beta', 'beta project filter')
  check(dom.status.text === statusDefault, 'status text is unchanged on beta')
  includesText(dom.today, '¥1.00', 'beta today')
  check(
    dom.todayHistory === null ||
      dom.todayHistory === '' ||
      !dom.todayHistory.includes(run.copy.historyPart),
    'beta has no backfill line',
  )
  excludesText(dom.text, run.copy.historyPart, 'beta page')
  includesText(dom.month, '¥1.00', 'beta month')
  includesText(dom.average.text, '¥0.00', 'beta average')
  check(dom.average.days === '3', 'beta average days 3')
  includesText(dom.trend[0].text, '¥0.00', 'beta D1')
  includesText(dom.trend[1].text, '¥0.00', 'beta D2')
  includesText(dom.trend[2].text, '¥0.00', 'beta D3')
  includesText(dom.trend[3].text, '¥1.00', 'beta today auto')
  checkNumber(dom.details.panelText, 987654, 'beta today input tokens')
  checkNumber(dom.details.panelText, 87654, 'beta output tokens')
  checkNoNumber(dom.details.panelText, 323456, 'beta details omit alpha tokens')
  run.evidence.twoProjects = {
    default: { today: '¥3.20', history: '¥2.00', month: '¥4.10', average: '¥0.30' },
    alpha: { today: '¥2.20', month: '¥3.10', average: '¥0.30' },
    beta: { today: '¥1.00', month: '¥1.00', average: '¥0.00' },
  }

  await setMode(run, 'slow-project-b')
  await selectProjectAndWait(run, 'alpha', {
    predicate: (value) =>
      value.today?.includes('¥2.20') && value.project.text?.includes('proj-alpha'),
    label: 'select alpha before slow beta',
  })
  const betaStart = run.fake.appRequests().length
  await chooseProject(run, 'beta')
  await waitFor(
    () =>
      run.fake
        .appRequests()
        .slice(betaStart)
        .filter(
          (entry) => entry.path === '/observer_usage' && entry.body?.project === run.keys.beta,
        ).length >= 6,
    5000,
    'slow beta usage requests',
  )
  await pause(120)
  const alphaStart = run.fake.appRequests().length
  await chooseProject(run, 'alpha')
  await waitFor(
    () => run.fake.appRequests().length >= alphaStart + 7,
    8000,
    'alpha refetch while beta is pending',
  )
  await pause(1400)
  dom = await waitForSnapshot(
    run,
    (value) => value.project.text?.includes('proj-alpha') && value.today?.includes('¥2.20'),
    'alpha after slow beta',
  )
  dom = await ensureDetails(run, true)
  assertProjectName(run, dom, 'proj-alpha', 'alpha after late beta')
  check(dom.status.text === statusDefault, 'status text is unchanged after late beta')
  includesText(dom.today, '¥2.20', 'late beta never paints over alpha today')
  excludesText(dom.text, '¥1.00', 'late beta never paints its amount')
  checkNoNumber(dom.text, 987654, 'late beta tokens never paint')
  checkNoNumber(dom.text, 87654, 'late beta output tokens never paint')
  checkNumber(dom.details.panelText, 323456, 'alpha tokens remain after late beta')
  run.evidence.lateResponse = {
    finalToday: dom.today,
    finalMonth: dom.month,
    betaRequests: run.fake
      .appRequests()
      .slice(betaStart, alphaStart)
      .filter((entry) => entry.path === '/observer_usage').length,
    alphaRequests: run.fake.appRequests().slice(alphaStart).length,
  }
  await setMode(run, 'two-projects')
  dom = await refreshWith(run, {
    predicate: (value) =>
      value.today?.includes('¥2.20') &&
      value.project.text?.includes('proj-alpha') &&
      value.notices.length === 0,
    label: 'two-projects alpha baseline',
  })
  assertProjectName(run, dom, 'proj-alpha', 'two-projects alpha baseline')
  await setMode(run, 'fail-alpha')
  const failUpdated = dom.updated
  const failToday = dom.today
  const failMonth = dom.month
  dom = await refreshWith(run, {
    predicate: (value) =>
      value.notices.some(
        (notice) => notice.kind === 'usage' && notice.text.includes(run.copy.failUnreachable),
      ) &&
      value.notices.some(
        (notice) => notice.kind === 'refresh' && notice.text.includes(run.copy.refreshFailed),
      ),
    label: 'fail-alpha refresh',
  })
  await assertFailureState(run, dom, {
    expectedUpdated: failUpdated,
    expectedToday: failToday,
    statusNotice: null,
    usageNotice: run.copy.failUnreachable,
  })
  dom = await ensureDetails(run, true)
  assertProjectName(run, dom, 'proj-alpha', 'failed alpha refresh')
  check(dom.status.text === statusDefault, 'status text is unchanged after failed alpha refresh')
  includesText(dom.today, '¥2.20', 'failed alpha refresh keeps alpha today')
  includesText(dom.month, '¥3.10', 'failed alpha refresh keeps alpha month')
  excludesText(dom.text, '¥3.20', 'failed alpha refresh does not paint the all-project today')
  excludesText(dom.text, '¥4.10', 'failed alpha refresh does not paint the all-project month')
  check(
    dom.notices.some((notice) => notice.kind === 'usage'),
    'failed alpha refresh surfaces a usage notice',
  )
  check(
    dom.notices.some((notice) => notice.kind === 'refresh'),
    'failed alpha refresh surfaces a refresh notice',
  )
  run.evidence.failedProjectRefresh = {
    project: dom.project,
    today: dom.today,
    month: dom.month,
    updated: dom.updated,
    notices: dom.notices,
    expectedToday: failToday,
    expectedMonth: failMonth,
  }

  dom = await selectProjectAndWait(run, 'all', {
    predicate: (value) =>
      value.today?.includes('¥3.20') &&
      value.project.text?.includes(run.copy.allProjects) &&
      value.notices.length === 0,
    label: 'restore all projects after failed alpha',
  })
  assertProjectName(run, dom, run.copy.allProjects, 'restore all projects after failed alpha')
  includesText(dom.today, '¥3.20', 'all projects recover after failed alpha')
  includesText(dom.month, '¥4.10', 'all projects month recovers after failed alpha')
  await setMode(run, 'normal')
  await refreshWith(run, {
    predicate: (value) =>
      value.today?.includes('¥2.20') &&
      value.project.text?.includes(run.copy.allProjects) &&
      value.notices.length === 0,
    label: 'restore normal after failed alpha',
  })

  await setMode(run, 'fail-alpha')
  await reloadAndOpen(run)
  await waitForSnapshot(
    run,
    (value) => value.today?.includes('¥3.20') && value.project.text?.includes(run.copy.allProjects),
    'fail-alpha all baseline',
  )
  dom = await selectProjectAndWait(run, 'alpha', {
    predicate: (value) =>
      value.project.text?.includes('proj-alpha') &&
      value.notices.some(
        (notice) => notice.kind === 'usage' && notice.text.includes(run.copy.failUnreachable),
      ) &&
      value.notices.some(
        (notice) => notice.kind === 'refresh' && notice.text.includes(run.copy.refreshFailed),
      ),
    label: 'fail-alpha without prior alpha success',
  })
  assertProjectName(run, dom, 'proj-alpha', 'fail-alpha without prior alpha success')
  check(
    dom.today === null && dom.month === null,
    'failed alpha without prior success shows no headline amounts',
  )
  check(dom.trend.length === 0, 'failed alpha without prior success shows no trend rows')
  includesText(
    dom.updated,
    '2026-12-17 10:30:00',
    'failed alpha without prior success keeps the last success time',
  )
  check(
    dom.status.state === 'enabled',
    'failed alpha without prior success keeps the healthy status strip',
  )
  check(
    dom.notices.some((notice) => notice.kind === 'usage'),
    'failed alpha without prior success surfaces a usage notice',
  )
  check(
    dom.notices.some((notice) => notice.kind === 'refresh'),
    'failed alpha without prior success surfaces a refresh notice',
  )
  check(
    !dom.notices.some((notice) => notice.kind === 'status'),
    'failed alpha without prior success has no status notice',
  )
  excludesText(dom.text, '¥', 'failed alpha without prior success page')
  excludesText(
    dom.text,
    '¥3.20',
    'failed alpha without prior success does not fall back to the all-project today',
  )
  excludesText(
    dom.text,
    '¥4.10',
    'failed alpha without prior success does not fall back to the all-project month',
  )
  run.evidence.failedProjectWithoutSuccess = {
    project: dom.project,
    today: dom.today,
    month: dom.month,
    trend: dom.trend.length,
    updated: dom.updated,
    notices: dom.notices,
  }
  dom = await selectProjectAndWait(run, 'all', {
    predicate: (value) =>
      value.today?.includes('¥3.20') &&
      value.project.text?.includes(run.copy.allProjects) &&
      value.notices.length === 0,
    label: 'restore all projects after no-success failure',
  })
  assertProjectName(run, dom, run.copy.allProjects, 'restore all projects after no-success failure')
  await setMode(run, 'normal')
  await refreshWith(run, {
    predicate: (value) =>
      value.today?.includes('¥2.20') &&
      value.project.text?.includes(run.copy.allProjects) &&
      value.notices.length === 0,
    label: 'restore normal after no-success failure',
  })
}

async function scenarioFailures(run) {
  step('5. Failures and degradation')
  await setMode(run, 'normal')
  let dom = await refreshWith(run, {
    predicate: (value) =>
      value.today?.includes('¥2.20') &&
      value.status.state === 'enabled' &&
      value.notices.length === 0,
    label: 'failure baseline',
  })
  dom = await ensureDetails(run, true)
  const baselineUpdated = dom.updated
  const baselineToday = dom.today
  check(
    typeof baselineUpdated === 'string' && baselineUpdated.length > 0,
    'successful load records an update time',
  )
  check(
    !baselineUpdated.includes(run.copy.notUpdated),
    'update time is not the not-updated placeholder',
  )
  const copy = run.copy

  dom = await refreshWith(run, {
    mode: 'missing',
    statusOk: false,
    predicate: (value) =>
      value.notices.some(
        (notice) => notice.kind === 'status' && notice.text.includes(copy.failMissing),
      ) &&
      value.notices.some(
        (notice) => notice.kind === 'usage' && notice.text.includes(copy.failMissing),
      ),
    label: 'missing endpoints',
  })
  await assertFailureState(run, dom, {
    expectedUpdated: baselineUpdated,
    expectedToday: baselineToday,
    statusNotice: copy.failMissing,
    usageNotice: copy.failMissing,
  })
  dom = await refreshWith(run, {
    mode: 'normal',
    predicate: (value) => value.today?.includes('¥2.20') && value.notices.length === 0,
    label: 'restore after missing',
  })
  const unreachableUpdated = dom.updated
  const unreachableToday = dom.today

  await run.fake.close()
  run.mode = 'unreachable'
  await clickRefreshDom(run)
  dom = await waitForSnapshot(
    run,
    (value) =>
      value.notices.some(
        (notice) => notice.kind === 'status' && notice.text.includes(copy.failUnreachable),
      ) &&
      value.notices.some(
        (notice) => notice.kind === 'usage' && notice.text.includes(copy.failUnreachable),
      ) &&
      value.notices.some((notice) => notice.kind === 'refresh'),
    'unreachable notices',
  )
  await assertFailureState(run, dom, {
    expectedUpdated: unreachableUpdated,
    expectedToday: unreachableToday,
    statusNotice: copy.failUnreachable,
    usageNotice: copy.failUnreachable,
  })
  await run.fake.reopen()
  await setMode(run, 'normal')
  await refreshWith(run, {
    predicate: (value) => value.today?.includes('¥2.20') && value.notices.length === 0,
    label: 'restore after unreachable',
  })

  await setMode(run, 'missing')
  const start = run.fake.appRequests().length
  await reloadAndOpen(run)
  await waitForFetch(run, { start, statusOk: false, label: 'first-open failure' })
  dom = await waitForSnapshot(
    run,
    (value) =>
      value.notices.some(
        (notice) => notice.kind === 'status' && notice.text.includes(copy.failMissing),
      ) &&
      value.notices.some(
        (notice) => notice.kind === 'usage' && notice.text.includes(copy.failMissing),
      ),
    'first-open failure notices',
  )
  check(dom.status.state === 'error', 'first-open failure shows the error status state')
  expectPageText(dom, copy.loadFailed, 'first-open failure load-failed copy')
  check(
    dom.today === null && dom.month === null,
    'first-open failure fabricates no headline figures',
  )
  check(dom.trend.length === 0, 'first-open failure fabricates no trend rows')
  excludesText(dom.text, '¥0.00', 'first-open failure page')
  excludesText(dom.text, copy.running, 'first-open failure page')
  includesText(dom.updated, copy.notUpdated, 'first-open failure shows the not-updated placeholder')
  check(
    !dom.notices.some((notice) => notice.kind === 'refresh'),
    'first-open failure has no refresh notice',
  )
  await refreshWith(run, {
    mode: 'normal',
    predicate: (value) => value.today?.includes('¥2.20') && value.notices.length === 0,
    label: 'restore after first-open failure',
  })
  dom = await ensureDetails(run, true)

  dom = await refreshWith(run, {
    mode: 'disabled',
    predicate: (value) => value.status.state === 'disabled',
    label: 'disabled',
  })
  assertStatusState(run, dom, 'disabled', copy.statusDisabled)
  includesText(dom.today, '¥2.20', 'disabled still shows known amounts')
  checkNumber(dom.details.panelText, 323456, 'disabled keeps known tokens readable')
  await refreshWith(run, {
    mode: 'normal',
    predicate: (value) => value.status.state === 'enabled' && value.notices.length === 0,
    label: 'restore after disabled',
  })

  dom = await refreshWith(run, {
    mode: 'unconfigured',
    predicate: (value) => value.status.state === 'unconfigured',
    label: 'unconfigured',
  })
  assertStatusState(run, dom, 'unconfigured', copy.statusUnconfigured)
  includesText(dom.today, '¥2.20', 'unconfigured still shows known amounts')
  checkNumber(dom.details.panelText, 323456, 'unconfigured keeps known tokens readable')
  await refreshWith(run, {
    mode: 'normal',
    predicate: (value) => value.status.state === 'enabled' && value.notices.length === 0,
    label: 'restore after unconfigured',
  })

  dom = await refreshWith(run, {
    mode: 'unpriced',
    predicate: (value) =>
      value.today?.includes(copy.unknownAmount) && value.trend.every((row) => !flag(row, 'known')),
    label: 'unpriced',
  })
  check(dom.notices.length === 0, 'unpriced is not a failure notice')
  expectPageText(dom, `${copy.unpriced}deepseek-chat`, 'unpriced model name')
  includesText(dom.today, copy.unknownAmount, 'unpriced today amount unknown')
  includesText(dom.month, copy.unknownAmount, 'unpriced month amount unknown')
  expectPageText(dom, copy.noCompleteDay, 'unpriced no complete day')
  check(
    dom.trend.length === 4 &&
      dom.trend.every((row) => !flag(row, 'known') && row.text.includes(copy.unknownDay)),
    'unpriced trend marks every day unknown',
  )
  excludesText(dom.text, '¥0.00', 'unpriced page')
  checkNumber(dom.details.panelText, 323456, 'unpriced keeps known tokens readable')
  checkNumber(dom.details.panelText, 484567, 'unpriced keeps month tokens readable')
  await refreshWith(run, {
    mode: 'normal',
    predicate: (value) => value.today?.includes('¥2.20') && value.notices.length === 0,
    label: 'restore after unpriced',
  })

  dom = await refreshWith(run, {
    mode: 'symbols',
    predicate: (value) => value.today?.includes('¥1.00') && value.today?.includes('JP¥2.00'),
    label: 'currency symbols',
  })
  includesText(dom.today, '¥1.00', 'symbols today CNY amount')
  includesText(dom.today, 'JP¥2.00', 'symbols today JPY amount')
  excludesText(dom.today, '¥1.00 · ¥2.00', 'symbols today does not print two bare yen symbols')
  check(!/(^|[^A-Z])¥2\.00/u.test(dom.today ?? ''), 'symbols today has no bare ¥2.00')
  includesText(dom.todayHistory, 'JP¥2.00', 'symbols backfill JPY amount')
  includesText(dom.month, '¥1.00', 'symbols month CNY amount')
  includesText(dom.month, 'JP¥2.00', 'symbols month JPY amount')
  check(!/(^|[^A-Z])¥2\.00/u.test(dom.month ?? ''), 'symbols month has no bare ¥2.00')
  excludesText(dom.text, 'JP¥1.00', 'symbols page does not label CNY as JP¥')
  includesText(dom.trend[3].text, '¥1.00', 'symbols today trend shows automatic CNY')
  excludesText(dom.trend[3].text, 'JP¥2.00', 'symbols today trend excludes backfill')
  includesText(dom.trend[0].text, '¥0.00', 'symbols zero day reuses the page currency')
  run.evidence.symbols = {
    today: dom.today,
    todayHistory: dom.todayHistory,
    month: dom.month,
    trendToday: dom.trend[3].text,
  }
  await refreshWith(run, {
    mode: 'normal',
    predicate: (value) => value.today?.includes('¥2.20') && value.notices.length === 0,
    label: 'restore after symbols',
  })

  dom = await refreshWith(run, {
    mode: 'partial-usage',
    predicate: (value) =>
      value.trend.some((row) => !flag(row, 'known')) && value.average.unknownDays === '1',
    label: 'partial-usage',
  })
  check(dom.notices.length === 0, 'partial-usage is not a failure notice')
  expectPageText(dom, copy.incomplete, 'partial-usage incomplete marker')
  includesText(dom.details.panelText, copy.incompleteNote, 'partial-usage incomplete note')
  expectPageText(dom, copy.averageMissing(1), 'partial-usage unknown-day note')
  includesText(dom.today, '¥2.20', 'partial-usage keeps known amount')
  check(!dom.today.includes('¥0.00'), 'partial-usage today is not zero')
  checkNumber(dom.details.panelText, 323456, 'partial-usage keeps known tokens readable')
  dom = await refreshWith(run, {
    mode: 'normal',
    predicate: (value) => value.today?.includes('¥2.20') && value.notices.length === 0,
    label: 'restore after partial-usage',
  })
  dom = await refreshWith(run, {
    mode: 'partial-failure',
    predicate: (value) =>
      value.trend.length === 4 &&
      flag(value.trend[2], 'known') === false &&
      value.average.days === '2' &&
      value.average.unknownDays === '1',
    label: 'partial-failure day',
  })
  dom = await ensureDetails(run, true)
  const failedDay = PARTIAL_FAILURE_DAY
  const failedIndex = [D1, D2, D3].indexOf(failedDay)
  const knownDays = [D1, D2, D3].filter((day) => day !== failedDay)
  const expectedAverageTotal =
    knownDays.reduce((total, day) => total + (DAY_COSTS.get(day) ?? 0), 0) / knownDays.length
  const expectedAverage = `¥${expectedAverageTotal.toFixed(2)}`
  const failedAmount = `¥${(DAY_COSTS.get(failedDay) ?? 0).toFixed(2)}`
  check(
    dom.notices.length === 0,
    'partial-failure surfaces through an unknown day, not a failure notice',
  )
  check(flag(dom.trend[failedIndex], 'known') === false, `failed day ${failedDay} is unknown`)
  includesText(dom.trend[failedIndex].text, copy.unknownDay, 'failed day label')
  excludesText(dom.trend[failedIndex].text, failedAmount, 'failed day hides its amount')
  for (const [index, day] of [D1, D2, D3].entries()) {
    if (day === failedDay) continue
    check(flag(dom.trend[index], 'known') === true, `${day} stays known in partial-failure mode`)
  }
  check(flag(dom.trend[1], 'known') === true, 'D2 stays a known zero day')
  includesText(dom.trend[1].text, '¥0.00', 'D2 known zero in partial-failure mode')
  check(
    dom.average.days === '2' && dom.average.unknownDays === '1',
    'partial-failure average counts two known days and one unknown day',
  )
  includesText(dom.average.text, expectedAverage, 'partial-failure average over known days')
  expectPageText(dom, copy.averageMissing(1), 'partial-failure unknown-day note')
  expectPageText(dom, copy.incomplete, 'partial-failure incomplete marker')
  includesText(dom.today, '¥2.20', 'partial-failure today keeps the known total')
  excludesText(dom.today, '¥4.20', 'partial-failure today does not double charge')
  includesText(dom.todayHistory, '¥2.00', 'partial-failure backfill keeps 2.00')
  includesText(dom.month, '¥3.10', 'partial-failure month keeps 3.10')
  excludesText(dom.month, '¥5.10', 'partial-failure month does not double charge')
  includesText(dom.details.panelText, copy.calls(3), 'partial-failure today call count')
  includesText(dom.details.panelText, copy.calls(5), 'partial-failure month call count')
  includesText(dom.details.panelText, copy.failures(1), 'partial-failure failure count')
  includesText(dom.details.panelText, copy.retries(1), 'partial-failure retry count')
  checkNumber(dom.details.panelText, 323456, 'partial-failure today tokens readable')
  checkNumber(dom.details.panelText, 473456, 'partial-failure month tokens readable')
  check(dom.status.state === 'enabled', 'partial-failure keeps the healthy status strip')
  run.evidence.partialFailure = {
    failedDay,
    expectedAverage,
    trend: dom.trend.map((row) => ({ day: row.day, known: flag(row, 'known'), text: row.text })),
    today: dom.today,
    todayHistory: dom.todayHistory,
    month: dom.month,
    average: dom.average,
    details: dom.details.panelText,
  }
  await refreshWith(run, {
    mode: 'normal',
    predicate: (value) => value.today?.includes('¥2.20') && value.notices.length === 0,
    label: 'restore after partial-failure',
  })
}

async function scenarioRefreshDiscipline(run) {
  step('6. Refresh discipline and idle silence')
  await setMode(run, 'normal')
  let dom = await refreshWith(run, {
    predicate: (value) => value.today?.includes('¥2.20') && value.notices.length === 0,
    label: 'refresh discipline baseline',
  })
  await closeSettings(run.cdp)
  let count = run.fake.appRequests().length
  await pause(3000)
  check(run.fake.appRequests().length === count, 'closed page issues no observer requests')

  let start = count
  await openSettings(run.cdp)
  await openObserverSection(run.cdp, run.copy)
  await waitForFetch(run, { start, statusOk: true, label: 'reopen page' })
  dom = await waitForSnapshot(
    run,
    (value) => value.today?.includes('¥2.20') && value.notices.length === 0,
    'reopened page',
  )
  count = run.fake.appRequests().length
  await pause(3500)
  check(run.fake.appRequests().length === count, 'idle page issues no observer requests')

  start = count
  await clickRefreshMouse(run)
  await waitForFetch(run, { start, statusOk: true, label: 'manual refresh' })
  dom = await waitForSnapshot(
    run,
    (value) => value.today?.includes('¥2.20') && value.notices.length === 0,
    'manual refresh',
  )
  count = run.fake.appRequests().length
  await pause(3500)
  check(run.fake.appRequests().length === count, 'refresh settles without polling')

  start = count
  await chooseProject(run, 'alpha')
  await waitForFetch(run, { start, statusOk: true, label: 'project change' })
  dom = await waitForSnapshot(
    run,
    (value) => value.project.text?.includes('proj-alpha') && value.today?.includes('¥2.20'),
    'project change',
  )
  await pause(700)
  check(
    run.fake.appRequests().length === start + expectedFetchCount(run),
    `project change issues exactly ${String(expectedFetchCount(run))} observer requests`,
  )
  count = run.fake.appRequests().length
  await pause(3000)
  check(run.fake.appRequests().length === count, 'project change settles without polling')

  start = count
  await chooseProject(run, 'all')
  await waitForFetch(run, { start, statusOk: true, label: 'project reset' })
  await waitForSnapshot(
    run,
    (value) => value.project.text?.includes(run.copy.allProjects) && value.today?.includes('¥2.20'),
    'project reset',
  )
  await pause(700)
  check(
    run.fake.appRequests().length === start + expectedFetchCount(run),
    `project reset issues exactly ${String(expectedFetchCount(run))} observer requests`,
  )
  count = run.fake.appRequests().length
  await pause(3000)
  check(run.fake.appRequests().length === count, 'project reset settles without polling')

  start = count
  await reloadAndOpen(run)
  await waitForFetch(run, { start, statusOk: true, label: 'page reload' })
  dom = await waitForSnapshot(
    run,
    (value) => value.today?.includes('¥2.20') && value.notices.length === 0,
    'page reload',
  )
  count = run.fake.appRequests().length
  await pause(3000)
  check(run.fake.appRequests().length === count, 'reload settles without polling')

  const updatedBefore = dom.updated
  await setMode(run, 'missing')
  start = count
  await clickRefreshMouse(run)
  await waitForFetch(run, { start, statusOk: false, label: 'failed refresh' })
  dom = await waitForSnapshot(
    run,
    (value) =>
      value.notices.some(
        (notice) => notice.kind === 'usage' && notice.text.includes(run.copy.failMissing),
      ),
    'failed refresh notice',
  )
  check(dom.updated === updatedBefore, 'failed refresh does not update the success time')
  count = run.fake.appRequests().length
  await pause(2500)
  check(run.fake.appRequests().length === count, 'failed refresh does not retry or poll')

  await refreshWith(run, {
    mode: 'normal',
    predicate: (value) => value.today?.includes('¥2.20') && value.notices.length === 0,
    label: 'restore after refresh discipline',
  })
  const app = run.fake.appRequests()
  const allowed = new Set(['/observer_status', '/observer_usage'])
  const unexpected = app.filter((entry) => !allowed.has(entry.path))
  check(
    unexpected.length === 0,
    `only observer endpoints were requested (${unexpected.map((entry) => entry.path).join(', ') || 'none'})`,
  )
  check(
    !app.some((entry) =>
      /search_scoped|ingest_turn|ingest_trace|observer_history|chat\/completions|responses|models/u.test(
        entry.path,
      ),
    ),
    'no recall, ingest, trace, history-task, or model requests',
  )
  logRequestSummary('scenario 6 tail', app.slice(-7))
  run.evidence.refresh = {
    totalAppRequests: app.length,
    forbiddenPaths: app.filter((entry) => !allowed.has(entry.path)).map((entry) => entry.path),
  }
}

async function scenarioInterface(run) {
  step('7. Interface: themes, widths, interactions')
  await setMode(run, 'normal')
  await setViewport(run.cdp, DESKTOP, { scheme: 'light' })
  await reloadAndOpen(run)
  let dom = await waitForSnapshot(
    run,
    (value) => value.today?.includes('¥2.20') && value.trend.length === 4,
    'interface baseline',
  )
  check(dom.details.expanded === 'false', 'details start collapsed (aria-expanded=false)')
  check(dom.details.panel === false, 'details panel is absent when collapsed')
  check(dom.refresh.disabled === false, 'refresh button is enabled')
  assertProjectName(run, dom, run.copy.allProjects, 'interface default project filter')
  assertContractDom(run, dom)

  await scrollPageTop(run.cdp)
  await screenshot(run, 'desktop-light')
  await setViewport(run.cdp, DESKTOP, { scheme: 'dark' })
  await scrollPageTop(run.cdp)
  await screenshot(run, 'desktop-dark')

  await setViewport(run.cdp, NARROW, { scheme: 'light', mobile: true, touch: true })
  await scrollPageTop(run.cdp)
  await screenshot(run, 'narrow-light')
  await checkNarrowLayout(run, 'narrow-light')
  await checkTouchTargets(run, 'narrow-light')
  await setViewport(run.cdp, NARROW, { scheme: 'dark', mobile: true, touch: true })
  await scrollPageTop(run.cdp)
  await screenshot(run, 'narrow-dark')
  await checkNarrowLayout(run, 'narrow-dark')

  await setViewport(run.cdp, DESKTOP, { scheme: 'light' })
  await clickDetailsMouse(run)
  dom = await waitForSnapshot(
    run,
    (value) => value.details.expanded === 'true' && value.details.panel === true,
    'details mouse open',
  )
  check(dom.details.panelText !== null, 'details panel renders token content')
  await clickDetailsMouse(run)
  await waitForSnapshot(
    run,
    (value) => value.details.expanded === 'false' && value.details.panel === false,
    'details mouse close',
  )
  check(true, 'a real mouse click opens and closes the details panel')

  await focusSelector(run.cdp, '[data-observer-details]')
  await pressKey(run.cdp, 'Enter')
  await waitForSnapshot(
    run,
    (value) => value.details.expanded === 'true' && value.details.panel === true,
    'details Enter open',
  )
  await focusSelector(run.cdp, '[data-observer-details]')
  await pressKey(run.cdp, 'Enter')
  await waitForSnapshot(
    run,
    (value) => value.details.expanded === 'false' && value.details.panel === false,
    'details Enter close',
  )
  await focusSelector(run.cdp, '[data-observer-details]')
  await pressKey(run.cdp, ' ')
  await waitForSnapshot(
    run,
    (value) => value.details.expanded === 'true' && value.details.panel === true,
    'details Space open',
  )
  await focusSelector(run.cdp, '[data-observer-details]')
  await pressKey(run.cdp, ' ')
  await waitForSnapshot(
    run,
    (value) => value.details.expanded === 'false' && value.details.panel === false,
    'details Space close',
  )
  check(true, 'keyboard Enter and Space open and close the details panel')

  dom = await snapshotDom(run.cdp)
  const statusBefore = dom.status.text
  let start = run.fake.appRequests().length
  const options = await chooseProject(run, 'alpha')
  check(
    options.some((option) => /全部项目|All projects/u.test(option.text)) &&
      options.some((option) => /proj-alpha/u.test(option.text)) &&
      options.some((option) => /proj-beta/u.test(option.text)),
    'project Select offers all projects plus both workspaces',
  )
  await waitForFetch(run, { start, statusOk: true, label: 'project alpha mouse' })
  dom = await waitForSnapshot(
    run,
    (value) => value.project.text?.includes('proj-alpha'),
    'project alpha mouse',
  )
  assertProjectName(run, dom, 'proj-alpha', 'project alpha mouse')
  check(dom.status.text === statusBefore, 'status text is unchanged by mouse filter')
  start = run.fake.appRequests().length
  await chooseProject(run, 'all')
  await waitForFetch(run, { start, statusOk: true, label: 'project all mouse' })
  dom = await waitForSnapshot(
    run,
    (value) => value.project.text?.includes(run.copy.allProjects),
    'project all mouse',
  )
  assertProjectName(run, dom, run.copy.allProjects, 'project all mouse')
  check(true, 'a real mouse selects and resets the project filter')

  await setViewport(run.cdp, NARROW, { scheme: 'light', mobile: true, touch: true })
  start = run.fake.appRequests().length
  await chooseProject(run, 'alpha', { touch: true })
  await waitForFetch(run, { start, statusOk: true, label: 'project alpha touch' })
  dom = await waitForSnapshot(
    run,
    (value) => value.project.text?.includes('proj-alpha'),
    'project alpha touch',
  )
  assertProjectName(run, dom, 'proj-alpha', 'project alpha touch')
  start = run.fake.appRequests().length
  await chooseProject(run, 'all', { touch: true })
  await waitForFetch(run, { start, statusOk: true, label: 'project all touch' })
  dom = await waitForSnapshot(
    run,
    (value) => value.project.text?.includes(run.copy.allProjects),
    'project all touch',
  )
  assertProjectName(run, dom, run.copy.allProjects, 'project all touch')
  check(true, 'a real touch selects and resets the project filter')

  await clickDetailsTouch(run)
  await waitForSnapshot(
    run,
    (value) => value.details.expanded === 'true' && value.details.panel === true,
    'details touch open',
  )
  await clickDetailsTouch(run)
  await waitForSnapshot(
    run,
    (value) => value.details.expanded === 'false' && value.details.panel === false,
    'details touch close',
  )
  check(true, 'a real touch opens and closes the details panel')

  await setViewport(run.cdp, DESKTOP, { scheme: 'light' })
  start = run.fake.appRequests().length
  await clickRefreshMouse(run)
  await waitForFetch(run, { start, statusOk: true, label: 'refresh mouse' })
  await waitForSnapshot(
    run,
    (value) => value.today?.includes('¥2.20') && value.notices.length === 0,
    'refresh mouse',
  )
  check(true, 'a real mouse press refreshes the page')

  await setViewport(run.cdp, NARROW, { scheme: 'light', mobile: true, touch: true })
  start = run.fake.appRequests().length
  await clickRefreshTouch(run)
  await waitForFetch(run, { start, statusOk: true, label: 'refresh touch' })
  await waitForSnapshot(
    run,
    (value) => value.today?.includes('¥2.20') && value.notices.length === 0,
    'refresh touch',
  )
  check(true, 'a real touch refreshes the page')
}

async function englishPass(run) {
  step('8. English copy from the isolated user-settings locale preference')
  await setMode(run, 'normal')
  await setViewport(run.cdp, DESKTOP, { scheme: 'light' })
  await writeLocale(run.home, 'en')
  await run.web.stop()
  const port = await freePort()
  run.web = startWeb(run.home, run.patch, port)
  run.commands.push(run.web.command)
  const url = await run.web.url()
  run.locale = 'en'
  run.copy = COPY.en
  await openPage(run.cdp, url)
  await openSettings(run.cdp)
  await openObserverSection(run.cdp, run.copy)
  const dom = await waitForSnapshot(
    run,
    (value) => value.title === run.copy.title && value.today?.includes('¥2.20'),
    'English page',
  )
  check(dom.nav.includes(run.copy.nav), 'settings nav label switches to Memory')
  check(!dom.nav.includes('记忆'), 'Chinese settings nav label is gone in English')
  assertContractDom(run, dom)
  assertProjectName(run, dom, run.copy.allProjects, 'English project filter')
  includesText(dom.title, 'Memory organization and cost', 'English title')
  includesText(dom.refresh.text, 'Refresh', 'English refresh button')
  includesText(dom.status.text, 'Organization enabled', 'English status copy')
  expectPageText(dom, 'over 3 days', 'English average window')
  includesText(dom.trend[3].text, 'Today (in progress)', 'English today label')
  run.evidence.english = {
    title: dom.title,
    nav: dom.nav,
    project: dom.project,
    today: dom.today,
    average: dom.average,
    month: dom.month,
  }
  await scrollPageTop(run.cdp)
  await screenshot(run, 'en-desktop-light')
}

function writeEvidence(run) {
  try {
    run.evidence.screenshots = [...run.screenshots]
    run.evidence.today = run.today
    run.evidence.timeZone = TIME_ZONE
    run.evidence.fixedClock = run.clock
    run.evidence.fixedClockUtc = run.clockUtc
    run.evidence.crossMonthClock = CROSS_MONTH_CLOCK
    run.evidence.clockHistory = run.clockHistory
    run.evidence.projectKeys = run.keys
    writeFileSync(
      join(OUTPUT, 'requests.json'),
      JSON.stringify(
        {
          today: run.today,
          timeZone: TIME_ZONE,
          fixedClock: run.clock,
          fixedClockUtc: run.clockUtc,
          crossMonthClock: CROSS_MONTH_CLOCK,
          ledgerStartedAt: LEDGER_STARTED_AT,
          clockHistory: run.clockHistory,
          startedAt: run.startedAt,
          projectKeys: run.keys,
          requests: run.fake.requests(),
        },
        null,
        2,
      ),
    )
    writeFileSync(join(OUTPUT, 'evidence.json'), JSON.stringify(run.evidence, null, 2))
  } catch (error) {
    console.error(`could not write evidence: ${String(error)}`)
  }
}

async function mainInFile(options) {
  const commands = []
  if (options.build) {
    step('0. Build packages/reme')
    const result = await runCommand('pnpm', ['-C', 'packages/reme', 'run', 'build'], {
      cwd: ROOT,
      env: {},
      timeoutMs: 180_000,
    })
    if (result.code !== 0) {
      throw new AcceptanceError(`build failed:\n${result.stdout}\n${result.stderr}`.slice(0, 4000))
    }
    commands.push('pnpm -C packages/reme run build')
    check(true, 'packages/reme built')
  }
  preflight()
  check(offsetOf(new Date()) === OFFSET, `the run time zone resolves to ${OFFSET}`)
  check(
    TODAY === '2026-12-17' && FIXED_NOW_UTC === '2026-12-17T02:30:00.000Z',
    'fixed test clock resolves to 2026-12-17T10:30:00+08:00',
  )
  check(
    D1 === '2026-12-14' && D2 === '2026-12-15' && D3 === '2026-12-16',
    'contract example days are 2026-12-14..2026-12-16 under the fixed clock',
  )
  check(
    CROSS_MONTH_TODAY === '2027-01-02' && CROSS_MONTH_NOW_UTC === '2027-01-02T02:30:00.000Z',
    'cross-month clock resolves to 2027-01-02T10:30:00+08:00',
  )
  const runRoot = await mkdtemp(join(tmpdir(), 'reme-observer-'))
  const home = join(runRoot, 'home')
  const alphaDir = join(runRoot, 'proj-alpha')
  const betaDir = join(runRoot, 'proj-beta')
  await mkdir(alphaDir, { recursive: true })
  await mkdir(betaDir, { recursive: true })
  await mkdir(OUTPUT, { recursive: true })
  const alphaKey = ownerKey(alphaDir)
  const betaKey = ownerKey(betaDir)
  check(
    alphaKey === `dir:${realpathSync(alphaDir)}`,
    `alpha project key is dir:<realpath> (${alphaKey})`,
  )
  check(
    betaKey === `dir:${realpathSync(betaDir)}`,
    `beta project key is dir:<realpath> (${betaKey})`,
  )
  const fake = createFakeReme({ port: await freePort() })
  await fake.start()
  await fake.setMode('normal', { projects: { alpha: alphaKey, beta: betaKey } })
  const patch = await writeHome(home, fake.url, 'zh')
  const run = {
    home,
    patch,
    fake,
    keys: { alpha: alphaKey, beta: betaKey },
    locale: 'zh',
    copy: COPY.zh,
    today: TODAY,
    clock: null,
    clockId: null,
    clockMs: 0,
    clockUtc: '',
    clockHistory: [],
    startedAt: DEFAULT_STARTED_AT,
    mode: 'normal',
    project: null,
    screenshots: [],
    evidence: {},
    commands,
    cdp: undefined,
    browser: undefined,
    web: undefined,
  }
  let browser
  let web
  let cdp
  try {
    step('0a. Two workspaces and one headless turn each')
    commands.push(`dsh headless --patch ${patch} <alpha prompt> (cwd ${alphaDir})`)
    await runTurn(home, patch, alphaDir, 'alpha 账本项目，请只回答一句话')
    commands.push(`dsh headless --patch ${patch} <beta prompt> (cwd ${betaDir})`)
    await runTurn(home, patch, betaDir, 'beta 账本项目，请只回答一句话')
    check(
      fake.appRequests().length === 0,
      'headless setup turns issued no ReMe requests (recall and ingest are off)',
    )
    step('0b. Start the isolated web host and real Chromium')
    web = startWeb(home, patch, await freePort())
    run.web = web
    commands.push(web.command)
    const url = await web.url()
    browser = launchChromium(join(runRoot, 'chromium'), await freePort())
    run.browser = browser
    commands.push(
      `${browser.binary} --headless=new --remote-debugging-port=${String(browser.port)}`,
    )
    cdp = await connectChromium(browser)
    run.cdp = cdp
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await applyClock(run, DEFAULT_CLOCK)
    await setViewport(cdp, DESKTOP, { scheme: 'light' })
    await openPage(cdp, url)
    const pageStart = fake.appRequests().length
    await openSettings(cdp)
    await openObserverSection(cdp, run.copy)
    await scenarioCostRanges(run, pageStart)
    await scenarioLedgerCrossMonth(run)
    await scenarioContractExample(run)
    await scenarioFirstEnable(run)
    await scenarioProjectFilter(run)
    await scenarioFailures(run)
    await scenarioRefreshDiscipline(run)
    await scenarioInterface(run)
    await englishPass(run)
    console.log(`\nacceptance passed (${String(assertionCount)} assertions)`)
  } finally {
    run.evidence.assertions = assertionCount
    writeEvidence(run)
    cdp?.close()
    browser?.child.kill('SIGKILL')
    await web?.stop().catch(() => {})
    await run.web?.stop().catch(() => {})
    await fake.close().catch(() => {})
    if (!options.keep) await rm(runRoot, { recursive: true, force: true })
    else console.log(`kept ${runRoot}`)
    console.log('\ncommands:')
    for (const command of commands) console.log(`  ${command}`)
    console.log('screenshots:')
    for (const shot of run.screenshots) console.log(`  ${shot}`)
  }
}

try {
  const options = parseArgs(process.argv.slice(2))
  if (options.fakeOnly) {
    await fakeSelfTest()
  } else {
    await mainInFile(options)
  }
} catch (error) {
  console.error(error instanceof AcceptanceError ? `\nFAILED: ${error.message}` : error)
  process.exitCode = 1
}
