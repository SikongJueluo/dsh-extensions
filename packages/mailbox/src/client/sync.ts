import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { Card } from '../shared'
import type { ChatViewport } from './viewport'

export interface InboxState {
  cards: readonly Card[]
  busy: string | null
  error: 'sync' | 'open' | null
}

export type Sessions = Pick<ISessions, 'list' | 'binding'>

function isCard(item: unknown): item is Card {
  return (
    typeof item === 'object' &&
    item !== null &&
    'id' in item &&
    typeof item.id === 'string' &&
    'sessionId' in item &&
    typeof item.sessionId === 'string' &&
    'kind' in item &&
    (item.kind === 'approval' || item.kind === 'question' || item.kind === 'result') &&
    'title' in item &&
    typeof item.title === 'string' &&
    (!('endSeq' in item) ||
      (Number.isSafeInteger(item.endSeq) && typeof item.endSeq === 'number' && item.endSeq >= 0)) &&
    'preview' in item &&
    (item.preview === null || typeof item.preview === 'string')
  )
}

async function request(path: string, signal: AbortSignal, ids?: string[]): Promise<unknown> {
  const response = await fetch(`/dsh-mailbox/${path}`, {
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    ...(ids && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    }),
  })
  if (!response.ok) throw new Error(`Mailbox ${path}: HTTP ${String(response.status)}`)
  return response.json()
}

async function readInbox(signal: AbortSignal): Promise<Card[]> {
  const body = await request('inbox', signal)
  if (
    typeof body !== 'object' ||
    body === null ||
    !('cards' in body) ||
    !Array.isArray(body.cards) ||
    !body.cards.every(isCard)
  ) {
    throw new Error('Invalid inbox response')
  }
  return body.cards
}

function selected(sessions: Sessions) {
  const state = sessions.list.getSnapshot()
  if (state.phase !== 'ready') return undefined
  return Object.values(state.byId).find(
    (row) =>
      'mainView' in row.retainedBy &&
      typeof row.retainedBy.mainView === 'number' &&
      row.retainedBy.mainView > 0,
  )?.id
}

