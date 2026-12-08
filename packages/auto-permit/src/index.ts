import type { Context, Logger } from '@deepseek-ai/cordis'
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { SessionStore } from '@deepseek-ai/dsh-session'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { collectEvidence } from './evidence.js'
import { collectExternalEvidence, externalCommandEvidence } from './external.js'
import type { ExternalCommandApprovalEvidence } from './external.js'
import { containerRisk, isMutableFileDependent } from './container.js'
import { errorTag, warnQuietly } from './diagnostics.js'
import { isHighRisk } from './rules.js'
import { matchTrustedWrappers } from './wrappers.js'
import { judge } from './judge.js'
import { buildNoticeMessage } from './notice.js'
import type { NoticeDetail, NoticeOutcome } from './notice.js'
import { registerSettings, routeConfigured } from './settings.js'
import type { AutoPermitSettings, Config as RowConfig } from './settings.js'

export { Config } from './settings.js'
export type { AutoPermitSettings } from './settings.js'
export { collectEvidence } from './evidence.js'
export { containerRisk, isMutableFileDependent, CONTAINER_RISKS } from './container.js'
export { isHighRisk } from './rules.js'
export {
  judge,
  buildJudgeMessage,
  JUDGE_LIMITS,
  PROMPT_VERSION,
  SYSTEM_PROMPT,
  EXTERNAL_PROMPT_VERSION,
  EXTERNAL_SYSTEM_PROMPT,
} from './judge.js'
export type { JudgeCategory, JudgeResult, Verdict } from './judge.js'
export { buildNoticeMessage } from './notice.js'

export const inject = ['llm']

const keyOf = (sessionId: string, callId: string): string => `${sessionId}:${callId}`

function sessionOf(ctx: Context, agent: { id: SessionId; session?: Session }): Session | undefined {
  const direct = agent.session
  if (direct !== undefined && direct !== null) return direct
  const sessions: unknown = ctx.get('sessions')
  if (sessions instanceof SessionStore) return sessions.get(agent.id)
  return undefined
}

export interface NoticeAgent {
  id: string
  session?: Session | undefined
  inject?(message: UserMessage): void
}

export function deliverNotice(
  agent: NoticeAgent,
  message: UserMessage,
  logger?: Pick<Logger, 'warn'>,
): void {
  try {
    if (typeof agent.inject === 'function') {
      agent.inject(message)
      return
    }

    agent.session?.append('user/message', message, { surfaceOp: 'append' })
  } catch (error) {
    warnQuietly(
      logger,
      'auto-permit: notice delivery failed for %s (%s)',
      agent.id,
      errorTag(error),
    )
  }
}

export interface ExternalApprovalDecision {
  readonly source: 'cmd-permit' | 'auto-permit'
  readonly outcome: 'allowed' | 'deferred' | 'high-risk' | 'container-guard'
  readonly via?: string
  readonly category?: string
  readonly reason?: string
}

interface ApprovalDecisionRecorder {
  recordApprovalDecision(request: ApprovalRequest, decision: ExternalApprovalDecision): unknown
}

/** Report one external decision to an optional ACP provider; failures never change the outcome. */
function reportApprovalDecision(
  ctx: Context,
  req: ApprovalRequest,
  decision: ExternalApprovalDecision,
): void {
  try {
    const provider: unknown = ctx.get('acpProvider')
    if (typeof provider !== 'object' || provider === null) return
    const record = (provider as Partial<ApprovalDecisionRecorder>).recordApprovalDecision
    if (typeof record !== 'function') return
    record.call(provider, req, decision)
  } catch (error) {
    warnQuietly(ctx.logger, 'auto-permit: decision report failed (%s)', errorTag(error))
  }
}

interface CmdPermitLike {
  isHighRisk(command: string): boolean
  claim(command: string, mode: string): { via: string } | undefined
}

function isCmdPermitLike(value: unknown): value is CmdPermitLike {
  if (typeof value !== 'object' || value === null) return false
  return (
    typeof (value as { isHighRisk?: unknown }).isHighRisk === 'function' &&
    typeof (value as { claim?: unknown }).claim === 'function'
  )
}

function cmdPermitOf(value: unknown): CmdPermitLike | undefined {
  if (value === undefined || value === null) return undefined
  if (!isCmdPermitLike(value)) {
    throw new TypeError('cmdPermit.isHighRisk/claim are not functions')
  }
  return value
}

interface WorkingDirectoryLike {
  get(session: Session): string
}

function isWorkingDirectoryLike(value: unknown): value is WorkingDirectoryLike {
  if (typeof value !== 'object' || value === null) return false
  return typeof (value as { get?: unknown }).get === 'function'
}

function workingDirectoryOf(value: unknown, session: Session): string | undefined {
  if (value === undefined || value === null) return undefined
  if (!isWorkingDirectoryLike(value)) {
    throw new TypeError('workingDirectory.get is not a function')
  }
  return value.get(session)
}

