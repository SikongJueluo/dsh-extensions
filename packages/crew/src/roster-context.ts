import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { TeamTaskView } from '@deepseek-ai/dsh-agent-team'
import {
  collectMembers,
  continuableRows,
  findReviewTarget,
  nextInjection,
  renderRoster,
  type InjectionRecord,
  type MemberRow,
  type MemberState,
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

function snapshotOf(ctx: Context, session: Session): MemberState {
  return { cwd: ctx.workingDirectory.get(session), ...ctx.tokenMeter.contextPressure(session) }
}

async function readMemberStates(
  ctx: Context,
  rows: readonly MemberRow[],
  cache: Map<SessionId, MemberState>,
  signal: AbortSignal,
): Promise<Map<SessionId, MemberState>> {
  const present = new Set(rows.map((row) => row.id))
  for (const id of cache.keys()) if (!present.has(id)) cache.delete(id)

  const reads = rows.map(async (row) => {
    if (row.activity === 'inactive') {
      const cached = cache.get(row.id)
      if (cached !== undefined) return cached
    }
    const state = await ctx.sessionQuery.inspectSession(
      row.id,
      (session) => snapshotOf(ctx, session),
      signal,
    )
    cache.set(row.id, state)
    return state
  })
  const settled = await Promise.allSettled(reads)
  const states = new Map<SessionId, MemberState>()
  rows.forEach((row, index) => {
    const outcome = settled[index]
    if (outcome?.status === 'fulfilled') states.set(row.id, outcome.value)
    else cache.delete(row.id)
  })
  return states
}

function readTasks(
  ctx: Context,
  root: Agent,
  log: { warn(message: string, ...args: unknown[]): void },
): TeamTaskView[] | undefined {
  const teams = ctx.get('agentTeams')
  if (teams === undefined) return undefined
  try {
    if (!teams.isEnabled(root)) return undefined
    return teams.listTasks(root)
  } catch (error) {
    log.warn('crew: task board summary skipped: %s', String(error))
    return undefined
  }
}

async function readMembers(
  ctx: Context,
  rootSession: Session,
  rows: readonly MemberRow[],
  cache: Map<SessionId, MemberState>,
  signal: AbortSignal,
) {
  const rootCwd = ctx.workingDirectory.get(rootSession)
  const states = await readMemberStates(ctx, rows, cache, signal)
  return collectMembers(rows, rootCwd, states)
}

export function registerRosterListeners(
  ctx: Context,
  log: Pick<ReturnType<Context['logger']>, 'warn'>,
): void {
  const records = new Map<string, InjectionRecord>()
  const states = new Map<SessionId, MemberState>()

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
        states.clear()
        return decision
      }
      const injection = nextInjection(rows, records.get(root.id), Date.now())
      if (injection === undefined) return decision
      const members = await readMembers(ctx, root.session, rows, states, signal)
      if (signal.aborted) return decision
      const message = rosterMessage(renderRoster(members, readTasks(ctx, root, log)))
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
      const members = await readMembers(ctx, root.session, rows, states, exec.signal)
      if (exec.signal.aborted) return decision
      if (listing) {
        return {
          kind: 'accept',
          content: [{ type: 'text', text: renderRoster(members, readTasks(ctx, root, log)) }],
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
