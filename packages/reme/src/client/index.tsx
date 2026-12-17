/** @module reme/client */

import { registerMessages } from '@dsh-extensions/i18n'
import type { DshClientContext } from '@dsh-extensions/ui'
import { messages } from './messages'
import { ObserverPage } from './observer'
import { fetchSnapshot } from './observer-api'
import { RecallPanel, RecallPopover, type SessionsLike } from './recall-popover'
import './styles.css'

declare module '@dsh-extensions/ui' {
  interface DshClientServices {
    readonly sessions?: SessionsLike
  }
}

function apply(ctx: DshClientContext): void {
  const sessions = ctx.get('sessions')
  if (sessions === undefined) return
  const t = registerMessages(ctx, 'dsh-reme', messages)
  ctx.slots.inject('conversation.chat.assistant-actions', () => {
    return ctx.slots.register(
      {
        name: 'conversation.chat.assistant-actions',
        id: 'dsh-reme-recall',
        order: 20,
        label: () => t('title'),
        inject: () => ({ sessions, t }),
      },
      RecallPopover,
    )
  })
  ctx.slots.inject('settings.section', () => {
    return ctx.slots.register(
      {
        name: 'settings.section',
        id: 'dsh-reme-memory',
        order: 23,
        label: () => t('nav'),
        inject: () => ({ t, fetchSnapshot }),
      },
      ObserverPage,
    )
  })
}

export { apply, messages }
export const inject = ['slots', 'locale', 'sessions']
export const testHandles = { RecallPanel, RecallPopover }
