/** @module reme/client/observer */

import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState } from 'react'
import { Alert, Badge, Button, Card, Root, Select, type SelectOption } from '@dsh-extensions/ui'
import type {
  ObserverAverage,
  ObserverFailureCode,
  ObserverSnapshot,
  ObserverSummary,
  ObserverTrendDay,
  ObserverUsage,
} from '../observer/contract'
import type { ObserverT } from './messages'
import type { FetchSnapshot, ObserverSnapshotResult } from './observer-api'
import {
  formatAmount,
  formatAmounts,
  formatCount,
  formatDay,
  formatModel,
  formatTimestamp,
  localDayOf,
  maxByCurrency,
  primaryCurrency,
  resolveLocale,
} from './observer-format'

const ALL_PROJECTS = '__all__'

const AMOUNT_SEPARATOR = ' · '

const VALUE_CLASS =
  'dshx:min-w-0 dshx:break-words dshx:text-lg dshx:font-semibold dshx:leading-7 dshx:tabular-nums dshx:text-fg'

const LABEL_CLASS = 'dshx:text-xs dshx:font-medium dshx:leading-[18px] dshx:text-fg-muted'

const SUB_CLASS =
  'dshx:min-w-0 dshx:break-words dshx:text-[11px] dshx:leading-4 dshx:text-fg-tertiary'

const NOTE_CLASS =
  'dshx:min-w-0 dshx:break-words dshx:text-[11px] dshx:leading-4 dshx:text-fg-muted'

const FIGURE_CARD_CLASS =
  'dshx:flex dshx:min-w-[min(190px,100%)] dshx:flex-1 dshx:flex-col dshx:gap-1.5 dshx:p-3.5'

interface AttemptFailure {
  readonly status?: ObserverFailureCode
  readonly usage?: ObserverFailureCode
}

interface PageState {
  readonly project: string | null
  readonly selectedLabel: string | null
  readonly snapshot: ObserverSnapshot | null
  readonly loadedProject: string | null
  readonly good: ObserverSnapshot | null
  readonly goodProject: string | null
  readonly pending: boolean
  readonly channelError: boolean
  readonly failure: AttemptFailure | null
}

type PageAction =
  | { readonly type: 'start'; readonly project: string | null; readonly label: string | null }
  | {
      readonly type: 'success'
      readonly project: string | null
      readonly snapshot: ObserverSnapshot
    }
  | { readonly type: 'failure' }

function failureOf(snapshot: ObserverSnapshot): AttemptFailure | null {
  const status = snapshot.status.ok ? undefined : snapshot.status.code
  const usage = snapshot.usage.ok ? undefined : snapshot.usage.code
  if (status === undefined && usage === undefined) return null
  return {
    ...(status === undefined ? {} : { status }),
    ...(usage === undefined ? {} : { usage }),
  }
}

function initialPageState(
  initialSnapshot: ObserverSnapshot | undefined,
  initialProject: string | null,
): PageState {
  const snapshot = initialSnapshot ?? null
  const failure = snapshot === null ? null : failureOf(snapshot)
  const good = failure === null ? snapshot : null
  return {
    project: initialProject,
    selectedLabel: null,
    snapshot,
    loadedProject: snapshot === null ? null : initialProject,
    good,
    goodProject: good === null ? null : initialProject,
    pending: snapshot === null,
    channelError: false,
    failure,
  }
}

function pageReducer(state: PageState, action: PageAction): PageState {
  switch (action.type) {
    case 'start': {
      const projectChanged = action.project !== state.project
      return {
        ...state,
        project: action.project,
        selectedLabel: action.label,
        pending: true,
        channelError: false,
        failure: projectChanged ? null : state.failure,
      }
    }
    case 'success': {
      const failure = failureOf(action.snapshot)
      if (failure === null) {
        return {
          project: action.project,
          selectedLabel: state.selectedLabel,
          snapshot: action.snapshot,
          loadedProject: action.project,
          good: action.snapshot,
          goodProject: action.project,
          pending: false,
          channelError: false,
          failure: null,
        }
      }
      return {
        ...state,
        project: action.project,
        snapshot: action.snapshot,
        loadedProject: action.project,
        pending: false,
        channelError: false,
        failure,
      }
    }
    case 'failure':
      return { ...state, pending: false, channelError: true }
    default:
      return state
  }
}