interface SandboxPolicyLike {
  resolve(request: { session: Session }): {
    mode: 'read-only' | 'workspace-write' | 'danger-full-access'
    workspaceRoot: string
    additionalWritableRoots?: readonly string[]
  }
}

function isSandboxPolicyLike(value: unknown): value is SandboxPolicyLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'resolve' in value &&
    typeof value.resolve === 'function'
  )
}

function authorizedWritableRoots(value: unknown, session: Session): readonly string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!isSandboxPolicyLike(value)) throw new TypeError('sandboxPolicy.resolve is not a function')
  const policy = value.resolve({ session })
  if (policy.mode === 'read-only') return []
  if (policy.mode !== 'workspace-write')
    throw new Error(`sandbox policy has no bounded write scope: ${policy.mode}`)
  return [...new Set([policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])])]
}

function notify(
  logger: Pick<Logger, 'warn'>,
  agent: NoticeAgent,
  outcome: NoticeOutcome,
  command: string,
  reason?: string,
  detail?: NoticeDetail,
): void {
  deliverNotice(agent, buildNoticeMessage(outcome, command, reason, detail), logger)
}

async function answerExternalCommand(
  ctx: Context,
  req: ApprovalRequest,
  next: () => Promise<ApprovalOutcome>,
  external: ExternalCommandApprovalEvidence,
  settings: AutoPermitSettings,
  startedAt: number,
): Promise<ApprovalOutcome> {
  const session = sessionOf(ctx, req.agent)
  if (session === undefined) return next()
  const evidence = collectExternalEvidence(
    session,
    external,
    workingDirectoryOf(ctx.get('workingDirectory'), session),
  )
  const command = external.command.slice(0, 160)
  const cmdPermit = cmdPermitOf(ctx.get('cmdPermit'))
  const container = containerRisk(external.command)
  if (container !== undefined) {
    ctx.logger.info(
      'auto-permit: container boundary (%s) for external command, deferring to human: %s',
      container,
      command,
    )
    reportApprovalDecision(ctx, req, {
      source: 'auto-permit',
      outcome: 'container-guard',
      reason: container,
    })
    return next()
  }
  if (isHighRisk(external.command) || (cmdPermit?.isHighRisk(external.command) ?? false)) {
    ctx.logger.info('auto-permit: high-risk external command, deferring to human: %s', command)
    reportApprovalDecision(ctx, req, { source: 'auto-permit', outcome: 'high-risk' })
    return next()
  }

  const sandboxPolicy: unknown = ctx.get('sandboxPolicy')
  if (sandboxPolicy !== undefined && sandboxPolicy !== null) {
    if (!isSandboxPolicyLike(sandboxPolicy)) {
      throw new TypeError('sandboxPolicy.resolve is not a function')
    }
    const policy = sandboxPolicy.resolve({ session })
    if (policy.mode === 'danger-full-access') {
      ctx.logger.info(
        'auto-permit: unbounded external write scope, deferring to human: %s',
        command,
      )
      reportApprovalDecision(ctx, req, {
        source: 'auto-permit',
        outcome: 'deferred',
        reason: 'unbounded write access leaves no trusted write boundary',
      })
      return next()
    }
    evidence.authorizedWritableRoots =
      policy.mode === 'read-only'
        ? []
        : [...new Set([policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])])]
  }
  const claim = cmdPermit?.claim(external.command, external.sandboxPermissions)
  if (claim !== undefined) {
    ctx.logger.info('auto-permit: cmd-permit allowlisted (%s): %s', claim.via, command)
    reportApprovalDecision(ctx, req, { source: 'auto-permit', outcome: 'allowed', via: claim.via })
    return 'allowed-once'
  }

  evidence.matchedWrappers = matchTrustedWrappers(external.command, settings.trustedWrappers ?? {})
  const result = await judge(
    ctx,
    settings,
    evidence,
    session.id,
    req.signal,
    settings.timeoutMs,
    startedAt,
  )
  if (result.verdict === 'allow') {
    ctx.logger.info(
      'auto-permit: judge allowed external command after %d step(s): %s',
      result.steps ?? 1,
      command,
    )
    reportApprovalDecision(ctx, req, {
      source: 'auto-permit',
      outcome: 'allowed',
      ...(result.reason === undefined ? {} : { reason: result.reason }),
    })
    return 'allowed-once'
  }
  ctx.logger.info(
    'auto-permit: judge deferred external command to human [%s] (%s): %s',
    result.category ?? 'policy',
    result.reason ?? 'no reason recorded',
    command,
  )
  reportApprovalDecision(ctx, req, {
    source: 'auto-permit',
    outcome: 'deferred',
    ...(result.category === undefined ? {} : { category: result.category }),
    ...(result.reason === undefined ? {} : { reason: result.reason }),
  })
  return next()
}

