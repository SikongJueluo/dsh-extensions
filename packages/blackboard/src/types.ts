/** @module dsh-blackboard/types */
import type { SessionId } from '@deepseek-ai/dsh-session'

/** One kind of durable fact the board carries. */
export type BoardKind = 'gotcha' | 'contract' | 'decision'

export const BOARD_KINDS: readonly BoardKind[] = ['gotcha', 'contract', 'decision']

export const DEFAULT_KIND: BoardKind = 'gotcha'

export const DEFAULT_SCOPE = 'global'

/** One keyed fact currently on the board; `version` counts writes of this key. */
export interface BoardEntry {
  readonly key: string
  readonly summary: string
  readonly kind: BoardKind
  readonly scope: string
  readonly author: string
  readonly version: number
}

/** Complete board as read from disk; `version` counts writes of the whole board. */
export interface BoardSnapshot {
  readonly version: number
  readonly entries: readonly BoardEntry[]
}

/** Arguments accepted by `board_write`. */
export interface BoardWriteRequest {
  readonly key: string
  readonly summary: string
  readonly kind?: BoardKind
  readonly scope?: string
}

/** Model-facing result of one `board_write`; an overwrite reports what it replaced. */
export interface BoardWriteResult {
  readonly version: number
  readonly key: string
  readonly previousSummary?: string
  readonly total: number
  readonly notice?: string
}

/** The session tree one board file belongs to. */
export interface BoardTree {
  readonly rootSessionId: string
  readonly rootCwd: string
  readonly boardPath: string
}

/** Minimal agent view the service needs: the live caller's id. */
export interface BoardAgent {
  readonly id: SessionId
}

/** Resolved plugin configuration. */
export interface BoardConfig {
  maxEntries: number
  summaryLimit: number
  firstHintLimit: number
  remindOnComplete: boolean
  injectTools: readonly string[]
}