function documentLocale(): string {
  if (typeof document === 'undefined') return 'en'
  const html: { readonly lang?: string } | undefined = document.documentElement
  return resolveLocale(html?.lang)
}

function failureText(code: ObserverFailureCode, t: ObserverT): string {
  switch (code) {
    case 'missing-endpoint':
      return t('failMissing')
    case 'unreachable':
      return t('failUnreachable')
    case 'refused':
      return t('failRefused')
    case 'malformed':
      return t('failMalformed')
    default:
      return t('failMalformed')
  }
}

function summaryIncomplete(summary: ObserverSummary): boolean {
  return !summary.complete || summary.tokens.callsWithoutUsage > 0
}

function summaryNotes(summary: ObserverSummary, t: ObserverT): string[] {
  if (!summaryIncomplete(summary)) return []
  const notes: string[] = []
  if (summary.tokens.callsWithoutUsage > 0 || summary.unpricedModels.length === 0) {
    notes.push(t('incompleteNote'))
  }
  if (summary.unpricedModels.length > 0) {
    notes.push(t('unpriced', { models: summary.unpricedModels.join(', ') }))
  }
  return notes
}

function summaryValue(summary: ObserverSummary, t: ObserverT, locale: string): string {
  if (summary.calls === 0) return t('noCalls')
  if (summary.amounts === null || summary.amounts.length === 0) return t('unknownAmount')
  return formatAmounts(summary.amounts, locale, AMOUNT_SEPARATOR)
}

function historyValue(summary: ObserverSummary, t: ObserverT, locale: string): string {
  if (summary.amounts === null || summary.amounts.length === 0) return t('unknownAmount')
  return formatAmounts(summary.amounts, locale, AMOUNT_SEPARATOR)
}

function averageValue(
  average: ObserverAverage,
  locale: string,
  fallbackCurrency: string | undefined,
): string {
  if (average.amounts.length === 0) return formatAmount(fallbackCurrency ?? '', 0, locale)
  return formatAmounts(average.amounts, locale, AMOUNT_SEPARATOR)
}

function SummaryMarks({
  summary,
  t,
}: {
  readonly summary: ObserverSummary
  readonly t: ObserverT
}) {
  if (!summaryIncomplete(summary)) return null
  return (
    <div className="dshx:flex dshx:min-w-0 dshx:flex-col dshx:gap-1">
      <div className="dshx:flex dshx:flex-wrap dshx:items-center dshx:gap-1.5">
        <Badge variant="warn">{t('incomplete')}</Badge>
      </div>
      {summaryNotes(summary, t).map((note) => (
        <span key={note} className={NOTE_CLASS}>
          {note}
        </span>
      ))}
    </div>
  )
}

type StatusState = 'enabled' | 'disabled' | 'unconfigured' | 'error'

interface StatusFact {
  readonly key: string
  readonly text: string
  readonly title?: string
}

interface StatusView {
  readonly state: StatusState
  readonly badgeText: string
  readonly badgeVariant: 'success' | 'warn' | 'neutral' | 'danger'
  readonly facts: readonly StatusFact[]
  readonly notice?: string
  readonly noticeOnBadge: boolean
}

