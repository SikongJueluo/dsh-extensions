import { registerMessages } from '@dsh-extensions/i18n'
import { ConfigStatusToast, type DshClientContext } from '@dsh-extensions/ui'
import { loadAcpStatus, loadCatalog, loadConfig, loadProviderCatalog, saveConfig } from './api.js'
import { messages } from './messages.js'
import { RoutesSection, type Operations } from './routes.js'
import './styles.css'

function apply(ctx: DshClientContext) {
  const connection = ctx.get('connection')
  const logger = ctx.logger('dsh-crew')
  const t = registerMessages(ctx, 'dsh-crew', messages)
  const operations: Operations = {
    loadConfig: () => loadConfig(),
    saveConfig: (request) => saveConfig(request),
    loadCatalog: () => loadCatalog(),
    loadProviderCatalog: (provider) => loadProviderCatalog(provider),
    loadAcpStatus: () => loadAcpStatus(),
  }
  function CrewConfigNotice() {
    return (
      <ConfigStatusToast
        statusUrl="/dsh-crew/config-status"
        connection={connection}
        logger={logger}
      />
    )
  }
  ctx.slots.inject('shell.overlay', () => {
    ctx.slots.register(
      { name: 'shell.overlay', id: 'dsh-crew-config-notice', order: 90 },
      CrewConfigNotice,
    )
  })
  ctx.slots.inject('settings.section', () => {
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'dsh-crew',
        order: 22,
        label: () => t('nav'),
        inject: () => ({ operations, t }),
      },
      RoutesSection,
    )
  })
}

export { apply }
export const inject = ['slots', 'locale']
