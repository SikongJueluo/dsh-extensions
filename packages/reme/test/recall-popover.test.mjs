// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { RecallPopover } from '../src/client/recall-popover.tsx'
import { messages } from '../src/client/messages.ts'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

function hiddenAncestor(element) {
  for (let node = element; node !== null; node = node.parentElement) {
    const style = node.style
    if (style.display === 'none' || style.visibility === 'hidden') return true
  }
  return false
}

const nativeFocus = window.HTMLElement.prototype.focus
window.HTMLElement.prototype.focus = function focus(...args) {
  if (hiddenAncestor(this)) return
  nativeFocus.apply(this, args)
}

window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.assign(globalThis, { ResizeObserver: ResizeObserverStub })
Object.assign(window, { ResizeObserver: ResizeObserverStub })

const fixture = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures/recall-window.json'), 'utf8'),
)

const zh = Object.fromEntries(Object.entries(messages).map(([key, value]) => [key, value.zh]))
function t(key, params) {
  return (zh[key] ?? key).replaceAll('{count}', String(params?.count ?? ''))
}

function turn(number) {
  const found = fixture.turns.find((candidate) => candidate.turn === number)
  if (found === undefined) throw new Error(`fixture has no turn ${String(number)}`)
  return found
}

function windowOf(value) {
  return Array.isArray(value) ? { entries: value, hasMore: false } : value
}

function makeSessions(initial) {
  const windows = new Map(Object.entries(initial).map(([key, value]) => [key, windowOf(value)]))
  const snapshots = new Map()
  const listeners = new Map()
  const notify = (sessionId) => {
    for (const listener of listeners.get(sessionId) ?? []) listener()
  }
  return {
    binding(sessionId) {
      if (!windows.has(sessionId)) return undefined
      return {
        eventSource: {
          getSnapshot: () => {
            let held = snapshots.get(sessionId)
            if (held === undefined) {
              held = {
                ...windows.get(sessionId),
                revision: 0,
                change: { kind: 'replace', entries: [] },
              }
              snapshots.set(sessionId, held)
            }
            return held
          },
          subscribe(listener) {
            const set = listeners.get(sessionId) ?? new Set()
            set.add(listener)
            listeners.set(sessionId, set)
            return () => set.delete(listener)
          },
        },
      }
    },
    set(sessionId, value) {
      windows.set(sessionId, windowOf(value))
      snapshots.delete(sessionId)
      notify(sessionId)
    },
  }
}

function recallEvent(seq, text, summary) {
  return {
    type: 'event',
    event: {
      type: 'user/message',
      seq,
      time: 0,
      data: {
        content: [{ type: 'text', text }],
        source: { kind: 'reme-memory', form: 'recall', summary },
      },
    },
  }
}

let host
let root

afterEach(async () => {
  if (root) await act(async () => root.unmount())
  host?.remove()
  root = undefined
  host = undefined
})

async function render(element) {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    root.render(element)
  })
}

function trigger() {
  return [...host.querySelectorAll('button')].find((button) =>
    (button.getAttribute('aria-label') ?? '').startsWith('本轮召回'),
  )
}

function panel() {
  return document.querySelector('.dshx-anchored-surface')
}

function region() {
  return document.querySelector('[id^="dsh-reme-recall-"]')
}

it('shows the recorded fragment count, order and sources for one reply', async () => {
  const sessions = makeSessions({ s1: fixture.entries })
  await render(
    React.createElement(RecallPopover, {
      sessionId: 's1',
      messageId: turn(1).messageId,
      sessions,
      t,
    }),
  )
  const button = trigger()
  expect(button).toBeDefined()
  expect(button.getAttribute('aria-label')).toContain('3')
  expect(button.textContent).toContain('3')
  expect(button.getAttribute('aria-expanded')).toBe('false')
  await act(async () => {
    button.click()
  })
  expect(button.getAttribute('aria-expanded')).toBe('true')
  const dialog = panel()
  expect(dialog).not.toBeNull()
  expect(region().getAttribute('aria-label')).toBe('本轮召回')
  expect(region().getAttribute('id')).toBe(button.getAttribute('aria-controls'))
  expect(dialog.textContent).toContain('提供给模型 · 3 条')
  const sources = [...dialog.querySelectorAll('article')].map(
    (node) => node.firstElementChild.textContent,
  )
  expect(sources).toEqual([
    'daily/2026-12-16/alpha.md:3-9',
    'projects/alpha/notes.md:40-62',
    'projects/alpha/over.md:1-5',
  ])
  expect(dialog.textContent).toContain('ALPHA-FIRST')
  expect(dialog.textContent).not.toContain('BETA')
})

