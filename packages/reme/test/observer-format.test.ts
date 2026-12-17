/** @module reme/test/observer-format */

import { act, createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ObserverAmount,
  ObserverSnapshot,
  ObserverStatus,
  ObserverSummary,
  ObserverTokens,
  ObserverTrendDay,
  ObserverUsage,
} from '../src/observer/contract.js'
import { messages } from '../src/client/messages.js'
import {
  fetchSnapshot,
  type FetchSnapshot,
  type ObserverSnapshotResult,
} from '../src/client/observer-api.js'
import {
  formatAmount,
  formatAmounts,
  formatCount,
  formatDay,
  formatModel,
  formatTimestamp,
  localDayOf,
  maxByCurrency,
  resolveLocale,
} from '../src/client/observer-format.js'

const AS_OF = '2026-12-17T07:33:32.000Z'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const TIME_ZONE = 'Asia/Shanghai'

function amount(currency: string, total: number): ObserverAmount {
  return { currency, total, input: total, output: 0, cacheRead: 0, cacheWrite: 0 }
}

function usdAmount(total: number): ObserverAmount {
  return amount('USD', total)
}

function tokens(partial: Partial<ObserverTokens> = {}): ObserverTokens {
  return {
    input: 0,
    output: 0,
    cacheInput: 0,
    cacheCreationInput: 0,
    callsWithUsage: 0,
    callsWithoutUsage: 0,
    ...partial,
  }
}

function summary(
  amounts: readonly ObserverAmount[] | null,
  calls: number,
  extra: Partial<Omit<ObserverSummary, 'amounts' | 'calls'>> = {},
): ObserverSummary {
  return {
    calls,
    successes: calls,
    failures: 0,
    retries: 0,
    tokens: tokens({ callsWithUsage: calls }),
    amounts,
    complete: true,
    unpricedModels: [],
    ...extra,
  }
}

const enabledStatus: ObserverStatus = {
  configured: true,
  enabled: true,
  model: { provider: 'deepseek', model: 'deepseek-chat' },
  startedAt: '2026-12-13T09:00:00+08:00',
  pendingEvents: 2,
  unownedEvents: 1,
  processedEvents: 120,
  episodes: 45,
  blockedBatches: 0,
}

const unconfiguredStatus: ObserverStatus = {
  configured: false,
  enabled: false,
  model: null,
  startedAt: null,
  pendingEvents: 0,
  unownedEvents: 0,
  processedEvents: 0,
  episodes: 0,
  blockedBatches: 0,
}

function normalUsage(): ObserverUsage {
  return {
    today: {
      total: summary([amount('CNY', 2.2)], 4, {
        tokens: tokens({
          input: 58000,
          output: 12000,
          cacheInput: 3000,
          cacheCreationInput: 1000,
          callsWithUsage: 4,
        }),
      }),
      history: summary([amount('CNY', 2)], 1, {
        tokens: tokens({ input: 50000, output: 10000, callsWithUsage: 1 }),
      }),
    },
    month: summary([amount('CNY', 3.1)], 8, {
      tokens: tokens({
        input: 96000,
        output: 24000,
        cacheInput: 6000,
        cacheCreationInput: 2000,
        callsWithUsage: 8,
      }),
    }),
    average: { amounts: [amount('CNY', 0.3)], days: 3, unknownDays: 0 },
    trend: [
      { day: '2026-12-14', today: false, known: true, amounts: [amount('CNY', 0.6)] },
      { day: '2026-12-15', today: false, known: true, amounts: [] },
      { day: '2026-12-16', today: false, known: true, amounts: [amount('CNY', 0.3)] },
      { day: '2026-12-17', today: true, known: true, amounts: [amount('CNY', 0.2)] },
    ],
  }
}

function incompleteUsage(): ObserverUsage {
  return {
    today: {
      total: summary([amount('CNY', 2.2)], 4, {
        successes: 3,
        failures: 1,
        retries: 1,
        tokens: tokens({
          input: 58000,
          output: 12000,
          cacheInput: 3000,
          cacheCreationInput: 1000,
          callsWithUsage: 3,
          callsWithoutUsage: 1,
        }),
        complete: false,
        unpricedModels: ['deepseek-reasoner'],
      }),
      history: summary([amount('CNY', 2)], 1, {
        tokens: tokens({ input: 50000, output: 10000, callsWithUsage: 1 }),
      }),
    },
    month: summary([amount('CNY', 3.1)], 6, {
      tokens: tokens({
        input: 96000,
        output: 24000,
        cacheInput: 6000,
        cacheCreationInput: 2000,
        callsWithUsage: 6,
      }),
    }),
    average: { amounts: [amount('CNY', 0.45)], days: 2, unknownDays: 1 },
    trend: [
      { day: '2026-12-14', today: false, known: true, amounts: [amount('CNY', 0.6)] },
      { day: '2026-12-15', today: false, known: false, amounts: null },
      { day: '2026-12-16', today: false, known: true, amounts: [amount('CNY', 0.3)] },
      { day: '2026-12-17', today: true, known: false, amounts: null },
    ],
  }
}

function snapshotOf(
  status: ObserverSnapshot['status'],
  usage: ObserverSnapshot['usage'],
  asOf = AS_OF,
): ObserverSnapshot {
  return {
    asOf,
    timeZone: TIME_ZONE,
    projects: [{ key: 'repo:/home/me/alpha', label: 'alpha' }],
    status,
    usage,
  }
}

function usageWithToday(total: number): ObserverUsage {
  const base = normalUsage()
  return {
    ...base,
    today: {
      ...base.today,
      total: summary([amount('CNY', total)], 4, { tokens: base.today.total.tokens }),
    },
  }
}