function statusViewOf(
  status: ObserverSnapshot['status'],
  timeZone: string,
  locale: string,
  t: ObserverT,
): StatusView {
  if (!status.ok) {
    return {
      state: 'error',
      badgeText: t('loadFailed'),
      badgeVariant: 'danger',
      facts: [],
      notice: failureText(status.code, t),
      noticeOnBadge: false,
    }
  }
  const value = status.value
  const state: StatusState = !value.configured
    ? 'unconfigured'
    : !value.enabled
      ? 'disabled'
      : 'enabled'
  const badgeText =
    state === 'unconfigured'
      ? t('statusUnconfigured')
      : state === 'disabled'
        ? t('statusDisabled')
        : t('statusEnabled')
  const badgeVariant =
    state === 'enabled' ? 'success' : state === 'unconfigured' ? 'warn' : 'neutral'
  const facts: StatusFact[] = []
  const model = formatModel(value.model)
  if (model !== null) facts.push({ key: 'model', text: t('statusModel', { model }) })
  if (value.startedAt !== null) {
    const day = localDayOf(value.startedAt, timeZone)
    if (day !== undefined) {
      facts.push({
        key: 'started',
        text: t('statusStarted', { date: formatDay(day, locale) }),
        title: day,
      })
    }
  }
  facts.push(
    { key: 'pending', text: t('statusPending', { count: formatCount(value.pendingEvents) }) },
    { key: 'unowned', text: t('statusUnowned', { count: formatCount(value.unownedEvents) }) },
    {
      key: 'processed',
      text: t('statusProcessed', { count: formatCount(value.processedEvents) }),
    },
    { key: 'episodes', text: t('statusEpisodes', { count: formatCount(value.episodes) }) },
    { key: 'blocked', text: t('statusBlocked', { count: formatCount(value.blockedBatches) }) },
  )
  return {
    state,
    badgeText,
    badgeVariant,
    facts,
    notice: state === 'enabled' ? undefined : badgeText,
    noticeOnBadge: state !== 'enabled',
  }
}

function StatusStrip({
  status,
  timeZone,
  locale,
  t,
}: {
  readonly status: ObserverSnapshot['status']
  readonly timeZone: string
  readonly locale: string
  readonly t: ObserverT
}) {
  const view = statusViewOf(status, timeZone, locale, t)
  const noticeOnBadge = view.notice !== undefined && view.noticeOnBadge
  return (
    <Card
      data-observer-status=""
      data-state={view.state}
      className="dshx:flex dshx:min-w-0 dshx:flex-col dshx:gap-2 dshx:p-3.5"
    >
      <div className="dshx:flex dshx:min-w-0 dshx:flex-wrap dshx:items-center dshx:gap-x-2 dshx:gap-y-1">
        <Badge
          variant={view.badgeVariant}
          data-observer-notice={noticeOnBadge ? '' : undefined}
          data-kind={noticeOnBadge ? 'status' : undefined}
        >
          {view.badgeText}
        </Badge>
        {view.facts.length > 0 ? (
          <p className="dshx:flex dshx:min-w-0 dshx:flex-wrap dshx:items-baseline dshx:gap-x-2 dshx:gap-y-0.5 dshx:text-xs dshx:leading-[18px] dshx:text-fg-secondary">
            {view.facts.map((fact, index) => (
              <span
                key={fact.key}
                title={fact.title}
                className="dshx:inline-flex dshx:min-w-0 dshx:items-baseline dshx:gap-1.5 dshx:whitespace-nowrap"
              >
                {index > 0 ? (
                  <span aria-hidden="true" className="dshx:text-fg-dimmed">
                    ·
                  </span>
                ) : null}
                <span className="dshx:min-w-0 dshx:break-words">{fact.text}</span>
              </span>
            ))}
          </p>
        ) : null}
      </div>
      {view.notice !== undefined && !view.noticeOnBadge ? (
        <Alert variant="error" data-observer-notice="" data-kind="status">
          {view.notice}
        </Alert>
      ) : null}
    </Card>
  )
}

function TrendBar({
  currency,
  total,
  maxima,
  locale,
}: {
  readonly currency: string
  readonly total: number
  readonly maxima: ReadonlyMap<string, number>
  readonly locale: string
}) {
  const top = maxima.get(currency.trim().toUpperCase()) ?? 0
  const width = top > 0 && total > 0 ? Math.min(100, (total / top) * 100) : 0
  return (
    <div className="dshx:flex dshx:min-w-0 dshx:items-center dshx:gap-2">
      <div
        aria-hidden="true"
        className="dshx:h-2 dshx:min-w-[24px] dshx:flex-1 dshx:overflow-hidden dshx:rounded-full dshx:bg-surface-2"
      >
        <div
          className="dshx:h-full dshx:rounded-full dshx:bg-brand"
          style={{ width: `${width}%` }}
        />
      </div>
      <span
        title={currency}
        className="dshx:min-w-0 dshx:break-words dshx:text-right dshx:text-xs dshx:leading-[18px] dshx:tabular-nums dshx:text-fg-secondary"
      >
        {formatAmount(currency, total, locale)}
      </span>
    </div>
  )
}

