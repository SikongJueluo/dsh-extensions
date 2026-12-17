/** @module reme/client/observer.stories */

import { useMemo } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import type {
  ObserverAmount,
  ObserverProject,
  ObserverSnapshot,
  ObserverStatus,
  ObserverSummary,
  ObserverTokens,
  ObserverUsage,
} from '../observer/contract'
import { messages, type ObserverT } from './messages'
import { ObserverPage } from './observer'
import type { FetchSnapshot } from './observer-api'

const AS_OF = '2026-12-17T07:33:32.000Z'

const TIME_ZONE = 'Asia/Shanghai'

const PROJECTS: readonly ObserverProject[] = [
  { key: 'repo:/home/me/alpha', label: 'alpha' },
  { key: 'repo:/home/me/beta', label: 'beta' },
]

const ZERO_TOKENS: ObserverTokens = {
  input: 0,
  output: 0,
  cacheInput: 0,
  cacheCreationInput: 0,
  callsWithUsage: 0,
  callsWithoutUsage: 0,
}

function tokens(partial: Partial<ObserverTokens>): ObserverTokens {
  return { ...ZERO_TOKENS, ...partial }
}

function amount(
  currency: string,
  total: number,
  input = total * 0.6,
  output = total * 0.3,
  cacheRead = total * 0.05,
  cacheWrite = total * 0.05,
): ObserverAmount {
  return { currency, total, input, output, cacheRead, cacheWrite }
}

function summary(
  amounts: readonly ObserverAmount[] | null,
  calls: number,
  extra: Partial<Omit<ObserverSummary, 'amounts' | 'calls'>> = {},
): ObserverSummary {
  return {
    calls,
    successes: extra.successes ?? calls,
    failures: extra.failures ?? 0,
    retries: extra.retries ?? 0,
    tokens: extra.tokens ?? tokens({ callsWithUsage: calls }),
    amounts,
    complete: extra.complete ?? true,
    unpricedModels: extra.unpricedModels ?? [],
  }
}