export function apply(ctx: Context, config: RowConfig): void {
  const readSettings = registerSettings(ctx, config)

  const selfAllowed = new Set<string>()
  const chainApproved = new Set<string>()

  ctx.on(
    'approval/request',
    async (req: ApprovalRequest, next: () => Promise<ApprovalOutcome>) => {
      try {
        const startedAt = performance.now()
        const settings = readSettings()
        if (!routeConfigured(settings)) return await next()
        if (req.toolName !== 'bash' || req.callId === undefined) {
          const external = externalCommandEvidence(ctx, req)
          if (external === undefined) return await next()
          return await answerExternalCommand(ctx, req, next, external, settings, startedAt)
        }

        const session = sessionOf(ctx, req.agent)
        if (session === undefined) return await next()
        const agent: NoticeAgent = req.agent
        const recordChain = (outcome: ApprovalOutcome): ApprovalOutcome => {
          if (outcome === 'allowed-once' && req.callId !== undefined) {
            chainApproved.add(keyOf(session.id, req.callId))
          }
          return outcome
        }
        const rest = async (): Promise<ApprovalOutcome> => recordChain(await next())
        const rememberSelf = (): void => {
          if (req.callId !== undefined) selfAllowed.add(keyOf(session.id, req.callId))
        }

        const evidence = collectEvidence(
          session,
          req.callId,
          workingDirectoryOf(ctx.get('workingDirectory'), session),
        )
        if (evidence.call === undefined) return await rest()

        const command = evidence.call.command.slice(0, 160)

        const cmdPermit = cmdPermitOf(ctx.get('cmdPermit'))
        const container = containerRisk(evidence.call.command)
        const highRisk =
          isHighRisk(evidence.call.command) ||
          (cmdPermit?.isHighRisk(evidence.call.command) ?? false)
        if (highRisk) {
          ctx.logger.info(
            'auto-permit: high-risk shape (%s), deferring to human: %s',
            container ?? 'irreversible',
            command,
          )
          notify(
            ctx.logger,
            agent,
            container === undefined ? 'high-risk' : 'container-guard',
            command,
            container,
          )
          return await rest()
        }

        evidence.authorizedWritableRoots = authorizedWritableRoots(
          ctx.get('sandboxPolicy'),
          session,
        )

        const claim = cmdPermit?.claim(
          evidence.call.command,
          evidence.call.sandboxPermissions ?? '',
        )
        if (claim !== undefined) {
          ctx.logger.info('auto-permit: cmd-permit allowlisted (%s): %s', claim.via, command)
          notify(ctx.logger, agent, 'allowed-by-cmd-permit', command, claim.via)
          rememberSelf()
          return 'allowed-once'
        }

        evidence.matchedWrappers = matchTrustedWrappers(
          evidence.call.command,
          settings.trustedWrappers ?? {},
        )
        const replayable = evidence.exactRepeatSources.some(
          (priorCallId) =>
            chainApproved.has(keyOf(session.id, priorCallId)) &&
            !selfAllowed.has(keyOf(session.id, priorCallId)),
        )
        const mutableRepeat =
          replayable && isMutableFileDependent(evidence.call.command, evidence.matchedWrappers)
        if (mutableRepeat) {
          ctx.logger.info('auto-permit: repeat re-judged (mutable-file dependent): %s', command)
        }
        if (replayable && !mutableRepeat) {
          ctx.logger.info(
            'auto-permit: exact repeat of a chain-approved command, allowing: %s',
            command,
          )
          notify(ctx.logger, agent, 'allowed-by-memory', command)
          rememberSelf()
          return 'allowed-once'
        }

        const result = await judge(
          ctx,
          settings,
          evidence,
          session.id,
          req.signal,
          settings.timeoutMs,
          startedAt,
        )
        if (result.verdict === 'allow') {
          ctx.logger.info(
            'auto-permit: judge allowed after %d step(s), evidence [%s]: %s',
            result.steps ?? 1,
            (result.evidence ?? []).join(', ') || 'none',
            command,
          )
          notify(ctx.logger, agent, 'allowed', command, result.reason, {
            evidence: result.evidence,
          })
          rememberSelf()
          return 'allowed-once'
        }
        ctx.logger.info(
          'auto-permit: judge deferred to human [%s] after %d step(s), evidence [%s] (%s): %s',
          result.category ?? 'policy',
          result.steps ?? 1,
          (result.evidence ?? []).join(', ') || 'none',
          result.reason ?? 'no reason recorded',
          command,
        )
        notify(ctx.logger, agent, 'deferred', command, result.reason, {
          category: result.category,
          evidence: result.evidence,
        })
        return await rest()
      } catch (error) {
        ctx.logger.warn('auto-permit: answerer failed, deferring: %o', error)
        return next()
      }
    },

    true,
  )
}