function TrendRow({
  day,
  maxima,
  locale,
  t,
  fallbackCurrency,
}: {
  readonly day: ObserverTrendDay
  readonly maxima: ReadonlyMap<string, number>
  readonly locale: string
  readonly t: ObserverT
  readonly fallbackCurrency: string | undefined
}) {
  const known = day.known && day.amounts !== null
  const amounts = known && day.amounts !== null ? day.amounts : []
  return (
    <div
      data-observer-day=""
      data-day={day.day}
      data-known={known ? 'true' : 'false'}
      data-today={day.today ? 'true' : undefined}
      className="dshx:grid dshx:min-w-0 dshx:grid-cols-[84px_minmax(0,1fr)] dshx:items-center dshx:gap-x-3 dshx:gap-y-1 dshx:border-b dshx:border-border dshx:py-2 dshx:last:border-b-0"
    >
      <div className="dshx:flex dshx:min-w-0 dshx:flex-col">
        <span
          title={day.day}
          className="dshx:min-w-0 dshx:break-words dshx:text-xs dshx:font-medium dshx:leading-[18px] dshx:text-fg-secondary"
        >
          {formatDay(day.day, locale)}
        </span>
        {day.today ? (
          <span className="dshx:min-w-0 dshx:break-words dshx:text-[11px] dshx:leading-4 dshx:text-fg-muted">
            {t('trendToday')}
          </span>
        ) : null}
      </div>
      <div className="dshx:flex dshx:min-w-0 dshx:flex-col dshx:gap-1">
        {known ? (
          amounts.length > 0 ? (
            amounts.map((amount) => (
              <TrendBar
                key={amount.currency}
                currency={amount.currency}
                total={amount.total}
                maxima={maxima}
                locale={locale}
              />
            ))
          ) : (
            <TrendBar
              key="zero"
              currency={fallbackCurrency ?? ''}
              total={0}
              maxima={maxima}
              locale={locale}
            />
          )
        ) : (
          <div className="dshx:flex dshx:min-w-0 dshx:items-center dshx:gap-2">
            <div
              aria-hidden="true"
              className="dshx:h-2 dshx:min-w-[24px] dshx:flex-1 dshx:rounded-full dshx:border dshx:border-dashed dshx:border-border-strong"
            />
            <span className="dshx:min-w-0 dshx:break-words dshx:text-right dshx:text-xs dshx:leading-[18px] dshx:text-fg-muted">
              {t('unknownDay')}
            </span>
          </div>
        )}
      </div>
    </div>
  )
}

function TrendSection({
  trend,
  t,
  locale,
  fallbackCurrency,
}: {
  readonly trend: readonly ObserverTrendDay[]
  readonly t: ObserverT
  readonly locale: string
  readonly fallbackCurrency: string | undefined
}) {
  const maxima = useMemo(() => maxByCurrency(trend), [trend])
  const ordered = useMemo(
    () => [...trend.filter((day) => !day.today), ...trend.filter((day) => day.today)],
    [trend],
  )
  return (
    <section data-observer-trend="" className="dshx:flex dshx:min-w-0 dshx:flex-col dshx:gap-2">
      <h3 className="dshx:text-sm dshx:font-semibold dshx:leading-5 dshx:text-fg">{t('trend')}</h3>
      <Card className="dshx:flex dshx:min-w-0 dshx:flex-col dshx:px-3.5 dshx:py-0">
        {ordered.map((day) => (
          <TrendRow
            key={day.day}
            day={day}
            maxima={maxima}
            locale={locale}
            t={t}
            fallbackCurrency={fallbackCurrency}
          />
        ))}
      </Card>
    </section>
  )
}

