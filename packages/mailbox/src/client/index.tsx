import { useEffect, useRef, useState } from 'react'
import type { DshClientContext } from '@dsh-extensions/ui'
import { Inbox } from './Inbox'
import { registerMailboxMessages } from './messages'
import { connectInbox, type InboxState, type Sessions } from './sync'
import { ChatTail, ChatViewport } from './viewport'
import './styles.css'

interface OverlayProps {
  viewport: ChatViewport
  ctx: DshClientContext & { sessions: Sessions }
  t: ReturnType<typeof registerMailboxMessages>
}

function Overlay({ ctx, t, viewport }: OverlayProps) {
  const [state, setState] = useState<InboxState>({ cards: [], busy: null, error: null })
  const actions = useRef<ReturnType<typeof connectInbox>>()
  useEffect(() => {
    const connection = connectInbox(
      ctx.sessions,
      (id) => {
        const workspace = ctx.get('uiWorkspace')
        if (!workspace?.openSession) throw new Error('Workspace navigation unavailable')
        workspace.openSession(id)
      },
      setState,
      (reason) => ctx.logger.warn('Mailbox:', reason),
      viewport,
    )
    actions.current = connection
    return () => {
      actions.current = undefined
      connection.dispose()
    }
  }, [ctx, viewport])
  return (
    <Inbox
      {...state}
      t={t}
      onOpen={(card) => actions.current?.open(card)}
      onDismiss={(card) => actions.current?.dismiss(card)}
      onRetry={() => actions.current?.retry()}
    />
  )
}

export function apply(ctx: OverlayProps['ctx']) {
  const t = registerMailboxMessages(ctx)
  const viewport = new ChatViewport()
  ctx.slots.inject('conversation.chat.turnTail', () =>
    ctx.slots.register(
      {
        name: 'conversation.chat.turnTail',
        id: 'dsh-mailbox-reader',
        inject: () => ({ viewport }),
      },
      ChatTail,
    ),
  )
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      { name: 'shell.overlay', id: 'dsh-mailbox', inject: () => ({ ctx, t, viewport }) },
      Overlay,
    ),
  )
}

export const inject = ['slots', 'locale', 'uiWorkspace', 'sessions']
