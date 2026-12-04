import { ConfigStatusToast } from '@dsh-extensions/ui'
import { registerProvidersSettings } from './providers'
import { registerRecentModels } from './recent'
import type { RecentModelDirectoryAccess } from './recent-services.js'
import type { MoreProvidersClientContext } from './context.js'
import './styles.css'

declare module '@dsh-extensions/ui' {
  interface DshClientServices {
    readonly modelDirectories?: RecentModelDirectoryAccess
  }
}

function apply(ctx: MoreProvidersClientContext) {
  const connection = ctx.get('connection')
  const logger = ctx.logger('dsh-more-providers')
  function ProvidersConfigNotice() {
    return (
      <ConfigStatusToast
        statusUrl="/dsh-more-providers/config-status"
        connection={connection}
        logger={logger}
      />
    )
  }
  ctx.slots.inject('shell.overlay', () => {
    ctx.slots.register(
      { name: 'shell.overlay', id: 'dsh-more-providers-config-notice', order: 90 },
      ProvidersConfigNotice,
    )
  })
  registerProvidersSettings(ctx)
  registerRecentModels(ctx)
}

export { apply }
export const inject = [
  'slots',
  'locale',
  'remote',
  'remote.llm',
  'connection',
  'uiSession',
  'remoteAccess',
  'remote.session',
  'remote.remoteAccess',
]
