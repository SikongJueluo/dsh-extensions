/**
 * Board hints as logged model context: one `notice`-form user message per
 * decorated tool result, tagged with this plugin's own source kind so derived
 * history presents it as plugin context rather than as user input.
 * @module dsh-blackboard/additional-context
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, UserMessage } from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    blackboard: {
      kind: 'blackboard'
    } & ContextFormed
  }
}

const BOARD_SOURCE = { kind: 'blackboard' } as const

const HINT_SUMMARY = 'board hint'

/**
 * Wrap one board hint text as a notice-form context message.
 * @param text - Hint block naming the entries that changed.
 * @returns The context message for `additionalContexts`.
 */
export function boardContext(text: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { ...BOARD_SOURCE, form: 'notice', summary: HINT_SUMMARY },
  })
}
