/**
 * Moves a delegated run to the crew route's next candidate after a quota failure.
 * The host freezes one step's selection, so the failed turn ends and the idle
 * transition delivers the continuation on the new selection. The listener is
 * prepended so a native retry cannot claim the failure first.
 * @module auto-continue/failover
 */

import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {} from './shims.js'

const QUOTA_CODES = new Set(['QUOTA', 'RATE_LIMIT'])

export interface FailoverPlan {
  provider: string

  model: string

  reasoningEffort?: string
}

interface PendingFailover {
  message: string
}

/**
 * Wording of the continuation turn that follows a failover switch.
 * @param provider - provider that reported the quota failure.
 * @param code - failure code that triggered the switch.
 * @param plan - candidate the delegated run moved to.
 * @returns The continuation message delivered to the child.
 */
export function failoverMessage(provider: string, code: string, plan: FailoverPlan): string {
  return `[auto-continue] The ${provider} ${code} limit interrupted this delegated run. It continues on ${plan.provider}/${plan.model}; continue the delegated task from where it stopped.`
}

export function registerFailover(ctx: Context): void {
  const pending = new Map<string, PendingFailover>()

  const disposeRequestError = ctx.on(
    'agent/request-error',
    async (payload, next) => {
      const { agent, provider, failure, signal } = payload
      if (!QUOTA_CODES.has(failure.code)) return next()
      const crew = ctx.get('crew')
      if (crew === undefined) return next()
      const sessionId = String(agent.session.id)
      let plan: FailoverPlan | undefined
      try {
        plan = await crew.advance(sessionId)
      } catch (error) {
        ctx.logger.warn(
          'auto-continue: moving "%s" to another candidate failed: %o',
          sessionId,
          error,
        )
        return next()
      }
      if (plan === undefined || signal.aborted) return next()
      agent.model.select({
        provider: plan.provider,
        model: plan.model,
        ...(plan.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: ReasoningEffortId(plan.reasoningEffort) }),
      })
      pending.set(sessionId, { message: failoverMessage(provider, failure.code, plan) })
      ctx.logger.info(
        'auto-continue: "%s" continues on %s/%s after a %s limit',
        sessionId,
        plan.provider,
        plan.model,
        failure.code,
      )
      return undefined
    },
    { prepend: true },
  )

  const disposeStatus = ctx.on('agent/status', ({ agent, status }) => {
    const sessionId = String(agent.session.id)
    const entry = pending.get(sessionId)
    if (entry === undefined) return
    pending.delete(sessionId)
    if (status !== 'idle') return
    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: entry.message }],
        source: { kind: 'user' },
      }),
    )
  })

  const disposeDisposed = ctx.on('agent/disposed', ({ agent }) => {
    pending.delete(String(agent.session.id))
  })

  ctx.effect(
    () => () => {
      disposeDisposed()
      disposeStatus()
      disposeRequestError()
      pending.clear()
    },
    'auto-continue: release pending failovers',
  )
}