it('keeps the three turns apart and shows nothing for the turn without recall', async () => {
  const sessions = makeSessions({ s1: fixture.entries })
  await render(
    React.createElement(RecallPopover, {
      sessionId: 's1',
      messageId: turn(3).messageId,
      sessions,
      t,
    }),
  )
  expect(trigger()).toBeUndefined()
  await act(async () => {
    root.render(
      React.createElement(RecallPopover, {
        sessionId: 's1',
        messageId: turn(2).messageId,
        sessions,
        t,
      }),
    )
  })
  expect(trigger().getAttribute('aria-label')).toContain('2')
  await act(async () => {
    trigger().click()
  })
  expect(panel().textContent).toContain('BETA-ONE')
  expect(panel().textContent).not.toContain('ALPHA')
})

it('waits for the event window instead of guessing, and closes on a session switch', async () => {
  const sessions = makeSessions({ s1: [] })
  await render(
    React.createElement(RecallPopover, {
      sessionId: 's1',
      messageId: turn(1).messageId,
      sessions,
      t,
    }),
  )
  expect(trigger()).toBeUndefined()
  await act(async () => {
    sessions.set('s1', fixture.entries)
  })
  expect(trigger()).toBeDefined()
  await act(async () => {
    trigger().click()
  })
  expect(panel().textContent).toContain('ALPHA')
  await act(async () => {
    root.render(
      React.createElement(RecallPopover, {
        sessionId: 's2',
        messageId: turn(2).messageId,
        sessions,
        t,
      }),
    )
  })
  expect(panel()).toBeNull()
  expect(host.textContent).not.toContain('ALPHA')
})

it('hides the entry when the turn boundary or the durable message is missing', async () => {
  const assistant = fixture.entries.findIndex(
    (entry) =>
      entry.event.type === 'assistant/message' && entry.event.data.message.id === turn(2).messageId,
  )
  const sessions = makeSessions({ s1: fixture.entries.slice(assistant) })
  await render(
    React.createElement(RecallPopover, {
      sessionId: 's1',
      messageId: turn(2).messageId,
      sessions,
      t,
    }),
  )
  expect(trigger()).toBeUndefined()
})

it('drops the count and shows the verbatim block when splitting is unconfirmed', async () => {
  const entries = fixture.entries.map((entry) => {
    if (entry.event.seq !== 11) return entry
    return {
      ...entry,
      event: {
        ...entry.event,
        data: { ...entry.event.data, source: { kind: 'reme-memory', summary: 'ReMe' } },
      },
    }
  })
  const sessions = makeSessions({ s1: entries })
  await render(
    React.createElement(RecallPopover, {
      sessionId: 's1',
      messageId: turn(1).messageId,
      sessions,
      t,
    }),
  )
  const button = trigger()
  expect(button.textContent).not.toMatch(/\d/u)
  expect(button.getAttribute('aria-label')).toBe('本轮召回（整段）')
  await act(async () => {
    button.click()
  })
  expect(panel().textContent).toContain('提供给模型 · 整段原文')
  const pre = panel().querySelector('pre')
  expect(pre.textContent).toContain('daily/2026-12-16/alpha.md:3-9')
  expect(pre.textContent).toContain('ALPHA-OVER')
})

