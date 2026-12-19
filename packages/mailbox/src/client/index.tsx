import { useEffect, useRef, useState } from 'react'
import type { DshClientContext } from '@dsh-extensions/ui'
import { Inbox } from './Inbox'
import { registerMailboxMessages } from './messages'
import { connectInbox, type InboxState, type Sessions } from './sync'
import './styles.css'

interface OverlayProps {
  ctx: DshClientContext & { sessions: Sessions }
  t: ReturnType<typeof registerMailboxMessages>
}

function Overlay({ ctx, t }: OverlayProps) {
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
    )
    actions.current = connection
    return () => {
      actions.current = undefined
      connection.dispose()
    }
  }, [ctx])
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
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      { name: 'shell.overlay', id: 'dsh-mailbox', inject: () => ({ ctx, t }) },
      Overlay,
    ),
  )
}

export const inject = ['slots', 'locale', 'uiWorkspace', 'sessions']
