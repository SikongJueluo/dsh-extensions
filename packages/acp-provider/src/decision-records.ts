/** @module acp-provider/decision-records */

import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import type { Logger } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ExternalApprovalDecision } from './types.js'

const RECORD_TYPE = 'plugin:acp-provider/approval-decision'
const MAX_COMMAND_BYTES = 320
const MAX_LABEL_BYTES = 120
const MAX_REASON_BYTES = 512
const SOURCES = ['cmd-permit', 'auto-permit', 'workspace-write', 'safe-read'] as const
const OUTCOMES = ['allowed', 'deferred', 'high-risk', 'container-guard'] as const

/**
 * Bounded approval verdict kept beside the command it decided. `toolCallId` stays
 * verbatim because it is the join key onto the tool-call record, which keeps it whole.
 */
interface AcpApprovalDecisionRecord {
  readonly toolCallId?: string
  readonly command?: string
  readonly source: ExternalApprovalDecision['source']
  readonly outcome: ExternalApprovalDecision['outcome']
  readonly via?: string
  readonly category?: string
  readonly reason?: string
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:acp-provider/approval-decision': AcpApprovalDecisionRecord
  }
}

/** The request facts a decision record needs, captured while the ask is live. */
export interface ApprovalTarget {
  readonly session: Session
  readonly toolCallId?: string
  readonly command?: string
}

/**
 * Trim one optional label and cut it to a UTF-8 byte budget.
 * @param value - candidate label from a duck-typed caller.
 * @param limit - byte budget.
 * @returns the retained label, or undefined when nothing printable remains.
 */
function bounded(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (Buffer.byteLength(trimmed) <= limit) return trimmed
  const cut = Buffer.from(trimmed).subarray(0, limit).toString('utf8')
  const kept = cut.endsWith('\uFFFD') ? cut.slice(0, -1) : cut
  const safe = kept.trim()
  return safe === '' ? undefined : safe
}

function known<T extends string>(values: readonly T[], value: unknown): T | undefined {
  return values.find((candidate) => candidate === value)
}

/**
 * Append the bounded decision record the browser half annotates rows with.
 * The record is ignorable: it never enters `deriveMessages()` or the inbox.
 * @param target - session and command facts captured for the approval request.
 * @param decision - verdict the external answerer reached.
 * @param logger - warns when the session log rejects the record.
 */
export function appendApprovalDecision(
  target: ApprovalTarget,
  decision: ExternalApprovalDecision,
  logger?: Pick<Logger, 'warn'>,
): void {
  if (typeof decision !== 'object' || decision === null) return
  const source = known(SOURCES, decision.source)
  const outcome = known(OUTCOMES, decision.outcome)
  if (source === undefined || outcome === undefined) return
  const command = bounded(target.command, MAX_COMMAND_BYTES)
  const via = bounded(decision.via, MAX_LABEL_BYTES)
  const category = bounded(decision.category, MAX_LABEL_BYTES)
  const reason = bounded(decision.reason, MAX_REASON_BYTES)
  try {
    appendPluginRecord(target.session, RECORD_TYPE, {
      ...(target.toolCallId === undefined ? {} : { toolCallId: target.toolCallId }),
      ...(command === undefined ? {} : { command }),
      source,
      outcome,
      ...(via === undefined ? {} : { via }),
      ...(category === undefined ? {} : { category }),
      ...(reason === undefined ? {} : { reason }),
    })
  } catch (error) {
    logger?.warn('acp-provider: approval decision record failed: %s', String(error))
  }
}
