/** @module reme/client */

import { registerMessages } from '@dsh-extensions/i18n'
import type { DshClientContext } from '@dsh-extensions/ui'
import { messages } from './messages'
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
}

export { apply, messages }
export const inject = ['slots', 'locale', 'sessions']
export const testHandles = { RecallPanel, RecallPopover }