function dictionaryOf(language: 'zh' | 'en'): Record<string, string> {
  return Object.fromEntries(Object.entries(messages).map(([key, value]) => [key, value[language]]))
}

function translator(
  language: 'zh' | 'en',
): (key: string, params?: Record<string, unknown>) => string {
  const dictionary = dictionaryOf(language)
  return (key, params) => {
    let text = dictionary[key] ?? key
    for (const [name, value] of Object.entries(params ?? {})) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
    return text
  }
}

const unusedFetch: FetchSnapshot = async () => ({
  ok: false,
  code: 'network',
  message: 'unused in static rendering',
})

interface PageProps {
  readonly t: (key: string, params?: Record<string, unknown>) => string
  readonly fetchSnapshot: FetchSnapshot
  readonly initialSnapshot?: ObserverSnapshot
  readonly initialProject?: string | null
  readonly locale?: string
}

interface PageModule {
  readonly ObserverPage: ComponentType<PageProps>
}

interface QueryElement {
  readonly textContent: string | null
  readonly parentElement: QueryElement | null
  readonly dataset: Readonly<Record<string, string | undefined>>
  getAttribute(name: string): string | null
  querySelector(selector: string): QueryElement | null
  querySelectorAll(selector: string): ArrayLike<QueryElement>
}

interface QueryDocument {
  querySelector(selector: string): QueryElement | null
  querySelectorAll(selector: string): ArrayLike<QueryElement>
}

interface MountElement extends QueryElement {
  readonly parentElement: MountElement | null
  readonly dataset: Record<string, string | undefined>
  readonly tagName: string
  readonly className: string
  querySelector(selector: string): MountElement | null
  querySelectorAll(selector: string): ArrayLike<MountElement>
  append(child: MountElement): void
  remove(): void
  click(): void
  focus(): void
}

interface MountDocument extends QueryDocument {
  createElement(tag: string): MountElement
  readonly body: MountElement
  readonly documentElement: { readonly lang: string }
  querySelector(selector: string): MountElement | null
  querySelectorAll(selector: string): ArrayLike<MountElement>
}

interface DomWindow {
  readonly document: MountDocument
  readonly getComputedStyle: (element: unknown) => unknown
}

interface JsdomModule {
  readonly JSDOM: new (
    markup: string,
    options?: { readonly url?: string; readonly pretendToBeVisual?: boolean },
  ) => { readonly window: DomWindow }
}

interface ReactRoot {
  render(element: unknown): void
  unmount(): void
}

interface ReactDomClientModule {
  readonly createRoot: (container: MountElement) => ReactRoot
}

interface MountedPage {
  readonly container: MountElement
  dispose(): Promise<void>
}

let pageModule: Promise<PageModule> | undefined

let jsdomModule: Promise<JsdomModule> | undefined

function loadPageModule(): Promise<PageModule> {
  pageModule ??= import(
    /* @vite-ignore */ new URL('../src/client/observer.tsx', import.meta.url).href
  ) as Promise<PageModule>
  return pageModule
}

function loadJsdom(): Promise<JsdomModule> {
  const moduleName = 'jsdom'
  jsdomModule ??= import(/* @vite-ignore */ moduleName) as Promise<JsdomModule>
  return jsdomModule
}

async function parseHtml(html: string): Promise<QueryDocument> {
  const { JSDOM } = await loadJsdom()
  return new JSDOM(html).window.document
}

async function renderPage(props: PageProps): Promise<QueryDocument> {
  const { ObserverPage } = await loadPageModule()
  return parseHtml(renderToStaticMarkup(createElement(ObserverPage, props)))
}

function mediaQuery() {
  return {
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }
}

async function mountPage(props: PageProps): Promise<MountedPage> {
  const { JSDOM } = await loadJsdom()
  const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })
  const win = dom.window
  const media = mediaQuery
  ;(win as unknown as { matchMedia: unknown }).matchMedia = media
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('getComputedStyle', (element: unknown) => win.getComputedStyle(element))
  vi.stubGlobal('matchMedia', media)
  vi.stubGlobal('requestAnimationFrame', (callback: (time: number) => void): number =>
    Number(
      setTimeout(() => {
        callback(Date.now())
      }, 0),
    ),
  )
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    clearTimeout(id)
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  const globals = [
    'HTMLElement',
    'Node',
    'Element',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'CustomEvent',
    'DocumentFragment',
    'HTMLInputElement',
    'HTMLButtonElement',
    'HTMLSelectElement',
    'HTMLTextAreaElement',
    'NodeList',
    'CSSStyleDeclaration',
  ]
  const winRecord = win as unknown as Record<string, unknown>
  for (const name of globals) vi.stubGlobal(name, winRecord[name])
  const { ObserverPage } = await loadPageModule()
  const { createRoot } = (await import('react-dom/client')) as ReactDomClientModule
  const container = win.document.createElement('div')
  win.document.body.append(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(createElement(ObserverPage, props))
  })
  return {
    container,
    async dispose() {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    },
  }
}

interface DeferredFetch {
  readonly fetchSnapshot: FetchSnapshot
  calls(): number
  resolve(result: ObserverSnapshotResult): Promise<void>
}

function deferredFetch(): DeferredFetch {
  let resolveNext: ((result: ObserverSnapshotResult) => void) | undefined
  let count = 0
  const request: FetchSnapshot = () => {
    count += 1
    return new Promise((done) => {
      resolveNext = done
    })
  }
  return {
    fetchSnapshot: request,
    calls: () => count,
    async resolve(result) {
      const pending = resolveNext
      if (pending === undefined) throw new Error('no pending snapshot request')
      resolveNext = undefined
      await act(async () => {
        pending(result)
        await Promise.resolve()
      })
    },
  }
}

