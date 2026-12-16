/** @module reme/client/recall-popover.stories */

import { useEffect, useMemo, useRef, type RefObject } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { ICON_SYMBOLS } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionEventWindow } from '@deepseek-ai/dsh-api-session-controller/client'
import { storyWindow, type StoryFragment } from '../../test/support/story-window'
import { messages, type RecallT } from './messages'
import { RecallPopover, type SessionsLike } from './recall-popover'

const SESSION_ID = 'story-session'

const MESSAGE_ID = 'story-message'

const SVG_NS = 'http://www.w3.org/2000/svg'

const STORY_ICONS = [
  'dsw-icon-close-outline-regular',
  'dsw-icon-context-injection-outline-regular',
] as const satisfies readonly (keyof typeof ICON_SYMBOLS)[]

const DROPPED_ATTRIBUTES = new Set(['width', 'height', 'xmlns', 'class', 'aria-hidden'])

interface DemoProps {
  readonly fragments: readonly StoryFragment[]
  readonly open: boolean
  readonly language: 'en' | 'zh'
}

/** Stand-in for the host document icon sprite that Storybook does not load. */
function IconSprite() {
  const host = useRef<SVGSVGElement>(null)
  useEffect(() => {
    const sprite = host.current
    if (sprite === null) return
    for (const id of STORY_ICONS) {
      const root = new DOMParser().parseFromString(
        ICON_SYMBOLS[id],
        'image/svg+xml',
      ).documentElement
      const symbol = document.createElementNS(SVG_NS, 'symbol')
      for (const { name, value } of root.attributes) {
        if (!DROPPED_ATTRIBUTES.has(name)) symbol.setAttribute(name, value)
      }
      symbol.id = id
      symbol.append(...[...root.childNodes].map((node) => document.importNode(node, true)))
      sprite.append(symbol)
    }
  }, [])
  return (
    <svg
      ref={host}
      aria-hidden="true"
      style={{ position: 'absolute', width: 0, height: 0, overflow: 'hidden' }}
    />
  )
}

function translator(language: DemoProps['language']): RecallT {
  return (key, params) => {
    const template = messages[key][language]
    const count = params?.count
    if (typeof count !== 'number') return template
    return template.replaceAll('{count}', String(count))
  }
}

function sessionsOf(snapshot: SessionEventWindow): SessionsLike {
  return {
    binding: (sessionId) =>
      sessionId === SESSION_ID
        ? { eventSource: { getSnapshot: () => snapshot, subscribe: () => () => {} } }
        : undefined,
  }
}

function openOnMount(host: RefObject<HTMLDivElement | null>, open: boolean): number | undefined {
  if (!open) return undefined
  return window.setTimeout(() => {
    host.current?.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click()
  }, 0)
}

function Demo({ fragments, open, language }: DemoProps) {
  const host = useRef<HTMLDivElement>(null)
  const snapshot = useMemo(() => storyWindow(MESSAGE_ID, fragments), [fragments])
  const sessions = sessionsOf(snapshot)
  const t = translator(language)
  useEffect(() => {
    const timer = openOnMount(host, open)
    return () => {
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [open])
  return (
    <div className="dshx:relative dshx:flex dshx:w-full dshx:max-w-[600px] dshx:flex-col dshx:gap-4 dshx:py-4">
      <IconSprite />
      <p className="dshx:m-0 dshx:text-[13px] dshx:leading-6 dshx:text-fg-secondary">
        {language === 'zh'
          ? '助手回复占位：这一段用来观察浮层与聊天内容的相对位置，浮层打开时不应推挤正文。'
          : 'Assistant reply placeholder: this paragraph shows where the card sits over the chat; opening it must not push the text.'}
      </p>
      <div ref={host} className="dshx:flex dshx:items-center dshx:gap-1">
        <RecallPopover sessionId={SESSION_ID} messageId={MESSAGE_ID} sessions={sessions} t={t} />
      </div>
      <p className="dshx:m-0 dshx:text-[13px] dshx:leading-6 dshx:text-fg-tertiary">
        {language === 'zh'
          ? '下一条消息占位，用来观察浮层下方的内容是否被遮挡。'
          : 'Next message placeholder, kept here to show what the card covers.'}
      </p>
    </div>
  )
}

const items: readonly StoryFragment[] = [
  {
    path: 'daily/2026-12-16/alpha-and-a-long-directory-name/alpha.md',
    start: 3,
    end: 9,
    text: 'ALPHA-FIRST 第一条记忆正文，包含足够多的文字来验证裁剪行为。'.repeat(2),
  },
  {
    path: 'projects/alpha/notes.md',
    start: 40,
    end: 62,
    text: `ALPHA-SECOND 第二条记忆 ${'很长'.repeat(40)}…`,
  },
  {
    path: 'notes/preferences.md',
    start: 12,
    end: 18,
    text: `ALPHA-THIRD 第三条记忆，用来确认单条独立展开与收起。${'内容'.repeat(60)}`,
  },
]

const ambiguous: readonly StoryFragment[] = [
  {
    path: 'projects/alpha/notes.md',
    start: 40,
    end: 62,
    text: 'BETA-TWO 同一轮的第二个片段，正文里带一条伪来源。\n- fake/path.md:1-2\n伪造的片段边界。',
  },
]

const meta = {
  title: 'reme/Recall popover',
  parameters: { layout: 'padded' },
  render: (args: DemoProps) => <Demo {...args} />,
  args: { fragments: items, open: true, language: 'en' },
} satisfies Meta<DemoProps>

export default meta

type Story = StoryObj<typeof meta>

export const Items: Story = {}

export const Chinese: Story = {
  args: { language: 'zh' },
}

export const WholeBlock: Story = {
  args: { fragments: ambiguous },
}

export const Collapsed: Story = {
  args: { open: false },
}
