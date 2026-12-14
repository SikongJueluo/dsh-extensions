/**
 * Storybook fixtures for the handoff card, one story per page a handoff can show.
 * @module dsh-handoff/client/picker.stories
 */
import { useEffect } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Root } from '@dsh-extensions/ui'
import { testHandles } from './index'

const Picker = testHandles.Picker
type PickerProps = React.ComponentProps<typeof Picker>
type View = 'summary' | 'model' | 'effort' | 'delivery' | 'delivery-picker' | 'new-workspace'

const CATALOG = {
  groups: [
    {
      id: 'acp-antigravity',
      name: 'Antigravity',
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'claude-opus-5', name: 'Claude Opus 5' },
      ],
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        { id: 'chat', name: 'Chat' },
        {
          id: 'reasoner',
          name: 'Reasoner',
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
            defaultEffort: 'low',
          },
        },
      ],
    },
  ],
}

const OPERATIONS: PickerProps['operations'] = {
  pending: () => Promise.resolve({ requests: [] }),
  choose: () => Promise.resolve({ ok: true }),
  cancel: () => Promise.resolve({ ok: true }),
  workspaces: () => Promise.resolve({ ok: true, workspaces: [] }),
  createWorkspace: () =>
    Promise.resolve({
      ok: true,
      create: {
        git: false,
        baselines: [
          { label: '最近已提交层（@-）', from: '@-' },
          { label: '当前工作副本（@，含未提交）', from: '@' },
          { label: 'main', from: 'main' },
          { label: 'feat/handoff-v3', from: 'feat/handoff-v3' },
        ],
      },
    }),
  sessions: () =>
    Promise.resolve({
      ok: true,
      sessions: [
        {
          id: 'a1b2c3d4',
          title: 'handoff 交接卡片重做',
          updatedAt: 3,
          running: false,
          live: true,
          blank: false,
          cwd: '~/Projects/dsh-extensions',
        },
        {
          id: 'e5f6a7b8',
          title: 'acp-provider 登录排查',
          updatedAt: 2,
          running: true,
          live: true,
          blank: false,
          cwd: '~/Projects/acp-provider',
        },
        {
          id: 'f1e2d3c4',
          title: '上周的沙箱排查',
          updatedAt: 1,
          running: false,
          live: false,
          blank: false,
          cwd: '~/Projects/dsh-extensions',
        },
        {
          id: 'c9d0e1f2',
          title: '会话标题生成',
          updatedAt: 1,
          running: false,
          live: true,
          blank: true,
          cwd: '~/Projects/dsh-extensions',
        },
      ],
    }),
  models: () => Promise.resolve({ ok: true, ...CATALOG }),
}

const REQUEST: PickerProps['request'] = {
  id: 'story',
  task: 'rework the handoff card, briefs and execution shapes',
  inherited: { provider: 'deepseek', model: 'reasoner', reasoningEffort: 'high' },
  fallback: { provider: 'deepseek', model: 'chat' },
  defaultChoice: { kind: 'preset' },
  preset: {
    inherited: 'personal',
    options: [
      { id: 'personal', name: 'Personal' },
      {
        id: 'acp',
        name: 'ACP · Antigravity',
        description: 'external agent, owns its model routes',
        models: { allowProviders: ['acp-antigravity'] },
      },
    ],
    exclusiveProviders: { 'acp-antigravity': ['acp'] },
    default: { kind: 'preset', id: 'acp' },
  },
  review: { defaultRounds: 5 },
  agency: { team: true, goal: true },
  agencyOn: { team: true },
  origin: { id: 'origin', title: 'dsh-extensions', path: '~/Projects/dsh-extensions' },
  switchWorkspace: false,
  createWorkspace: true,
  deliveryAvailable: true,
}

function labelOf(button: Element): string {
  return button.textContent ?? ''
}

/** Drive the card to the requested page: the picker owns its section state, so the fixture clicks through it. */
function PickerView({ view }: { view: View }) {
  useEffect(() => {
    if (view === 'summary') return undefined
    const timer = window.setTimeout(() => {
      if (view === 'new-workspace') {
        const change = [...document.querySelectorAll('button')].filter((button) =>
          labelOf(button).includes('更改'),
        )[2]
        change?.click()
        window.setTimeout(() => {
          const origin = [...document.querySelectorAll('button')].find((button) =>
            labelOf(button).includes('原工作区'),
          )
          origin?.click()
          window.setTimeout(() => {
            const create = [...document.querySelectorAll('button')].find((button) =>
              labelOf(button).includes('新建工作区'),
            )
            create?.click()
          }, 120)
        }, 120)
        return
      }
      if (view === 'delivery' || view === 'delivery-picker') {
        const mode = document.querySelector('[aria-label="切换交接目标"]')
        if (mode instanceof HTMLElement) mode.click()
        if (view === 'delivery-picker') {
          window.setTimeout(() => {
            const open = [...document.querySelectorAll('button')].find((button) =>
              labelOf(button).includes('更改'),
            )
            open?.click()
          }, 120)
        }
        return
      }
      const pick = [...document.querySelectorAll('button')].find((button) =>
        labelOf(button).includes('更改'),
      )
      pick?.click()
      if (view !== 'effort') return
      window.setTimeout(() => {
        const model = [...document.querySelectorAll('button')].find((button) =>
          labelOf(button).includes('Reasoner'),
        )
        model?.click()
      }, 120)
    }, 120)
    return () => window.clearTimeout(timer)
  }, [view])

  return (
    <Root>
      <Picker request={REQUEST} operations={OPERATIONS} onSettled={() => {}} />
    </Root>
  )
}

const meta = {
  title: 'handoff/Picker',
  parameters: { layout: 'fullscreen' },
} satisfies Meta

export default meta
type Story = StoryObj

export const Summary: Story = { render: () => <PickerView view="summary" /> }
export const ModelPicker: Story = { render: () => <PickerView view="model" /> }
export const EffortPicker: Story = { render: () => <PickerView view="effort" /> }
export const Delivery: Story = { render: () => <PickerView view="delivery" /> }
export const DeliveryPicker: Story = { render: () => <PickerView view="delivery-picker" /> }
export const NewWorkspace: Story = { render: () => <PickerView view="new-workspace" /> }