function noticeList(
  container: MountElement,
): readonly { readonly kind: string | undefined; readonly text: string }[] {
  return Array.from(container.querySelectorAll('[data-observer-notice]')).map((node) => ({
    kind: node.dataset.kind,
    text: node.textContent ?? '',
  }))
}

function noticeKinds(container: MountElement): readonly string[] {
  const present = new Set(noticeList(container).map((notice) => notice.kind))
  return ['status', 'usage', 'refresh'].filter((kind) => present.has(kind))
}

async function clickRefresh(container: MountElement): Promise<void> {
  const button = container.querySelector('[data-observer-refresh]')
  if (button === null) throw new Error('refresh button is missing')
  await act(async () => {
    button.click()
  })
}

describe('formatAmount', () => {
  it('uses symbols for known currencies and the code for other valid codes', () => {
    expect(formatAmount('CNY', 2.2, 'en')).toBe('¥2.20')
    expect(formatAmount('USD', 1234.5, 'en')).toBe('$1,234.50')
    expect(formatAmount('EUR', 0.3, 'zh-CN')).toBe('€0.30')
    expect(formatAmount('JPY', 12, 'en')).toBe('JP¥12.00')
    expect(formatAmount('GBP', 5, 'en')).toBe('£5.00')
    expect(formatAmount('CHF', 7.5, 'en')).toBe('CHF 7.50')
    expect(formatAmount('cny', 0.5, 'zh-CN')).toBe('¥0.50')
  })

  it('keeps tiny positive amounts visible instead of rounding them to zero', () => {
    expect(formatAmount('CNY', 0.004, 'en')).toBe('<¥0.01')
    expect(formatAmount('CHF', 0.001, 'en')).toBe('<CHF 0.01')
    expect(formatAmount('CNY', 0, 'en')).toBe('¥0.00')
    expect(formatAmount('USD', -1.2, 'en')).toBe('-$1.20')
  })

  it('never throws on invalid codes, locales, or values', () => {
    expect(formatAmount('', 1.2, 'en')).toBe('1.20')
    expect(formatAmount('??', 1.2, 'en')).toBe('1.20')
    expect(formatAmount('CNY', 0.5, 'not a locale')).toBe('¥0.50')
    expect(formatAmount('CNY', Number.NaN, 'en')).toBe('—')
  })
})

describe('formatAmounts', () => {
  it('joins currencies without converting or adding them', () => {
    expect(formatAmounts([amount('CNY', 2.2), amount('USD', 0.8)], 'en', ' · ')).toBe(
      '¥2.20 · $0.80',
    )
    expect(formatAmounts([amount('CNY', 1)], 'en', ' · ')).toBe('¥1.00')
    expect(formatAmounts([], 'en', ' · ')).toBe('')
  })
})

describe('counts, locales, and day labels', () => {
  it('groups counts and degrades unusable values', () => {
    expect(formatCount(0)).toBe('0')
    expect(formatCount(1234567)).toBe('1,234,567')
    expect(formatCount(Number.NaN)).toBe('—')
  })

  it('maps document languages to an Intl locale', () => {
    expect(resolveLocale('zh')).toBe('zh-CN')
    expect(resolveLocale('zh-Hans')).toBe('zh-CN')
    expect(resolveLocale('en-US')).toBe('en-US')
    expect(resolveLocale('')).toBe('en')
    expect(resolveLocale(undefined)).toBe('en')
  })

  it('formats month/day labels and keeps unusable days intact', () => {
    expect(formatDay('2026-12-17', 'en')).toBe('Dec 17')
    expect(formatDay('2026-12-17', 'zh-CN')).toBe('12月17日')
    expect(formatDay('2026-01-02', 'en')).toBe('Jan 2')
    expect(formatDay('not-a-day', 'en')).toBe('not-a-day')
  })

  it('formats instants in the snapshot time zone and derives local days', () => {
    expect(formatTimestamp('2026-12-17T07:33:32.000Z', 'Asia/Shanghai')).toBe('2026-12-17 15:33:32')
    expect(formatTimestamp('2026-12-17T00:00:00.000Z', 'UTC')).toBe('2026-12-17 00:00:00')
    expect(formatTimestamp('not-an-instant')).toBe('not-an-instant')
    expect(localDayOf('2026-12-13T09:00:00+08:00', 'Asia/Shanghai')).toBe('2026-12-13')
    expect(localDayOf('2026-12-13T23:30:00-05:00', 'UTC')).toBe('2026-12-14')
    expect(localDayOf('not-an-instant', 'UTC')).toBeUndefined()
  })

  it('joins provider and model names and scales bars per currency', () => {
    expect(formatModel({ provider: 'deepseek', model: 'deepseek-chat' })).toBe(
      'deepseek/deepseek-chat',
    )
    expect(formatModel({ provider: '', model: 'solo' })).toBe('solo')
    expect(formatModel(null)).toBeNull()
    const trend: ObserverTrendDay[] = [
      {
        day: '2026-12-14',
        today: false,
        known: true,
        amounts: [amount('CNY', 0.6), amount('USD', 0.2)],
      },
      { day: '2026-12-15', today: false, known: false, amounts: [amount('EUR', 99)] },
      {
        day: '2026-12-16',
        today: false,
        known: true,
        amounts: [amount('CNY', 0.3), amount('USD', 0.4)],
      },
    ]
    const maxima = maxByCurrency(trend)
    expect(maxima.get('CNY')).toBe(0.6)
    expect(maxima.get('USD')).toBe(0.4)
    expect(maxima.has('EUR')).toBe(false)
  })
})