function TokenItem({ label, value }: { readonly label: string; readonly value: number }) {
  return (
    <div className="dshx:flex dshx:min-w-0 dshx:flex-col">
      <dt className="dshx:text-[11px] dshx:leading-4 dshx:text-fg-muted">{label}</dt>
      <dd className="dshx:m-0 dshx:min-w-0 dshx:break-words dshx:text-xs dshx:leading-[18px] dshx:tabular-nums dshx:text-fg-secondary">
        {formatCount(value)}
      </dd>
    </div>
  )
}

function DetailBlock({
  heading,
  figureLabel,
  summary,
  t,
  locale,
}: {
  readonly heading: string
  readonly figureLabel: string
  readonly summary: ObserverSummary
  readonly t: ObserverT
  readonly locale: string
}) {
  const incomplete = summaryIncomplete(summary)
  const notes = summaryNotes(summary, t)
  return (
    <Card className="dshx:flex dshx:min-w-0 dshx:flex-col dshx:gap-2 dshx:p-3.5">
      <div className="dshx:flex dshx:min-w-0 dshx:flex-wrap dshx:items-center dshx:justify-between dshx:gap-2">
        <h4 className="dshx:text-sm dshx:font-semibold dshx:leading-5 dshx:text-fg">{heading}</h4>
        {incomplete ? <Badge variant="warn">{t('incomplete')}</Badge> : null}
      </div>
      <div className="dshx:flex dshx:min-w-0 dshx:flex-wrap dshx:items-baseline dshx:gap-x-2 dshx:gap-y-0.5">
        <span className={LABEL_CLASS}>{figureLabel}</span>
        <span className="dshx:min-w-0 dshx:break-words dshx:text-sm dshx:font-medium dshx:tabular-nums dshx:text-fg">
          {summaryValue(summary, t, locale)}
        </span>
      </div>
      <div className="dshx:flex dshx:min-w-0 dshx:flex-col dshx:gap-1">
        <span className="dshx:text-[11px] dshx:font-medium dshx:leading-4 dshx:text-fg-muted">
          {t('tokens')}
        </span>
        <dl className="dshx:m-0 dshx:grid dshx:grid-cols-[repeat(2,minmax(0,1fr))] dshx:gap-x-4 dshx:gap-y-1 dshx:max-[420px]:grid-cols-1">
          <TokenItem label={t('tokensInput')} value={summary.tokens.input} />
          <TokenItem label={t('tokensOutput')} value={summary.tokens.output} />
          <TokenItem label={t('tokensCacheRead')} value={summary.tokens.cacheInput} />
          <TokenItem label={t('tokensCacheWrite')} value={summary.tokens.cacheCreationInput} />
        </dl>
      </div>
      <div className="dshx:flex dshx:min-w-0 dshx:flex-wrap dshx:items-center dshx:gap-x-3 dshx:gap-y-1 dshx:text-xs dshx:leading-[18px] dshx:text-fg-secondary">
        <span>{t('calls', { count: formatCount(summary.calls) })}</span>
        <span>{t('failures', { count: formatCount(summary.failures) })}</span>
        <span>{t('retries', { count: formatCount(summary.retries) })}</span>
      </div>
      <div className="dshx:flex dshx:min-w-0 dshx:flex-wrap dshx:items-center dshx:gap-x-3 dshx:gap-y-1 dshx:text-[11px] dshx:leading-4 dshx:text-fg-muted">
        <span>{t('callsWithUsage', { count: formatCount(summary.tokens.callsWithUsage) })}</span>
        <span>
          {t('callsWithoutUsage', { count: formatCount(summary.tokens.callsWithoutUsage) })}
        </span>
      </div>
      {notes.length > 0 ? (
        <div className="dshx:flex dshx:min-w-0 dshx:flex-col dshx:gap-1">
          {notes.map((note) => (
            <span key={note} className={NOTE_CLASS}>
              {note}
            </span>
          ))}
        </div>
      ) : null}
    </Card>
  )
}

