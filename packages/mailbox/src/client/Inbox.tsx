/** @module mailbox/client/inbox */

import { animate } from 'animejs'
import { Mail, X } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Alert, Button, Card as CardSurface, Root } from '@dsh-extensions/ui'
import type { Card } from '../shared'
import type { InboxT } from './messages'

export interface InboxProps {
  cards: readonly Card[]
  error: 'open' | 'sync' | null
  busy: string | null
  onOpen: (card: Card) => void
  onDismiss: (card: Card) => void
  onRetry: () => void
  t: InboxT
}

interface InboxCardProps {
  card: Card
  busy: string | null
  onOpen: (card: Card) => void
  onDismiss: (card: Card) => void
  onRetry: () => void
  t: InboxT
}

function InboxCard({ card, busy, onOpen, onDismiss, onRetry, t }: InboxCardProps) {
  const title = t('cardTitle', { title: card.title, kind: t(card.kind) })
  const pending = busy === card.id
  const dismissLabel = t('dismissCard', { title })

  return (
    <li className="dsh-mailbox-item" data-mailbox-card={card.id}>
      <CardSurface className="dsh-mailbox-card dshx:shadow-md" data-pending={pending || undefined}>
        <Button
          variant="ghost"
          className="dsh-mailbox-card-open"
          aria-busy={pending}
          disabled={pending}
          onClick={() => onOpen(card)}
        >
          <span className="dsh-mailbox-card-copy">
            <span className="dsh-mailbox-card-title">{title}</span>
            <span
              className="dsh-mailbox-card-preview"
              data-unavailable={card.preview === null || undefined}
            >
              {card.preview ?? t('previewUnavailable')}
            </span>
          </span>
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="dsh-mailbox-card-dismiss"
          aria-label={dismissLabel}
          title={dismissLabel}
          disabled={pending}
          onClick={() => onDismiss(card)}
        >
          <X aria-hidden="true" size={15} strokeWidth={1.8} />
        </Button>
        {card.preview === null ? (
          <Button
            variant="link"
            size="sm"
            className="dsh-mailbox-card-retry"
            disabled={busy !== null}
            onClick={onRetry}
          >
            {t('retry')}
          </Button>
        ) : null}
      </CardSurface>
    </li>
  )
}

export function Inbox({ cards, error, busy, onOpen, onDismiss, onRetry, t }: InboxProps) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const stackRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const positionsRef = useRef(new Map<string, number>())
  const panelId = `dsh-mailbox-panel-${useId()}`
  const TriggerIcon = open ? X : Mail
  const triggerLabel = open
    ? t('closeInbox')
    : cards.length === 0
      ? t('openInbox')
      : t('openInboxWithCount', { count: cards.length })

  useEffect(() => {
    if (!open) return undefined

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape' || !(event.target instanceof Node)) return
      if (stackRef.current?.contains(event.target) !== true) return
      event.preventDefault()
      setOpen(false)
      triggerRef.current?.focus({ preventScroll: true })
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open])

  useLayoutEffect(() => {
    const list = listRef.current
    if (list === null) return undefined

    const previous = positionsRef.current
    const next = new Map<string, number>()
    const animations: ReturnType<typeof animate>[] = []
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches

    for (const card of cards) {
      const item = list.querySelector<HTMLElement>(`[data-mailbox-card="${CSS.escape(card.id)}"]`)
      if (item === null) continue
      next.set(card.id, item.offsetTop)
      const previousTop = previous.get(card.id)
      if (reducedMotion || previousTop === undefined) continue
      const distance = previousTop - item.offsetTop
      if (distance === 0) continue
      animations.push(
        animate(item, {
          translateY: [distance, 0],
          duration: 180,
          ease: 'outQuad',
        }),
      )
    }

    positionsRef.current = next
    return () => {
      for (const animation of animations) animation.revert()
    }
  }, [cards])

  return (
    <Root className="dsh-mailbox">
      <div ref={stackRef} className="dsh-mailbox-stack">
        <Button
          ref={triggerRef}
          variant="secondary"
          size="icon"
          className="dsh-mailbox-trigger dshx:shadow-md"
          aria-label={triggerLabel}
          aria-controls={panelId}
          aria-expanded={open}
          title={triggerLabel}
          onClick={() => setOpen((value) => !value)}
        >
          <TriggerIcon aria-hidden="true" size={18} strokeWidth={1.7} />
          {cards.length > 0 ? <span className="dsh-mailbox-dot" aria-hidden="true" /> : null}
        </Button>

        <section
          id={panelId}
          className="dsh-mailbox-panel"
          data-open={open}
          aria-hidden={!open}
          aria-label={t('inbox')}
        >
          <span className="dshx:sr-only" aria-live="polite" aria-atomic="true">
            {t('messageCount', { count: cards.length })}
          </span>

          {error !== null ? (
            <Alert variant="error" className="dsh-mailbox-alert">
              <span>{t(error === 'open' ? 'openError' : 'syncError')}</span>
              <Button variant="ghost" size="sm" disabled={busy !== null} onClick={onRetry}>
                {t('retry')}
              </Button>
            </Alert>
          ) : null}

          <ul ref={listRef} className="dsh-mailbox-list" aria-label={t('messages')}>
            {cards.length === 0 ? (
              <li className="dsh-mailbox-empty dshx:shadow-sm">{t('empty')}</li>
            ) : (
              cards.map((card) => (
                <InboxCard
                  key={card.id}
                  card={card}
                  busy={busy}
                  onOpen={onOpen}
                  onDismiss={onDismiss}
                  onRetry={onRetry}
                  t={t}
                />
              ))
            )}
          </ul>
        </section>
      </div>
    </Root>
  )
}