interface FetchCall {
  readonly url: string
  readonly init: RequestInit | undefined
  readonly body: string | undefined
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function stubFetch(reply: (call: FetchCall) => Promise<Response>): FetchCall[] {
  const calls: FetchCall[] = []
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const call: FetchCall = {
      url: input,
      init,
      body: typeof init?.body === 'string' ? init.body : undefined,
    }
    calls.push(call)
    return reply(call)
  })
  return calls
}

function requestBody(call: FetchCall | undefined): {
  type: string
  rpcId: string
  method: string
  payload: { project: string | null; asOf: string; timeZone: string }
} {
  return JSON.parse(call?.body ?? '') as {
    type: string
    rpcId: string
    method: string
    payload: { project: string | null; asOf: string; timeZone: string }
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('fetchSnapshot', () => {
  it('posts the snapshot envelope and returns the snapshot', async () => {
    const snapshot = snapshotOf(
      { ok: true, value: enabledStatus },
      { ok: true, value: normalUsage() },
    )
    const calls = stubFetch(async (call) => {
      const body = requestBody(call)
      return jsonResponse({
        type: 'server-response',
        rpcId: body.rpcId,
        result: { ok: true, value: snapshot },
      })
    })
    const result = await fetchSnapshot('repo:/home/me/alpha')
    expect(result).toEqual({ ok: true, snapshot })
    expect(calls).toHaveLength(1)
    const call = calls[0]
    expect(call?.url).toBe('/dsh-reme/observer/snapshot')
    expect(call?.init?.method).toBe('POST')
    expect(call?.init?.headers).toEqual({ 'content-type': 'application/json' })
    const body = requestBody(call)
    expect(body.type).toBe('client-request')
    expect(body.method).toBe('snapshot')
    expect(body.rpcId).toMatch(/^reme-observer-\d+$/u)
    expect(body.payload.project).toBe('repo:/home/me/alpha')
    expect(new Date(body.payload.asOf).toISOString()).toBe(body.payload.asOf)
    expect(typeof body.payload.timeZone).toBe('string')
    expect(body.payload.timeZone.length).toBeGreaterThan(0)
  })

  it('returns a rejected channel result without throwing', async () => {
    stubFetch(async (call) =>
      jsonResponse({
        type: 'server-response',
        rpcId: requestBody(call).rpcId,
        result: {
          ok: false,
          error: { code: 'UNKNOWN_ENDPOINT', message: 'Unknown endpoint', details: {} },
        },
      }),
    )
    const result = await fetchSnapshot(null)
    expect(result).toMatchObject({ ok: false, code: 'refused' })
    expect(result.ok ? '' : result.message).toContain('UNKNOWN_ENDPOINT')
  })

  it('accepts a top-level error envelope and rejects malformed snapshots', async () => {
    stubFetch(async () => jsonResponse({ ok: false, error: { code: 'BAD_QUERY', message: 'bad' } }))
    expect(await fetchSnapshot(null)).toMatchObject({ ok: false, code: 'refused' })

    stubFetch(async (call) =>
      jsonResponse({
        type: 'server-response',
        rpcId: requestBody(call).rpcId,
        result: { ok: true, value: { asOf: AS_OF } },
      }),
    )
    expect(await fetchSnapshot(null)).toMatchObject({ ok: false, code: 'malformed' })
  })

  it('reports transport, status, and JSON failures as values', async () => {
    stubFetch(async () => new Response('{}', { status: 404 }))
    expect(await fetchSnapshot(null)).toMatchObject({ ok: false, code: 'http' })

    stubFetch(async () => new Response('not json', { status: 200 }))
    expect(await fetchSnapshot(null)).toMatchObject({ ok: false, code: 'malformed' })

    vi.stubGlobal('fetch', () => Promise.reject(new Error('connect ECONNREFUSED')))
    expect(await fetchSnapshot(null)).toMatchObject({ ok: false, code: 'network' })
  })

  it('reports an aborted request instead of throwing', async () => {
    vi.stubGlobal(
      'fetch',
      (_input: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'))
          })
        }),
    )
    const controller = new AbortController()
    const pending = fetchSnapshot(null, { signal: controller.signal })
    controller.abort()
    expect(await pending).toMatchObject({ ok: false, code: 'aborted' })
  })
})

