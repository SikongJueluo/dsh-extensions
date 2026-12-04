import type { Context } from '@deepseek-ai/cordis'
import type { DshClientContext } from '@dsh-extensions/ui'

/** The client context with the runtime `inject` seat that the shared facade does not pin. */
export interface MoreProvidersClientContext extends DshClientContext {
  inject(deps: readonly string[], callback: (scope: Context) => void): unknown
}