function DetailsSection({
  usage,
  t,
  locale,
  open,
  onToggle,
}: {
  readonly usage: ObserverUsage
  readonly t: ObserverT
  readonly locale: string
  readonly open: boolean
  readonly onToggle: () => void
}) {
  const detailsId = useId().replaceAll(':', '')
  return (
    <section className="dshx:flex dshx:min-w-0 dshx:flex-col dshx:gap-2">
      <div className="dshx:flex dshx:min-w-0 dshx:flex-wrap dshx:items-center dshx:gap-2">
        <Button
          data-observer-details=""
          variant="secondary"
          size="sm"
          aria-expanded={open}
          aria-controls={open ? `dsh-reme-details-${detailsId}` : undefined}
          onClick={onToggle}
        >
          {t('details')}
        </Button>
      </div>
      {open ? (
        <div
          id={`dsh-reme-details-${detailsId}`}
          data-observer-details-panel=""
          className="dshx:flex dshx:min-w-0 dshx:flex-col dshx:gap-3"
        >
          <DetailBlock
            heading={t('detailsToday')}
            figureLabel={t('today')}
            summary={usage.today.total}
            t={t}
            locale={locale}
          />
          <DetailBlock
            heading={t('detailsMonth')}
            figureLabel={t('month')}
            summary={usage.month}
            t={t}
            locale={locale}
          />
        </div>
      ) : null}
    </section>
  )
}

function UsageSection({
  snapshot,
  t,
  locale,
}: {
  readonly snapshot: ObserverSnapshot
  readonly t: ObserverT
  readonly locale: string
}) {
  const [detailsOpen, setDetailsOpen] = useState(false)
  const usageResult = snapshot.usage
  if (!usageResult.ok) {
    return (
      <Alert variant="error" data-observer-notice="" data-kind="usage">
        {failureText(usageResult.code, t)}
      </Alert>
    )
  }
  const usage = usageResult.value
  const average = usage.average
  const fallbackCurrency = primaryCurrency([
    usage.today.total.amounts,
    usage.month.amounts,
    ...usage.trend.map((day) => day.amounts),
  ])
  return (
    <div className="dshx:flex dshx:min-w-0 dshx:flex-col dshx:gap-4">
      <div className="dshx:flex dshx:min-w-0 dshx:flex-wrap dshx:gap-3">
        <Card className={FIGURE_CARD_CLASS}>
          <span className={LABEL_CLASS}>{t('today')}</span>
          <span data-observer-today="" className={VALUE_CLASS}>
            {summaryValue(usage.today.total, t, locale)}
          </span>
          {usage.today.history.calls > 0 ? (
            <span data-observer-today-history="" className={SUB_CLASS}>
              {t('historyPart', {
                amount: historyValue(usage.today.history, t, locale),
              })}
            </span>
          ) : null}
          <SummaryMarks summary={usage.today.total} t={t} />
        </Card>
        <Card className={FIGURE_CARD_CLASS}>
          <span className={LABEL_CLASS}>{t('average')}</span>
          {average === null ? (
            <span className={VALUE_CLASS}>{t('noCompleteDay')}</span>
          ) : (
            <>
              <span
                data-observer-average=""
                data-days={String(average.days)}
                data-unknown-days={String(average.unknownDays)}
                className={VALUE_CLASS}
              >
                {averageValue(average, locale, fallbackCurrency)}
              </span>
              <div className="dshx:flex dshx:min-w-0 dshx:flex-wrap dshx:items-center dshx:gap-1.5">
                <span className={SUB_CLASS}>{t('averageDays', { days: average.days })}</span>
                {average.unknownDays > 0 ? <Badge variant="warn">{t('incomplete')}</Badge> : null}
              </div>
              {average.unknownDays > 0 ? (
                <span className={NOTE_CLASS}>
                  {t('averageMissing', { days: average.unknownDays })}
                </span>
              ) : null}
            </>
          )}
        </Card>
        <Card className={FIGURE_CARD_CLASS}>
          <span className={LABEL_CLASS}>{t('month')}</span>
          <span data-observer-month="" className={VALUE_CLASS}>
            {summaryValue(usage.month, t, locale)}
          </span>
          <SummaryMarks summary={usage.month} t={t} />
        </Card>
      </div>
      <TrendSection trend={usage.trend} t={t} locale={locale} fallbackCurrency={fallbackCurrency} />
      <DetailsSection
        usage={usage}
        t={t}
        locale={locale}
        open={detailsOpen}
        onToggle={() => {
          setDetailsOpen((value) => !value)
        }}
      />
    </div>
  )
}