describe('ObserverPage static rendering', () => {
  it('renders the loading shell without an effect and labels the project Select', async () => {
    const doc = await renderPage({ t: translator('zh'), fetchSnapshot: unusedFetch })
    expect(doc.querySelector('[data-observer-page]')).not.toBeNull()
    expect(doc.querySelector('[data-observer-title]')?.textContent).toBe('记忆整理与费用')
    expect(doc.querySelector('[data-observer-updated]')?.textContent).toBe('尚未成功更新')
    const refresh = doc.querySelector('[data-observer-refresh]')
    expect(refresh?.textContent).toBe('刷新中…')
    expect(refresh?.getAttribute('disabled')).not.toBeNull()
    expect(doc.querySelector('[data-observer-project]')).not.toBeNull()
    expect(doc.querySelector('[role="combobox"]')?.getAttribute('aria-label')).toBe(
      '项目筛选：全部项目',
    )
    expect(doc.querySelector('[data-observer-status]')).toBeNull()
    expect(doc.querySelector('[data-observer-today]')).toBeNull()
  })

  it('renders the enabled status, headline figures, trend, and collapsed details', async () => {
    const doc = await renderPage({
      t: translator('zh'),
      fetchSnapshot: unusedFetch,
      locale: 'zh-CN',
      initialSnapshot: snapshotOf(
        { ok: true, value: enabledStatus },
        { ok: true, value: normalUsage() },
      ),
    })
    const status = doc.querySelector('[data-observer-status]')
    expect(status?.dataset.state).toBe('enabled')
    expect(status?.textContent).toContain('已启用整理')
    expect(status?.textContent).toContain('模型 deepseek/deepseek-chat')
    expect(status?.textContent).toContain('统计起点 12月13日')
    expect(status?.textContent).toContain('待整理 2')
    expect(status?.textContent).toContain('未归属 1')
    expect(status?.textContent).toContain('已处理 120')
    expect(status?.textContent).toContain('记忆 45 条')
    expect(status?.textContent).toContain('阻塞 0')
    expect(doc.querySelector('[data-observer-today]')?.textContent).toBe('¥2.20')
    expect(doc.querySelector('[data-observer-today-history]')?.textContent).toBe('其中补处理 ¥2.00')
    const average = doc.querySelector('[data-observer-average]')
    expect(average?.textContent).toBe('¥0.30')
    expect(average?.dataset.days).toBe('3')
    expect(average?.dataset.unknownDays).toBe('0')
    expect(doc.querySelector('[data-observer-month]')?.textContent).toBe('¥3.10')
    expect(doc.querySelector('[data-observer-updated]')?.textContent).toBe(
      '更新于 2026-12-17 15:33:32',
    )
    const rows = Array.from(doc.querySelectorAll('[data-observer-day]'))
    expect(rows.map((row) => row.dataset.day)).toEqual([
      '2026-12-14',
      '2026-12-15',
      '2026-12-16',
      '2026-12-17',
    ])
    expect(rows.map((row) => row.dataset.known)).toEqual(['true', 'true', 'true', 'true'])
    expect(rows[3]?.dataset.today).toBe('true')
    expect(rows[0]?.dataset.today).toBeUndefined()
    expect(rows[1]?.textContent).toContain('¥0.00')
    expect(rows[3]?.textContent).toContain('今天（未结束）')
    expect(rows[3]?.textContent).toContain('¥0.20')
    const details = doc.querySelector('[data-observer-details]')
    expect(details?.getAttribute('aria-expanded')).toBe('false')
    expect(details?.textContent).toBe('明细')
    expect(doc.querySelector('[data-observer-details-panel]')).toBeNull()
    expect(doc.querySelector('[data-observer-notice]')).toBeNull()
  })

  it('shows unconfigured and disabled status copy without a failure notice', async () => {
    const unconfigured = await renderPage({
      t: translator('en'),
      fetchSnapshot: unusedFetch,
      locale: 'en',
      initialSnapshot: snapshotOf(
        { ok: true, value: unconfiguredStatus },
        { ok: true, value: normalUsage() },
      ),
    })
    const unconfiguredStatusNode = unconfigured.querySelector('[data-observer-status]')
    expect(unconfiguredStatusNode?.dataset.state).toBe('unconfigured')
    expect(unconfiguredStatusNode?.textContent).toContain('No model configured')
    expect(unconfiguredStatusNode?.textContent).not.toContain('Organization enabled')
    expect(
      unconfigured.querySelector('[data-observer-notice][data-kind="status"]')?.textContent,
    ).toBe('No model configured')
    expect(unconfigured.querySelector('[data-observer-today]')?.textContent).toBe('¥2.20')

    const disabled = await renderPage({
      t: translator('zh'),
      fetchSnapshot: unusedFetch,
      locale: 'zh-CN',
      initialSnapshot: snapshotOf(
        { ok: true, value: { ...enabledStatus, enabled: false } },
        { ok: true, value: normalUsage() },
      ),
    })
    const disabledStatusNode = disabled.querySelector('[data-observer-status]')
    expect(disabledStatusNode?.dataset.state).toBe('disabled')
    expect(disabledStatusNode?.textContent).toContain('未启用整理')
    expect(disabled.querySelector('[data-observer-notice][data-kind="status"]')?.textContent).toBe(
      '未启用整理',
    )
  })

  it('shows no fabricated average before the first complete day', async () => {
    const usage: ObserverUsage = {
      today: {
        total: summary([amount('CNY', 0.2)], 1),
        history: summary([], 0),
      },
      month: summary([amount('CNY', 0.2)], 1),
      average: null,
      trend: [{ day: '2026-12-17', today: true, known: true, amounts: [amount('CNY', 0.2)] }],
    }
    const doc = await renderPage({
      t: translator('zh'),
      fetchSnapshot: unusedFetch,
      locale: 'zh-CN',
      initialSnapshot: snapshotOf({ ok: true, value: enabledStatus }, { ok: true, value: usage }),
    })
    expect(doc.querySelector('[data-observer-average]')).toBeNull()
    expect(doc.querySelector('[data-observer-page]')?.textContent).toContain('暂无完整日')
    expect(doc.querySelector('[data-observer-today]')?.textContent).toBe('¥0.20')
    expect(Array.from(doc.querySelectorAll('[data-observer-day]'))).toHaveLength(1)
    expect(doc.querySelector('[data-observer-day]')?.dataset.today).toBe('true')
  })

  it('names unpriced models and shows unknown amounts instead of zero', async () => {
    const usage: ObserverUsage = {
      today: {
        total: summary(null, 2, {
          complete: false,
          unpricedModels: ['deepseek-chat'],
          tokens: tokens({ callsWithUsage: 2 }),
        }),
        history: summary([], 0),
      },
      month: summary(null, 3, { complete: false, unpricedModels: ['deepseek-chat'] }),
      average: null,
      trend: [{ day: '2026-12-17', today: true, known: false, amounts: null }],
    }
    const doc = await renderPage({
      t: translator('zh'),
      fetchSnapshot: unusedFetch,
      locale: 'zh-CN',
      initialSnapshot: snapshotOf({ ok: true, value: enabledStatus }, { ok: true, value: usage }),
    })
    const today = doc.querySelector('[data-observer-today]')
    expect(today?.textContent).toBe('金额未知')
    expect(doc.querySelector('[data-observer-month]')?.textContent).toBe('金额未知')
    const todayCard = today?.parentElement?.textContent ?? ''
    expect(todayCard).toContain('不完整')
    expect(todayCard).toContain('缺单价：deepseek-chat')
    const row = doc.querySelector('[data-observer-day]')
    expect(row?.textContent).toContain('未知')
    expect(row?.textContent).not.toContain('¥0.00')
  })

  it('shows a notice per failed read and never paints amounts or zeroes for them', async () => {
    const doc = await renderPage({
      t: translator('zh'),
      fetchSnapshot: unusedFetch,
      locale: 'zh-CN',
      initialSnapshot: snapshotOf(
        { ok: false, code: 'missing-endpoint' },
        { ok: false, code: 'missing-endpoint' },
      ),
    })
    const status = doc.querySelector('[data-observer-status]')
    expect(status?.dataset.state).toBe('error')
    expect(doc.querySelector('[data-observer-notice][data-kind="status"]')?.textContent).toBe(
      '当前 ReMe 服务不提供记忆整理接口',
    )
    expect(doc.querySelector('[data-observer-notice][data-kind="usage"]')?.textContent).toBe(
      '当前 ReMe 服务不提供记忆整理接口',
    )
    expect(doc.querySelector('[data-observer-today]')).toBeNull()
    expect(doc.querySelector('[data-observer-average]')).toBeNull()
    expect(doc.querySelector('[data-observer-month]')).toBeNull()
    expect(doc.querySelector('[data-observer-trend]')).toBeNull()
    expect(doc.querySelector('[data-observer-details]')).toBeNull()
    expect(doc.querySelector('[data-observer-updated]')?.textContent).toBe('尚未成功更新')
    const pageText = doc.querySelector('[data-observer-page]')?.textContent ?? ''
    expect(pageText).not.toContain('¥0.00')
    expect(pageText).not.toContain('运行中')
  })

  it('keeps the healthy half visible when one read fails', async () => {
    const statusFailed = await renderPage({
      t: translator('zh'),
      fetchSnapshot: unusedFetch,
      locale: 'zh-CN',
      initialSnapshot: snapshotOf(
        { ok: false, code: 'unreachable' },
        { ok: true, value: normalUsage() },
      ),
    })
    expect(statusFailed.querySelector('[data-observer-status]')?.dataset.state).toBe('error')
    expect(
      statusFailed.querySelector('[data-observer-notice][data-kind="status"]')?.textContent,
    ).toBe('无法连接 ReMe 服务')
    expect(statusFailed.querySelector('[data-observer-today]')?.textContent).toBe('¥2.20')
    expect(Array.from(statusFailed.querySelectorAll('[data-observer-day]'))).toHaveLength(4)
    expect(statusFailed.querySelector('[data-observer-notice][data-kind="usage"]')).toBeNull()

    const usageFailed = await renderPage({
      t: translator('zh'),
      fetchSnapshot: unusedFetch,
      locale: 'zh-CN',
      initialSnapshot: snapshotOf(
        { ok: true, value: enabledStatus },
        { ok: false, code: 'refused' },
      ),
    })
    expect(usageFailed.querySelector('[data-observer-status]')?.dataset.state).toBe('enabled')
    expect(
      usageFailed.querySelector('[data-observer-notice][data-kind="usage"]')?.textContent,
    ).toBe('ReMe 服务拒绝了本次查询')
    expect(usageFailed.querySelector('[data-observer-today]')).toBeNull()
    expect(usageFailed.querySelector('[data-observer-notice][data-kind="status"]')).toBeNull()
  })

  it('marks incomplete figures, names unpriced models, and keeps unknown days distinct', async () => {
    const doc = await renderPage({
      t: translator('zh'),
      fetchSnapshot: unusedFetch,
      locale: 'zh-CN',
      initialSnapshot: snapshotOf(
        { ok: true, value: enabledStatus },
        { ok: true, value: incompleteUsage() },
      ),
    })
    const today = doc.querySelector('[data-observer-today]')
    expect(today?.textContent).toBe('¥2.20')
    const todayCard = today?.parentElement?.textContent ?? ''
    expect(todayCard).toContain('其中补处理 ¥2.00')
    expect(todayCard).toContain('不完整')
    expect(todayCard).toContain('部分调用缺用量，金额仅含已知部分。')
    expect(todayCard).toContain('缺单价：deepseek-reasoner')
    const average = doc.querySelector('[data-observer-average]')
    expect(average?.dataset.days).toBe('2')
    expect(average?.dataset.unknownDays).toBe('1')
    expect(average?.parentElement?.textContent).toContain('另有 1 天记录不全，未计入')
    const rows = Array.from(doc.querySelectorAll('[data-observer-day]'))
    const unknownRows = rows.filter((row) => row.dataset.known === 'false')
    expect(unknownRows).toHaveLength(2)
    for (const row of unknownRows) {
      expect(row.textContent).toContain('未知')
      expect(row.textContent).not.toContain('¥0.00')
    }
    const pageText = doc.querySelector('[data-observer-page]')?.textContent ?? ''
    expect(pageText).toContain('缺单价：deepseek-reasoner')
    expect(pageText).not.toContain('¥0.00')
  })
})

