/** @module reme/client/messages */

import { defineMessages } from '@dsh-extensions/i18n'

export const messages = defineMessages({
  openItems: { zh: '本轮召回（{count} 条）', en: 'Recall for this turn ({count} items)' },
  openText: { zh: '本轮召回（整段）', en: 'Recall for this turn (full text)' },
  title: { zh: '本轮召回', en: 'Recall for this turn' },
  providedItems: { zh: '提供给模型 · {count} 条', en: 'Provided to the model · {count} items' },
  providedText: { zh: '提供给模型 · 整段原文', en: 'Provided to the model · full text' },
  close: { zh: '关闭', en: 'Close' },
  expand: { zh: '展开', en: 'Expand' },
  collapse: { zh: '收起', en: 'Collapse' },
})

export type RecallT = (key: keyof typeof messages, params?: Record<string, unknown>) => string