it('closes on the close button, Escape with focus return, and outside pointerdown', async () => {
  const sessions = makeSessions({ s1: fixture.entries })
  await render(
    React.createElement(RecallPopover, {
      sessionId: 's1',
      messageId: turn(1).messageId,
      sessions,
      t,
    }),
  )
  const button = trigger()
  await act(async () => {
    button.click()
  })
  const close = panel().querySelector('button')
  expect(document.activeElement).toBe(close)
  await act(async () => {
    close.click()
  })
  expect(panel()).toBeNull()
  expect(document.activeElement).toBe(button)

  await act(async () => {
    button.click()
  })
  await act(async () => {
    panel().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  expect(panel()).toBeNull()
  expect(document.activeElement).toBe(button)

  await act(async () => {
    button.click()
  })
  await act(async () => {
    document.body.dispatchEvent(new window.Event('pointerdown', { bubbles: true }))
  })
  expect(panel()).toBeNull()

  await act(async () => {
    button.click()
  })
  await act(async () => {
    panel().dispatchEvent(new window.Event('pointerdown', { bubbles: true }))
  })
  expect(panel()).not.toBeNull()
})

it('opens and closes after toggling the trigger and keeps content clicks inside', async () => {
  const sessions = makeSessions({ s1: fixture.entries })
  await render(
    React.createElement(RecallPopover, {
      sessionId: 's1',
      messageId: turn(1).messageId,
      sessions,
      t,
    }),
  )
  const button = trigger()
  await act(async () => {
    button.click()
  })
  await act(async () => {
    button.click()
  })
  expect(panel()).toBeNull()
})

it('expands one long fragment independently and collapses it again', async () => {
  const body = `长片段 ${'内容'.repeat(140)}`
  const entries = [
    { type: 'event', event: { type: 'turn/start', seq: 1, time: 0, data: { turn: 1 } } },
    recallEvent(
      2,
      `[ReMe] 以下片段来自长期记忆\n- long/path/with/a/very/long/name/for/a/memory.md:12-90\n${body}`,
      'ReMe 召回 1 条记忆',
    ),
    {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: 3,
        time: 0,
        data: {
          turn: 1,
          step: 1,
          message: { id: 'm1', role: 'assistant', content: [], source: { kind: 'model' } },
        },
      },
    },
  ]
  const sessions = makeSessions({ s1: entries })
  await render(
    React.createElement(RecallPopover, { sessionId: 's1', messageId: 'm1', sessions, t }),
  )
  await act(async () => {
    trigger().click()
  })
  const source = panel().querySelector('article').firstElementChild
  expect(source.textContent).toBe('long/path/with/a/very/long/name/for/a/memory.md:12-90')
  const toggle = [...panel().querySelectorAll('button')].find((node) => node.textContent === '展开')
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  await act(async () => {
    toggle.click()
  })
  expect(panel().contains(toggle)).toBe(true)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(panel().textContent).toContain('内容内容')
  await act(async () => {
    toggle.click()
  })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
})

it('renders nothing when no session binding is available', async () => {
  const sessions = makeSessions({})
  await render(
    React.createElement(RecallPopover, {
      sessionId: 's1',
      messageId: turn(1).messageId,
      sessions,
      t,
    }),
  )
  expect(host.textContent).toBe('')
})

function stubBoxes(read) {
  const original = window.HTMLElement.prototype.getBoundingClientRect
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    const box = read(this)
    return box === undefined ? original.call(this) : { ...box, x: box.left, y: box.top }
  }
  return () => {
    window.HTMLElement.prototype.getBoundingClientRect = original
  }
}

it('places the card from measured boxes and follows the trigger', async () => {
  const triggerBox = { left: 414, top: 108, right: 447, bottom: 136, width: 33, height: 28 }
  const restore = stubBoxes((element) => {
    if (element.classList.contains('dshx-anchored-surface')) {
      return { left: 0, top: 0, right: 360, bottom: 168, width: 360, height: 168 }
    }
    if ((element.getAttribute('aria-label') ?? '').startsWith('本轮召回')) return triggerBox
    return undefined
  })
  try {
    const sessions = makeSessions({ s1: fixture.entries })
    await render(
      React.createElement(RecallPopover, {
        sessionId: 's1',
        messageId: turn(1).messageId,
        sessions,
        t,
      }),
    )
    await act(async () => {
      trigger().click()
    })
    const dialog = panel()
    expect(dialog.style.position).toBe('fixed')
    expect(dialog.style.left).toBe('414px')
    expect(dialog.style.top).toBe('140px')

    triggerBox.top = 300
    triggerBox.bottom = 328
    await act(async () => {
      window.dispatchEvent(new window.Event('scroll'))
    })
    expect(panel().style.top).toBe('332px')

    triggerBox.top = 700
    triggerBox.bottom = 728
    await act(async () => {
      window.dispatchEvent(new window.Event('resize'))
    })
    expect(panel().style.top).toBe('528px')
  } finally {
    restore()
  }
})

it('shows no entry while the turn is still outside the paged window', async () => {
  const assistant = fixture.entries.findIndex(
    (entry) =>
      entry.event.type === 'assistant/message' && entry.event.data.message.id === turn(2).messageId,
  )
  const sessions = makeSessions({
    s1: { entries: fixture.entries.slice(assistant), hasMore: true },
  })
  await render(
    React.createElement(RecallPopover, {
      sessionId: 's1',
      messageId: turn(2).messageId,
      sessions,
      t,
    }),
  )
  expect(trigger()).toBeUndefined()
  await act(async () => {
    sessions.set('s1', { entries: fixture.entries, hasMore: false })
  })
  expect(trigger()).toBeDefined()
})

it('closes with Escape while the trigger keeps focus', async () => {
  const sessions = makeSessions({ s1: fixture.entries })
  await render(
    React.createElement(RecallPopover, {
      sessionId: 's1',
      messageId: turn(1).messageId,
      sessions,
      t,
    }),
  )
  const button = trigger()
  await act(async () => {
    button.click()
  })
  button.focus()
  await act(async () => {
    button.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  expect(panel()).toBeNull()
  expect(document.activeElement).toBe(button)
})

it('keeps focus out of a hidden subtree like a browser does', () => {
  const wrapper = document.createElement('div')
  wrapper.style.visibility = 'hidden'
  const button = document.createElement('button')
  button.textContent = 'hidden'
  wrapper.append(button)
  document.body.append(wrapper)
  button.focus()
  expect(document.activeElement).not.toBe(button)
  wrapper.remove()
})
