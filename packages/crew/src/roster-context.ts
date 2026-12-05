import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-working-directory'
import {
  collectMembers,
  continuableRows,
  findReviewTarget,
  nextInjection,
  renderRoster,
  type InjectionRecord,
  type MemberRow,
  type MemberSnapshot,
} from './roster.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    roster: {
      kind: 'roster'
      form: 'notice'
      summary: string
    }
  }
}

function notice(text: string, summary: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'roster', form: 'notice', summary },
  })
}

function rosterMessage(text: string): UserMessage {
  return notice(text, 'team roster')
}

function rosterContext(text: string): UserMessage {
  return notice(text, 'self-review reminder')
}

function readMembers(ctx: Context, rootSession: Session, rows: readonly MemberRow[]) {
  const rootCwd = ctx.workingDirectory.get(rootSession)
  const snapshots = new Map<string, MemberSnapshot>()
  for (const row of rows) {
    const live = ctx.agents.get(row.id)
    if (live === undefined) continue
    snapshots.set(row.id, {
      status: live.status === 'running' ? 'running' : 'inactive',
      cwd: ctx.workingDirectory.get(live.session),
      ...ctx.tokenMeter.contextPressure(live.session),
    })
  }
  return collectMembers(rows, rootCwd, snapshots)
}

export function registerRosterListeners(
  ctx: Context,
  log: Pick<ReturnType<Context['logger']>, 'warn'>,
): void {
  const records = new Map<string, InjectionRecord>()

  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || signal.aborted) return decision
    if (decision.messages.length === 0 && (step === 1 || messages.length > 0)) return decision
    try {
      const root = ctx.subagents.rootOf(agent)
      if (root.id !== agent.id) return decision
      const rows = continuableRows(await ctx.subagents.listDescendants(root.id, signal), root.id)
      if (signal.aborted) return decision
      if (rows.length === 0) {
        records.delete(root.id)
        return decision
      }
      const injection = nextInjection(rows, records.get(root.id), Date.now())
      if (injection === undefined) return decision
      const message = rosterMessage(renderRoster(readMembers(ctx, root.session, rows)))
      records.set(root.id, injection)
      return { ...decision, messages: [...decision.messages, message] }
    } catch (error) {
      if (!signal.aborted) log.warn('crew: team roster pre-step skipped: %s', String(error))
      return decision
    }
  })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (
      decision.kind !== 'accept' ||
      result.isError ||
      exec.agent === undefined ||
      exec.signal.aborted
    )
      return decision

    const listing = exec.name === 'list_agents'
    if (!listing && exec.name !== 'send_message') return decision
    if (listing && decision.value !== undefined) return decision

    try {
      const root = ctx.subagents.rootOf(exec.agent)
      if (root.id !== exec.agent.id) return decision
      const rows = continuableRows(
        await ctx.subagents.listDescendants(root.id, exec.signal),
        root.id,
      )
      if (exec.signal.aborted) return decision
      const members = readMembers(ctx, root.session, rows)
      if (listing) {
        return {
          kind: 'accept',
          content: [{ type: 'text', text: renderRoster(members) }],
          ...(decision.additionalContexts === undefined
            ? {}
            : { additionalContexts: decision.additionalContexts }),
        }
      }

      const args = exec.arguments
      if (typeof args !== 'object' || args === null || !('agent' in args) || !('message' in args))
        return decision
      if (typeof args.agent !== 'string' || typeof args.message !== 'string') return decision
      const target = findReviewTarget(members, args.agent, args.message)
      if (target === undefined) return decision
      const context = rosterContext(
        `[Team] ${target.name} 的目录是 ${target.workspace}，把审查派给它等于自审。建议改派空闲且 <50% 的另一成员，或新起一个只读 reviewer，cwd 留在你的工作区。`,
      )
      return {
        ...decision,
        additionalContexts: [...(decision.additionalContexts ?? []), context],
      }
    } catch (error) {
      if (!exec.signal.aborted)
        log.warn('crew: team roster post-execute skipped: %s', String(error))
      return decision
    }
  })
}
