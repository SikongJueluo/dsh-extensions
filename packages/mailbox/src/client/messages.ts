/** @module mailbox/client/messages */

import { defineMessages, registerMessages, type LocaleContextLike } from '@dsh-extensions/i18n'

export const messages = defineMessages({
  inbox: { zh: '收件箱', en: 'Inbox' },
  openInbox: { zh: '打开收件箱', en: 'Open inbox' },
  openInboxWithCount: {
    zh: '打开收件箱，{count} 条消息',
    en: 'Open inbox, {count} messages',
  },
  closeInbox: { zh: '关闭收件箱', en: 'Close inbox' },
  messageCount: { zh: '{count} 条', en: '{count} messages' },
  messages: { zh: '消息卡片', en: 'Message cards' },
  empty: { zh: '没有待处理的消息', en: 'No messages waiting' },
  approval: { zh: '权限申请', en: 'Approval request' },
  question: { zh: '待回答', en: 'Question' },
  result: { zh: '新回复', en: 'New reply' },
  cardTitle: { zh: '{title} · {kind}', en: '{title} · {kind}' },
  dismissCard: { zh: '关闭 {title}', en: 'Dismiss {title}' },
  previewUnavailable: {
    zh: '内容暂时不可读。',
    en: 'Content is temporarily unavailable.',
  },
  retry: { zh: '重试', en: 'Retry' },
  openError: {
    zh: '原对话尚未打开，卡片已保留。',
    en: 'The conversation did not open. The card is still here.',
  },
  syncError: {
    zh: '同步中断，卡片已保留。',
    en: 'Sync was interrupted. Your cards are still here.',
  },
})

export type InboxT = (key: keyof typeof messages, params?: Record<string, unknown>) => string

export function registerMailboxMessages(ctx: LocaleContextLike): InboxT {
  return registerMessages(ctx, 'dsh-mailbox', messages)
}
