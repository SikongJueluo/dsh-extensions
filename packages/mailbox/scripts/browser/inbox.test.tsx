import { messages, type InboxT } from '../../src/client/messages'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Inbox } from '../../src/client/Inbox'
import { excerpt } from '../../src/shared'
import { checkReading } from './reading.test'
import '../../../../.storybook/preview.css'
import '../../src/client/styles.css'

import type { Card } from '../../src/shared'

const examples: [Card['kind'], string, string][] = [
  ['approval', '整理项目文档', '需要写入项目目录，才能保存这次整理的文档。'],
  ['question', '周报排版', '要保留按项目分组的版本吗？也可以按日期排列。'],
  ['result', '修复移动端布局', '已修复窄屏下操作栏遮挡正文的问题。测试通过。详情见对话。'],
  ['result', '整理会议记录', '本周的三个决策和负责人已整理到会议纪要。'],
  ['question', '更新依赖', '是否保留旧版配置？'],
  ['result', '导出图片', '已导出浅色和深色两套图标。'],
  ['result', '合并测试报告', '全部通过。'],
  ['result', '检查超长内容', '长文本'.repeat(100)],
  ['approval', '同步项目文件', '需要访问输出目录。'],
  ['result', '回归测试', '测试通过。'],
]
const sample = examples.map(([kind, title, text], index) => ({
  id: String(index),
  sessionId: `session-${index}`,
  kind,
  title,
  preview: excerpt(text),
}))
const app = document.querySelector('#app')
const root = createRoot(app)
const delay = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
const buttons = () => [...app.querySelectorAll('button')]
function trigger() {
  const button = buttons().find((item) => item.hasAttribute('aria-expanded'))
  if (!button) throw new Error('Missing trigger')
  return button
}
const open = (card: Card) => buttons().find((item) => item.textContent.includes(card.title))
const dot = () => trigger().querySelector('.dsh-mailbox-dot')
const t: InboxT = (key, values = {}) =>
  messages[key].zh.replaceAll(/\{(\w+)\}/gu, (_, name: string) => String(values[name]))
let opened = ''
let dismissed = ''

function render(cards: Card[]) {
  flushSync(() =>
    root.render(
      <Inbox
        cards={cards}
        busy={null}
        error={null}
        t={t}
        onRetry={() => {
          throw new Error('unexpected retry')
        }}
        onOpen={(card: Card) => {
          opened = card.id
        }}
        onDismiss={(card: Card) => {
          dismissed = card.id
        }}
      />,
    ),
  )
}

function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label)
}

function checkCircle(element: Element) {
  const { width, height } = element.getBoundingClientRect()
  const style = getComputedStyle(element)
  const shape = style.getPropertyValue('corner-shape')
  const radius = style.borderRadius
  const round =
    !CSS.supports('corner-shape: superellipse(1.5)') ||
    shape === 'round' ||
    shape === 'superellipse(1)'
  check(
    width > 0 && width === height && round && radius === '50%',
    `Expected circle: ${width}x${height}, radius ${radius}, corner-shape ${shape}`,
  )
}

async function run() {
  if (new URLSearchParams(location.search).has('touch')) {
    check(innerWidth === 360, `Expected 360px, got ${innerWidth}`)
  }
  render([])
  await delay(80)
  check(trigger() && !dot(), 'Empty inbox')
  checkCircle(trigger())
  const rect = trigger().getBoundingClientRect()
  check(rect.top >= 0 && rect.top < 100 && rect.right > innerWidth - 100, 'Top right')
  scrollTo(0, 200)
  check(scrollY > 0 && trigger().getBoundingClientRect().top === rect.top, 'Fixed while scrolling')
  render(sample)
  await delay(400)
  const unread = dot()
  check(unread, 'Unread dot')
  checkCircle(unread)
  trigger().click()
  await delay(550)
  checkCircle(trigger())
  const first = open(sample[0])
  check(first && first.textContent.includes(sample[0].preview), 'First preview')
  const list = first.closest('.dsh-mailbox-list')
  check(list instanceof HTMLElement && list.scrollHeight > list.clientHeight, 'Scrollable list')
  const bounds = list.getBoundingClientRect()
  check(
    bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight,
    `Viewport bounds ${JSON.stringify(bounds.toJSON())} in ${innerWidth}x${innerHeight}`,
  )
  check(list.scrollWidth <= list.clientWidth, 'No horizontal overflow')
  check(open(sample[2])?.textContent.includes('测试通过。…'), 'Only two sentences')
  list.scrollTop = list.scrollHeight
  await delay(300)
  check(
    list.scrollTop > 0 && open(sample.at(-1))?.getBoundingClientRect().top < bounds.bottom,
    'Last card visible',
  )
  list.scrollTop = 0
  trigger().click()
  await delay(450)
  check(dot() && opened === '' && dismissed === '', 'Collapse preserves reminders')
  trigger().click()
  await delay(450)
  const dismiss = buttons()[buttons().indexOf(open(sample[0])) + 1]
  dismiss.click()
  await delay(200)
  check(dismissed === '0' && opened === '', 'Dismiss without opening')
  render(sample.slice(1))
  await delay(450)
  check(!open(sample[0]) && dot(), 'Other cards keep unread dot')
  open(sample[1])?.click()
  check(opened === '1' && dismissed === '0', 'Independent card click')
  render([])
  await delay(500)
  check(!dot(), 'Last removal clears dot')
}

if (window === window.parent && new URLSearchParams(location.search).has('touch')) {
  const viewport = document.createElement('iframe')
  viewport.width = '360'
  viewport.height = '640'
  viewport.src = location.href
  app.append(viewport)
} else {
  const status = window.parent.document.documentElement
  try {
    await run()
    await checkReading()
    status.dataset.check = 'passed'
  } catch (error) {
    status.dataset.failure = String(error)
  }
}