export function connectInbox(
  sessions: Sessions,
  openSession: (id: string) => void,
  publish: (state: InboxState) => void,
  warn: (error: unknown) => void,
  viewport: Pick<ChatViewport, 'readThrough' | 'subscribe'>,
) {
  const lifetime = new AbortController()
  const { signal } = lifetime
  let cards: readonly Card[] = []
  let error: InboxState['error'] = null
  let busy: string | null = null
  let reading = false
  let revision = 0
  let selectedId = selected(sessions)
  let cancelWait: (() => void) | undefined
  let failedOpen: Card | undefined
  const dismissing = new Set<string>()
  const emit = () =>
    publish({
      cards: dismissing.size > 0 ? cards.filter((card) => !dismissing.has(card.id)) : cards,
      busy,
      error,
    })

  async function refresh() {
    if (reading || signal.aborted) return
    reading = true
    const atStart = revision
    try {
      const next = await readInbox(signal)
      if (signal.aborted || atStart !== revision) return
      cards = next
      if (error === 'sync' || (failedOpen && !cards.some((card) => card.id === failedOpen?.id))) {
        error = null
        failedOpen = undefined
      }
      acknowledgeVisible()
      emit()
    } catch (reason) {
      if (signal.aborted || atStart !== revision) return
      warn(reason)
      cancelWait?.()
      error = 'sync'
      emit()
    } finally {
      reading = false
    }
  }

  async function dismiss(requested: string[]) {
    const ids = requested.filter((id) => !dismissing.has(id))
    if (ids.length === 0 || signal.aborted) return
    for (const id of ids) dismissing.add(id)
    try {
      const body = await request('dismiss', signal, ids)
      if (signal.aborted) return
      if (typeof body !== 'object' || body === null || !('ok' in body) || body.ok !== true) {
        throw new Error('Invalid dismissal response')
      }
      revision++
      cards = cards.filter((item) => !ids.includes(item.id))
      if (failedOpen && ids.includes(failedOpen.id)) {
        failedOpen = undefined
        error = null
      }
    } catch (reason) {
      if (signal.aborted) return
      warn(reason)
      cancelWait?.()
      error = 'sync'
    } finally {
      for (const id of ids) dismissing.delete(id)
    }
    emit()
  }

  function acknowledgeVisible() {
    if (signal.aborted || document.hidden || error === 'sync' || !selectedId) return
    const results = cards.filter(
      (item) =>
        item.sessionId === selectedId &&
        item.kind === 'result' &&
        item.preview !== null &&
        !dismissing.has(item.id),
    )
    if (results.length === 0 || selected(sessions) !== selectedId) return
    const snapshot = sessions.binding(selectedId)?.session.getSnapshot()
    if (snapshot?.openState !== 'open' || snapshot.sessionId !== selectedId || snapshot.removed)
      return
    const through = viewport.readThrough(selectedId)
    if (through === undefined) return
    const read = results.filter((item) => item.endSeq !== undefined && item.endSeq <= through)
    if (read.length > 0) void dismiss(read.map((item) => item.id))
  }

  function failOpen(card: Card) {
    cancelWait?.()
    failedOpen = card
    error = 'open'
    emit()
  }

  function confirm(clicked: Card) {
    const target = clicked.sessionId
    const id = selected(sessions)
    const session = id === target ? sessions.binding(id)?.session : undefined
    if (!session) {
      failOpen(clicked)
      return
    }
    busy = clicked.id
    const check = () => {
      if (signal.aborted || cancelWait !== cancel) return
      const snapshot = session.getSnapshot()
      if (
        selected(sessions) !== target ||
        snapshot.sessionId !== target ||
        snapshot.removed ||
        snapshot.openState === 'error'
      ) {
        failOpen(clicked)
        return
      }
      if (snapshot.openState !== 'open') return
      if (document.hidden) {
        failOpen(clicked)
        return
      }
      cancel()
      if (
        error !== 'sync' &&
        cards.some((item) => item.id === clicked.id && item.preview !== null)
      ) {
        void dismiss([clicked.id])
      }
      acknowledgeVisible()
      emit()
    }
    const unsubscribe = session.subscribe(check)
    const timer = setTimeout(() => failOpen(clicked), 10_000)
    function cancel() {
      clearTimeout(timer)
      unsubscribe()
      cancelWait = undefined
      busy = null
    }
    cancelWait = cancel
    emit()
    check()
  }

  function open(card: Card) {
    if (card.preview === null || error === 'sync') {
      void refresh()
      return
    }
    cancelWait?.()
    error = null
    failedOpen = undefined
    try {
      openSession(card.sessionId)
    } catch (reason) {
      warn(reason)
      selectedId = selected(sessions)
      failOpen(card)
      return
    }
    selectedId = selected(sessions)
    confirm(card)
  }

  /** A switch retains the new main view before releasing the previous one in the same stack. */
  function onSelection() {
    if (signal.aborted) return
    const previous = selectedId
    selectedId = selected(sessions)
    if (selectedId === previous) return
    if (cancelWait) {
      cancelWait()
      emit()
    }
    acknowledgeVisible()
  }

  const stopReading = viewport.subscribe(acknowledgeVisible)
  const unsubscribe = sessions.list.subscribe(() => queueMicrotask(onSelection))
  const poll = setInterval(() => void refresh(), 3000)
  void refresh()
  return {
    open,
    dismiss: (card: Card) => void dismiss([card.id]),
    retry() {
      if (error === 'open' && failedOpen) open(failedOpen)
      else {
        if (error === 'open') error = null
        void refresh()
      }
    },
    dispose() {
      lifetime.abort()
      clearInterval(poll)
      stopReading()
      unsubscribe()
      cancelWait?.()
    },
  }
}
