/**
 * The delivery mode's session roster: which existing sessions a handoff may be handed to.
 * @module dsh-handoff/delivery
 */
import type { Context } from '@deepseek-ai/cordis'
import { PACKAGE_NAME } from './identity.js'

const LIST_TIMEOUT_MS = 8000

/** One existing session the card may offer as a delivery target. */
export interface DeliverySession {
  readonly id: string
  readonly title?: string
  readonly updatedAt: number
  readonly running: boolean
  readonly live: boolean
  readonly blank: boolean
  readonly cwd?: string
}

/** The roster a delivery-mode pick is resolved against. */
export interface DeliveryRoster {
  readonly sessions: readonly DeliverySession[]
}

/** The title folded into one session summary, when the projection carries one. */
function summaryTitle(projections: unknown): string | undefined {
  if (typeof projections !== 'object' || projections === null) return undefined
  const values = (projections as { values?: unknown }).values
  if (typeof values !== 'object' || values === null) return undefined
  const title = (values as { title?: unknown }).title
  if (typeof title !== 'object' || title === null) return undefined
  const text = (title as { title?: unknown }).title
  return typeof text === 'string' && text.length > 0 ? text : undefined
}

/**
 * Snapshot the sessions a handoff can be delivered to: everything except the origin session and
 * subagent sessions, newest first. Missing or slow host listings degrade to `undefined`.
 * @param ctx - host context owning the session controller.
 * @param originId - session id to exclude from the roster.
 * @returns the roster, or `undefined` when the host exposes no session list.
 */
export async function snapshotDeliverySessions(
  ctx: Context,
  originId: string,
): Promise<DeliveryRoster | undefined> {
  const controller = ctx.get('sessionController')
  if (controller === undefined) return undefined
  const abort = new AbortController()
  const timer = setTimeout(() => {
    abort.abort()
  }, LIST_TIMEOUT_MS)
  try {
    const listed = await controller.list({}, abort.signal)
    const sessions: DeliverySession[] = []
    for (const item of listed.items) {
      const id = String(item.sessionId)
      if (id === originId || item.origin === 'subagent') continue
      const title = summaryTitle(item.projections)
      sessions.push({
        id,
        ...(title === undefined ? {} : { title }),
        updatedAt: item.updatedAt,
        running: item.running,
        live: item.agentAvailable,
        blank: item.blank,
        ...(item.cwd === undefined ? {} : { cwd: item.cwd }),
      })
    }
    sessions.sort((left, right) => right.updatedAt - left.updatedAt)
    return { sessions }
  } catch (error) {
    ctx
      .logger(PACKAGE_NAME)
      .warn('delivery roster unavailable; the card offers no existing session', {
        error: String(error),
      })
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/** Resolve one `--to` spec against the roster: an exact id first, then a unique title or path match. */
export function resolveDeliveryTarget(
  roster: DeliveryRoster,
  spec: string,
): { sessionId: string; title?: string; cwd?: string } | { error: string } {
  const exact = roster.sessions.find((session) => session.id === spec)
  const needle = spec.trim().toLowerCase()
  const matches =
    exact === undefined
      ? roster.sessions.filter(
          (session) =>
            (session.title ?? '').toLowerCase().includes(needle) ||
            (session.cwd ?? '').toLowerCase().endsWith(needle),
        )
      : []
  const picked = exact ?? (matches.length === 1 ? matches[0] : undefined)
  if (picked !== undefined) {
    return {
      sessionId: picked.id,
      ...(picked.title === undefined ? {} : { title: picked.title }),
      ...(picked.cwd === undefined ? {} : { cwd: picked.cwd }),
    }
  }
  if (matches.length > 1) {
    return {
      error: `--to "${spec}" 匹配多个会话：${matches
        .map((session) => `${session.title ?? '(无标题)'}（${session.id}）`)
        .join('、')}`,
    }
  }
  return {
    error: `找不到可投递的会话 "${spec}"。可选：${
      roster.sessions
        .slice(0, 8)
        .map((session) => `${session.title ?? '(无标题)'}（${session.id}）`)
        .join('、') || '（没有其它会话）'
    }`,
  }
}