const ENABLED_STATUS: ObserverStatus = {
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

const UNCONFIGURED_STATUS: ObserverStatus = {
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

const normalUsage: ObserverUsage = {
  today: {
    total: summary([amount('CNY', 2.2, 1.3, 0.66, 0.02, 0.22)], 4, {
      tokens: tokens({
        input: 58000,
        output: 12000,
        cacheInput: 3000,
        cacheCreationInput: 1000,
        callsWithUsage: 4,
      }),
    }),
    history: summary([amount('CNY', 2, 1.2, 0.6, 0, 0.2)], 1, {
      tokens: tokens({
        input: 50000,
        output: 10000,
        callsWithUsage: 1,
      }),
    }),
  },
  month: summary([amount('CNY', 3.1, 1.86, 0.93, 0.155, 0.155)], 8, {
    tokens: tokens({
      input: 96000,
      output: 24000,
      cacheInput: 6000,
      cacheCreationInput: 2000,
      callsWithUsage: 8,
    }),
  }),
  average: {
    amounts: [amount('CNY', 0.3, 0.18, 0.09, 0.015, 0.015)],
    days: 3,
    unknownDays: 0,
  },
  trend: [
    {
      day: '2026-12-14',
      today: false,
      known: true,
      amounts: [amount('CNY', 0.6, 0.36, 0.18, 0.03, 0.03)],
    },
    { day: '2026-12-15', today: false, known: true, amounts: [] },
    {
      day: '2026-12-16',
      today: false,
      known: true,
      amounts: [amount('CNY', 0.3, 0.18, 0.09, 0.015, 0.015)],
    },
    {
      day: '2026-12-17',
      today: true,
      known: true,
      amounts: [amount('CNY', 0.2, 0.1, 0.06, 0.02, 0.02)],
    },
  ],
}

const unconfiguredUsage: ObserverUsage = {
  today: {
    total: summary([amount('CNY', 0.1, 0.06, 0.03, 0.005, 0.005)], 1, {
      tokens: tokens({
        input: 1200,
        output: 400,
        cacheInput: 300,
        cacheCreationInput: 100,
        callsWithUsage: 1,
      }),
    }),
    history: summary([], 0),
  },
  month: summary([amount('CNY', 0.1, 0.06, 0.03, 0.005, 0.005)], 1, {
    tokens: tokens({
      input: 1200,
      output: 400,
      cacheInput: 300,
      cacheCreationInput: 100,
      callsWithUsage: 1,
    }),
  }),
  average: null,
  trend: [
    {
      day: '2026-12-17',
      today: true,
      known: true,
      amounts: [amount('CNY', 0.1, 0.06, 0.03, 0.005, 0.005)],
    },
  ],
}

const incompleteUsage: ObserverUsage = {
  today: {
    total: summary([amount('CNY', 2.2, 1.3, 0.66, 0.02, 0.22)], 4, {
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
    history: summary([amount('CNY', 2, 1.2, 0.6, 0, 0.2)], 1, {
      tokens: tokens({ input: 50000, output: 10000, callsWithUsage: 1 }),
    }),
  },
  month: summary([amount('CNY', 3.1, 1.86, 0.93, 0.155, 0.155)], 6, {
    tokens: tokens({
      input: 96000,
      output: 24000,
      cacheInput: 6000,
      cacheCreationInput: 2000,
      callsWithUsage: 6,
    }),
  }),
  average: {
    amounts: [amount('CNY', 0.45, 0.27, 0.135, 0.0225, 0.0225)],
    days: 2,
    unknownDays: 1,
  },
  trend: [
    {
      day: '2026-12-14',
      today: false,
      known: true,
      amounts: [amount('CNY', 0.6, 0.36, 0.18, 0.03, 0.03)],
    },
    { day: '2026-12-15', today: false, known: false, amounts: null },
    {
      day: '2026-12-16',
      today: false,
      known: true,
      amounts: [amount('CNY', 0.3, 0.18, 0.09, 0.015, 0.015)],
    },
    { day: '2026-12-17', today: true, known: false, amounts: null },
  ],
}

const multicurrencyUsage: ObserverUsage = {
  today: {
    total: summary(
      [amount('CNY', 2.2, 1.3, 0.66, 0.02, 0.22), amount('USD', 0.8, 0.48, 0.24, 0.04, 0.04)],
      3,
      {
        tokens: tokens({
          input: 61000,
          output: 13000,
          cacheInput: 3500,
          cacheCreationInput: 1100,
          callsWithUsage: 3,
        }),
      },
    ),
    history: summary(
      [amount('CNY', 2, 1.2, 0.6, 0, 0.2), amount('USD', 0.5, 0.3, 0.15, 0.025, 0.025)],
      1,
      { tokens: tokens({ input: 50000, output: 10000, callsWithUsage: 1 }) },
    ),
  },
  month: summary(
    [amount('CNY', 3.1, 1.86, 0.93, 0.155, 0.155), amount('USD', 1.2, 0.72, 0.36, 0.06, 0.06)],
    6,
    {
      tokens: tokens({
        input: 96000,
        output: 24000,
        cacheInput: 6000,
        cacheCreationInput: 2000,
        callsWithUsage: 6,
      }),
    },
  ),
  average: {
    amounts: [
      amount('CNY', 0.3, 0.18, 0.09, 0.015, 0.015),
      amount('USD', 0.15, 0.09, 0.045, 0.0075, 0.0075),
    ],
    days: 3,
    unknownDays: 0,
  },
  trend: [
    {
      day: '2026-12-14',
      today: false,
      known: true,
      amounts: [
        amount('CNY', 0.6, 0.36, 0.18, 0.03, 0.03),
        amount('USD', 0.2, 0.12, 0.06, 0.01, 0.01),
      ],
    },
    {
      day: '2026-12-15',
      today: false,
      known: true,
      amounts: [amount('USD', 0.15, 0.09, 0.045, 0.0075, 0.0075)],
    },
    {
      day: '2026-12-16',
      today: false,
      known: true,
      amounts: [
        amount('CNY', 0.3, 0.18, 0.09, 0.015, 0.015),
        amount('USD', 0.1, 0.06, 0.03, 0.005, 0.005),
      ],
    },
    {
      day: '2026-12-17',
      today: true,
      known: true,
      amounts: [
        amount('CNY', 0.2, 0.1, 0.06, 0.02, 0.02),
        amount('USD', 0.3, 0.18, 0.09, 0.015, 0.015),
      ],
    },
  ],
}

function snapshotOf(
  status: ObserverSnapshot['status'],
  usage: ObserverSnapshot['usage'],
  projects: readonly ObserverProject[] = PROJECTS,
): ObserverSnapshot {
  return { asOf: AS_OF, timeZone: TIME_ZONE, projects, status, usage }
}

const normalSnapshot = snapshotOf(
  { ok: true, value: ENABLED_STATUS },
  { ok: true, value: normalUsage },
)

const unconfiguredSnapshot = snapshotOf(
  { ok: true, value: UNCONFIGURED_STATUS },
  { ok: true, value: unconfiguredUsage },
)

const disabledSnapshot = snapshotOf(
  { ok: true, value: { ...ENABLED_STATUS, enabled: false } },
  { ok: true, value: normalUsage },
)

const missingSnapshot = snapshotOf(
  { ok: false, code: 'missing-endpoint' },
  { ok: false, code: 'missing-endpoint' },
)

const incompleteSnapshot = snapshotOf(
  { ok: true, value: ENABLED_STATUS },
  { ok: true, value: incompleteUsage },
)

const multicurrencySnapshot = snapshotOf(
  { ok: true, value: ENABLED_STATUS },
  { ok: true, value: multicurrencyUsage },
)

interface DemoProps {
  readonly language: 'en' | 'zh'
  readonly snapshot: ObserverSnapshot
}

function translator(language: DemoProps['language']): ObserverT {
  return (key, params) => {
    let text: string = messages[key][language]
    for (const [name, value] of Object.entries(params ?? {})) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
    return text
  }
}

function Demo({ language, snapshot }: DemoProps) {
  const t = translator(language)
  const fetchSnapshot = useMemo<FetchSnapshot>(
    () => async () => ({ ok: true, snapshot }),
    [snapshot],
  )
  return (
    <ObserverPage t={t} fetchSnapshot={fetchSnapshot} locale={language === 'zh' ? 'zh-CN' : 'en'} />
  )
}

const meta = {
  title: 'ReMe/ObserverPage',
  parameters: { layout: 'padded' },
  render: (args: DemoProps) => <Demo {...args} />,
  args: { language: 'en', snapshot: normalSnapshot },
} satisfies Meta<DemoProps>

export default meta

type Story = StoryObj<typeof meta>

export const Normal: Story = {}

export const Unconfigured: Story = {
  args: { snapshot: unconfiguredSnapshot },
}

export const Disabled: Story = {
  args: { snapshot: disabledSnapshot },
}

export const Missing: Story = {
  args: { snapshot: missingSnapshot },
}

export const Incomplete: Story = {
  args: { snapshot: incompleteSnapshot },
}

export const Multicurrency: Story = {
  args: { snapshot: multicurrencySnapshot },
}

export const Chinese: Story = {
  args: { language: 'zh' },
}