function selectedProjectLabel(
  t: ObserverT,
  state: PageState,
  options: readonly SelectOption[],
): string {
  const selected = options.find((option) => option.value === (state.project ?? ALL_PROJECTS))?.label
  if (typeof selected === 'string') return selected
  return state.project ?? t('allProjects')
}

/** Props injected by the Host tab plus optional settled state for server rendering and previews. */
export interface ObserverPageProps {
  readonly t: ObserverT
  readonly fetchSnapshot: FetchSnapshot
  readonly initialSnapshot?: ObserverSnapshot
  readonly initialProject?: string | null
  readonly locale?: string
}

/** Read-only page showing Observer availability, today's estimated cost, and the daily trend. */
export function ObserverPage({
  t,
  fetchSnapshot,
  initialSnapshot,
  initialProject,
  locale,
}: ObserverPageProps) {
  const [state, dispatch] = useReducer(
    pageReducer,
    initialPageState(initialSnapshot, initialProject ?? null),
  )
  const intlLocale = locale ?? documentLocale()
  const fetchRef = useRef(fetchSnapshot)
  const initialProjectRef = useRef(initialProject ?? null)
  const mountedRef = useRef(false)
  const generationRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    fetchRef.current = fetchSnapshot
  }, [fetchSnapshot])

  const load = useCallback((nextProject: string | null, label: string | null): void => {
    generationRef.current += 1
    const requestGeneration = generationRef.current
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    dispatch({ type: 'start', project: nextProject, label })
    const finish = (result: ObserverSnapshotResult): void => {
      if (!mountedRef.current || requestGeneration !== generationRef.current) return
      if (result.ok) dispatch({ type: 'success', project: nextProject, snapshot: result.snapshot })
      else dispatch({ type: 'failure' })
    }
    void fetchRef.current(nextProject, { signal: controller.signal }).then(finish, () => {
      finish({ ok: false, code: 'network', message: 'request failed' })
    })
  }, [])

  useEffect(() => {
    mountedRef.current = true
    load(initialProjectRef.current, null)
    return () => {
      mountedRef.current = false
      generationRef.current += 1
      abortRef.current?.abort()
    }
  }, [load])

  const projectHostRef = useCallback((node: HTMLDivElement | null) => {
    if (node === null) return
    const trigger = node.querySelector<HTMLElement>('[role="combobox"]')
    if (trigger !== null) trigger.dataset.observerProject = ''
    if (node.dataset.observerProject !== undefined) delete node.dataset.observerProject
  }, [])

  const pageHostRef = useCallback((node: HTMLDivElement | null) => {
    if (node === null) return
    if (node.parentElement !== null) node.parentElement.dataset.observerPage = ''
    if (node.dataset.observerPage !== undefined) delete node.dataset.observerPage
  }, [])

  const projectOptions = useMemo<SelectOption[]>(() => {
    const options: SelectOption[] = [{ value: ALL_PROJECTS, label: t('allProjects') }]
    const projects = state.snapshot?.projects ?? []
    for (const project of projects) {
      options.push({ value: project.key, label: project.label })
    }
    if (state.project !== null && !projects.some((project) => project.key === state.project)) {
      options.push({ value: state.project, label: state.selectedLabel ?? state.project })
    }
    return options
  }, [state.snapshot, state.project, state.selectedLabel, t])

  const changeProject = (value: string): void => {
    const next = value === ALL_PROJECTS ? null : value
    if (next === state.project) return
    const label = projectOptions.find((option) => option.value === value)?.label
    load(next, typeof label === 'string' ? label : null)
  }

  const snapshot = state.snapshot
  const attemptMatches = snapshot !== null && state.loadedProject === state.project
  const currentSuccess =
    attemptMatches && snapshot !== null && snapshot.status.ok && snapshot.usage.ok
  const displayGood = !currentSuccess && state.good !== null && state.goodProject === state.project
  const usageSnapshot = displayGood ? state.good : attemptMatches ? snapshot : null
  const good = state.good
  const failure = state.failure
  const updatedText =
    good === null
      ? t('notUpdated')
      : t('updatedAt', { time: formatTimestamp(good.asOf, good.timeZone) })
  const staleTime = good === null ? null : formatTimestamp(good.asOf, good.timeZone)
  const refreshNotice = state.channelError
    ? good === null
      ? t('loadFailed')
      : t('refreshFailed', { time: staleTime ?? '' })
    : failure !== null && good !== null
      ? t('refreshFailed', { time: staleTime ?? '' })
      : undefined
  const usageNotice =
    displayGood && failure?.usage !== undefined ? failureText(failure.usage, t) : undefined

  return (
    <Root className="dshx:max-w-[min(760px,100vw)] dshx:w-full dshx:min-w-0">
      <div
        ref={pageHostRef}
        data-observer-page=""
        className="dshx:flex dshx:min-w-0 dshx:w-full dshx:flex-col dshx:gap-4"
      >
        <header className="dshx:flex dshx:min-w-0 dshx:flex-col dshx:gap-2">
          <div className="dshx:flex dshx:min-w-0 dshx:flex-wrap dshx:items-baseline dshx:justify-between dshx:gap-x-3 dshx:gap-y-1">
            <h2
              data-observer-title=""
              className="dshx:min-w-0 dshx:break-words dshx:text-base dshx:font-semibold dshx:leading-6 dshx:text-fg"
            >
              {t('pageTitle')}
            </h2>
            <span
              data-observer-updated=""
              className="dshx:min-w-0 dshx:break-words dshx:text-xs dshx:leading-[18px] dshx:text-fg-muted"
            >
              {updatedText}
            </span>
          </div>
          <p className="dshx:min-w-0 dshx:break-words dshx:text-sm dshx:leading-5 dshx:text-fg-muted">
            {t('intro')}
          </p>
          <div className="dshx:flex dshx:min-w-0 dshx:flex-wrap dshx:items-center dshx:gap-2">
            <div
              ref={projectHostRef}
              data-observer-project=""
              className="dshx:min-w-0 dshx:w-[min(220px,100%)]"
            >
              <Select
                value={state.project ?? ALL_PROJECTS}
                onValueChange={changeProject}
                options={projectOptions}
                aria-label={t('filterByProjectValue', {
                  value: selectedProjectLabel(t, state, projectOptions),
                })}
              />
            </div>
            <Button
              data-observer-refresh=""
              variant="secondary"
              size="sm"
              disabled={state.pending}
              onClick={() => {
                load(state.project, state.selectedLabel)
              }}
            >
              {state.pending ? t('refreshing') : t('refresh')}
            </Button>
          </div>
        </header>
        {snapshot !== null ? (
          <StatusStrip
            status={snapshot.status}
            timeZone={snapshot.timeZone}
            locale={intlLocale}
            t={t}
          />
        ) : null}
        {refreshNotice !== undefined ? (
          <Alert variant="error" data-observer-notice="" data-kind="refresh">
            {refreshNotice}
          </Alert>
        ) : null}
        {usageNotice !== undefined ? (
          <Alert variant="error" data-observer-notice="" data-kind="usage">
            {usageNotice}
          </Alert>
        ) : null}
        {usageSnapshot !== null ? (
          <UsageSection snapshot={usageSnapshot} t={t} locale={intlLocale} />
        ) : state.pending ? (
          <Card className="dshx:flex dshx:min-w-0 dshx:items-center dshx:gap-2 dshx:p-3.5 dshx:text-xs dshx:leading-[18px] dshx:text-fg-muted">
            <span>{t('refreshing')}</span>
          </Card>
        ) : null}
      </div>
    </Root>
  )
}
