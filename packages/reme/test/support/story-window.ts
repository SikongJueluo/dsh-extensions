/** @module reme/test/support/story-window */

import type { SessionEventWindow } from '@deepseek-ai/dsh-api-session-controller/client'

/** One synthetic fragment a story injects for the card to render. */
export interface StoryFragment {
  readonly path: string
  readonly start: number
  readonly end: number
  readonly text: string
}

/**
 * Build one durable recall turn with the given message id and fragments.
 * @param messageId - assistant message the action row belongs to.
 * @param fragments - fragments printed into the injection in order.
 * @returns a single-turn window the popover can attribute.
 */
export function storyWindow(
  messageId: string,
  fragments: readonly StoryFragment[],
): SessionEventWindow {
  const block = fragments
    .map(
      (fragment) =>
        `- ${fragment.path}:${String(fragment.start)}-${String(fragment.end)}\n${fragment.text}`,
    )
    .join('\n')
  const entries = [
    { type: 'event', event: { type: 'turn/start', seq: 1, time: 0, data: { turn: 1 } } },
    {
      type: 'event',
      event: {
        type: 'user/message',
        seq: 2,
        time: 0,
        data: {
          content: [{ type: 'text', text: `[ReMe] Fragments from long-term memory.\n${block}` }],
          source: {
            kind: 'reme-memory',
            form: 'recall',
            summary: `ReMe 召回 ${String(fragments.length)} 条记忆`,
          },
        },
      },
    },
    {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: 3,
        time: 0,
        data: { turn: 1, step: 1, message: { id: messageId, role: 'assistant', content: [] } },
      },
    },
  ] as unknown as SessionEventWindow['entries']
  return { entries, hasMore: false, revision: 0, change: { kind: 'replace', entries: [] } }
}