describe('ObserverPage refresh behaviour', () => {
  it('keeps the last good snapshot on a failed refresh and labels it stale', async () => {
    const requests = deferredFetch()
    const page = await mountPage({
      t: translator('zh'),
      fetchSnapshot: requests.fetchSnapshot,
      locale: 'zh-CN',
    })
    try {
      const container = page.container
      expect(requests.calls()).toBe(1)
      await requests.resolve({
        ok: true,
        snapshot: snapshotOf(
          { ok: true, value: enabledStatus },
          { ok: true, value: normalUsage() },
        ),
      })
      const updated = '更新于 2026-12-17 15:33:32'
      expect(container.querySelector('[data-observer-updated]')?.textContent).toBe(updated)
      expect(container.querySelector('[data-observer-today]')?.textContent).toBe('¥2.20')
      expect(container.querySelector('[data-observer-month]')?.textContent).toBe('¥3.10')
      const pageHook = container.querySelector('[data-observer-page]')
      expect(container.querySelectorAll('[data-observer-page]')).toHaveLength(1)
      expect(pageHook?.className).toContain('dshx-root')
      const projectHook = container.querySelector('[data-observer-project]')
      expect(container.querySelectorAll('[data-observer-project]')).toHaveLength(1)
      expect(projectHook?.tagName).toBe('BUTTON')
      expect(projectHook?.getAttribute('role')).toBe('combobox')
      expect(projectHook?.getAttribute('aria-label')).toBe('项目筛选：全部项目')

      await clickRefresh(container)
      expect(requests.calls()).toBe(2)
      await requests.resolve({
        ok: true,
        snapshot: snapshotOf(
          { ok: false, code: 'missing-endpoint' },
          { ok: false, code: 'missing-endpoint' },
          '2026-12-17T07:40:00.000Z',
        ),
      })

      expect(container.querySelector('[data-observer-today]')?.textContent).toBe('¥2.20')
      expect(container.querySelector('[data-observer-average]')?.textContent).toBe('¥0.30')
      expect(container.querySelector('[data-observer-month]')?.textContent).toBe('¥3.10')
      expect(Array.from(container.querySelectorAll('[data-observer-day]'))).toHaveLength(4)
      expect(container.querySelector('[data-observer-updated]')?.textContent).toBe(updated)
      expect(container.querySelector('[data-observer-status]')?.dataset.state).toBe('error')
      const failedNotices = noticeList(container)
      expect(noticeKinds(container)).toEqual(['status', 'usage', 'refresh'])
      expect(failedNotices.find((notice) => notice.kind === 'refresh')?.text).toBe(
        '刷新失败，上次成功更新于 2026-12-17 15:33:32',
      )
      expect(failedNotices.find((notice) => notice.kind === 'status')?.text).toBe(
        '当前 ReMe 服务不提供记忆整理接口',
      )
      expect(failedNotices.find((notice) => notice.kind === 'usage')?.text).toBe(
        '当前 ReMe 服务不提供记忆整理接口',
      )
      expect(container.textContent).not.toContain('运行中')

      const details = container.querySelector('[data-observer-details]')
      expect(details?.getAttribute('aria-expanded')).toBe('false')
      expect(container.querySelector('[data-observer-details-panel]')).toBeNull()
      await act(async () => {
        details?.click()
      })
      const panel = container.querySelector('[data-observer-details-panel]')
      expect(panel?.textContent).toContain('输入')
      expect(panel?.textContent).toContain('58,000')
      await act(async () => {
        details?.click()
      })
      expect(container.querySelector('[data-observer-details-panel]')).toBeNull()

      await clickRefresh(container)
      expect(requests.calls()).toBe(3)
      await requests.resolve({
        ok: true,
        snapshot: snapshotOf(
          { ok: true, value: enabledStatus },
          { ok: true, value: usageWithToday(4) },
          '2026-12-17T08:00:00.000Z',
        ),
      })
      expect(container.querySelector('[data-observer-today]')?.textContent).toBe('¥4.00')
      expect(container.querySelector('[data-observer-updated]')?.textContent).toBe(
        '更新于 2026-12-17 16:00:00',
      )
      expect(noticeList(container)).toEqual([])
      expect(container.querySelector('[data-observer-status]')?.dataset.state).toBe('enabled')

      await clickRefresh(container)
      expect(requests.calls()).toBe(4)
      await requests.resolve({
        ok: true,
        snapshot: snapshotOf(
          { ok: true, value: enabledStatus },
          { ok: false, code: 'refused' },
          '2026-12-17T08:10:00.000Z',
        ),
      })
      expect(container.querySelector('[data-observer-today]')?.textContent).toBe('¥4.00')
      expect(container.querySelector('[data-observer-updated]')?.textContent).toBe(
        '更新于 2026-12-17 16:00:00',
      )
      expect(container.querySelector('[data-observer-status]')?.dataset.state).toBe('enabled')
      const usageFailedNotices = noticeList(container)
      expect(noticeKinds(container)).toEqual(['usage', 'refresh'])
      expect(usageFailedNotices.find((notice) => notice.kind === 'refresh')?.text).toBe(
        '刷新失败，上次成功更新于 2026-12-17 16:00:00',
      )
    } finally {
      await page.dispose()
    }
  })

  it('keeps the selected project when its read fails and paints no figures', async () => {
    const requests = deferredFetch()
    const page = await mountPage({
      t: translator('zh'),
      fetchSnapshot: requests.fetchSnapshot,
      locale: 'zh-CN',
      initialProject: 'repo:/home/me/alpha',
    })
    try {
      await requests.resolve({
        ok: true,
        snapshot: snapshotOf({ ok: true, value: enabledStatus }, { ok: false, code: 'refused' }),
      })
      const container = page.container
      expect(container.querySelector('[role="combobox"]')?.getAttribute('aria-label')).toBe(
        '项目筛选：alpha',
      )
      expect(container.querySelector('[data-observer-today]')).toBeNull()
      expect(container.querySelector('[data-observer-month]')).toBeNull()
      expect(container.querySelector('[data-observer-average]')).toBeNull()
      expect(container.textContent).not.toContain('¥2.20')
      expect(container.textContent).not.toContain('¥3.10')
      expect(noticeKinds(container)).toEqual(['usage'])
    } finally {
      await page.dispose()
    }
  })

  it('keeps another figure currency on a known day without calls', async () => {
    const usage = normalUsage()
    const usdUsage: ObserverUsage = {
      ...usage,
      today: { total: summary([usdAmount(1)], 2), history: summary([], 0) },
      month: summary([usdAmount(2)], 4),
      average: { amounts: [usdAmount(0.5)], days: 2, unknownDays: 0 },
      trend: [
        { day: '2026-12-15', today: false, known: true, amounts: [] },
        { day: '2026-12-16', today: false, known: true, amounts: [usdAmount(1)] },
        { day: '2026-12-17', today: true, known: true, amounts: [usdAmount(1)] },
      ],
    }
    const doc = await renderPage({
      t: translator('zh'),
      fetchSnapshot: unusedFetch,
      locale: 'zh-CN',
      initialSnapshot: snapshotOf(
        { ok: true, value: enabledStatus },
        { ok: true, value: usdUsage },
      ),
    })
    const zeroDay = doc.querySelector('[data-day="2026-12-15"]')?.textContent ?? ''
    expect(zeroDay).toContain('$0.00')
    expect(zeroDay).not.toContain('¥')
  })

  it('keeps old figures when only the status read fails', async () => {
    const requests = deferredFetch()
    const page = await mountPage({
      t: translator('zh'),
      fetchSnapshot: requests.fetchSnapshot,
      locale: 'zh-CN',
    })
    try {
      const container = page.container
      await requests.resolve({
        ok: true,
        snapshot: snapshotOf(
          { ok: true, value: enabledStatus },
          { ok: true, value: normalUsage() },
        ),
      })
      await clickRefresh(container)
      await requests.resolve({
        ok: true,
        snapshot: snapshotOf(
          { ok: false, code: 'unreachable' },
          { ok: true, value: normalUsage() },
          '2026-12-17T07:50:00.000Z',
        ),
      })
      expect(container.querySelector('[data-observer-today]')?.textContent).toBe('¥2.20')
      expect(container.querySelector('[data-observer-month]')?.textContent).toBe('¥3.10')
      expect(container.querySelector('[data-observer-updated]')?.textContent).toBe(
        '更新于 2026-12-17 15:33:32',
      )
      expect(container.querySelector('[data-observer-status]')?.dataset.state).toBe('error')
      expect(noticeKinds(container)).toEqual(['status', 'refresh'])
      expect(container.querySelector('[data-observer-details]')).not.toBeNull()
    } finally {
      await page.dispose()
    }
  })

  it('shows error notices without inventing figures on a first-open failure', async () => {
    const requests = deferredFetch()
    const page = await mountPage({
      t: translator('zh'),
      fetchSnapshot: requests.fetchSnapshot,
      locale: 'zh-CN',
    })
    try {
      const container = page.container
      await requests.resolve({
        ok: true,
        snapshot: snapshotOf(
          { ok: false, code: 'missing-endpoint' },
          { ok: false, code: 'missing-endpoint' },
        ),
      })
      expect(container.querySelector('[data-observer-today]')).toBeNull()
      expect(container.querySelector('[data-observer-average]')).toBeNull()
      expect(container.querySelector('[data-observer-month]')).toBeNull()
      expect(container.querySelector('[data-observer-trend]')).toBeNull()
      expect(container.querySelector('[data-observer-details]')).toBeNull()
      expect(container.querySelector('[data-observer-updated]')?.textContent).toBe('尚未成功更新')
      expect(container.querySelector('[data-observer-status]')?.dataset.state).toBe('error')
      expect(noticeKinds(container)).toEqual(['status', 'usage'])
      const pageText = container.textContent ?? ''
      expect(pageText).not.toContain('¥0.00')
      expect(pageText).not.toContain('运行中')
      const refresh = container.querySelector('[data-observer-refresh]')
      expect(refresh?.getAttribute('disabled')).toBeNull()
      expect(refresh?.textContent).toBe('刷新')

      await clickRefresh(container)
      expect(requests.calls()).toBe(2)
      await requests.resolve({
        ok: true,
        snapshot: snapshotOf(
          { ok: true, value: enabledStatus },
          { ok: true, value: normalUsage() },
        ),
      })
      expect(container.querySelector('[data-observer-today]')?.textContent).toBe('¥2.20')
      expect(container.querySelector('[data-observer-updated]')?.textContent).toBe(
        '更新于 2026-12-17 15:33:32',
      )
      expect(noticeList(container)).toEqual([])
    } finally {
      await page.dispose()
    }
  })
})
