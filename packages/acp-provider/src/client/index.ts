/** @module acp-provider/client */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { createHostToolCallDefinition } from '@dsh-extensions/ui/host/tool-call-node'
import { acpToolCallRecord } from './record'

const DEFINITION_KIND = 'acp-tool-call'

export function apply(ctx: Context): void {
  ctx.effect(
    () =>
      ctx.uiConversation.events.register(
        createHostToolCallDefinition({ kind: DEFINITION_KIND, matchRecord: acpToolCallRecord }),
      ),
    'dsh-acp-provider: tool-call rows',
  )
}

export const inject = ['uiConversation']
