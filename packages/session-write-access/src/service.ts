/** @module dsh-session-write-access/service */
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import type { SandboxPolicyRequest } from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { ToolExecutionInput } from '@deepseek-ai/dsh-tools'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { AccessError, AccessStore } from './access.js'
import type {
  AccessStatus,
  DecisionResult,
  RemoveResult,
  RequestResult,
  SessionFacts,
} from './access.js'
import { registerWriteAccessChannel } from './channel.js'
import {
  Config as ConfigSchema,
  assertDeploymentRootsSafe,
  resolveConfiguredWorkspaceRoot,
  resolveProtectedRoots,
} from './config.js'
import type { Config } from './config.js'
import { ACCESS_DOMAIN, SESSION_WRITE_ACCESS_DOMAIN } from './domain.js'
import type { ForkRecord, RequestRecord } from './domain.js'
import { canonicalDirectory, pathContains, vcsMetadataRoots } from './paths.js'
import { applyGroupPolicy } from './policy.js'
import { registerWriteAccessTools } from './tools.js'

/** One session's browser-facing write scope, including deployment facts. */
export interface WriteScopeView extends AccessStatus {
  deploymentRoots: readonly string[]
  defaultMode: SandboxMode
  effectiveMode: SandboxMode
  forks: ForkRecord[]
}

/** Failure raised when a second plugin Fork starts while one is settling. */
export class ForkBusyError extends AccessError {
  constructor() {
    super(
      'FORK_BUSY',
      'another Fork is initializing; wait for it to finish before starting another',
    )
  }
}

/** The policy service (`sandboxPolicy`) and owner of the persistent store. */
export class SessionWriteAccessPolicy extends SandboxPolicyService {
  static Config = ConfigSchema
  static inject = ['sessionProjections', 'storageDomain']

  private access: AccessStore | undefined
  private readonly protectedRoots: readonly string[]
  private readonly configuredWorkspaceRoot: string | undefined
  private readonly held = new Map<string, { cwd?: string }>()
  private readonly awaitingApproval = new Set<string>()
  private readonly blocked = new Map<string, string>()
  private readonly writeRootGrants = new Map<
    string,
    { projection: string; root: string; disposers: readonly (() => void)[] }
  >()
  private forkActive = false
  private domainOwned = false
  private domain: Domain<typeof SESSION_WRITE_ACCESS_DOMAIN> | undefined

  constructor(ctx: Context, config: Config) {
    super(ctx, config)
    this.protectedRoots = resolveProtectedRoots(config)
    this.configuredWorkspaceRoot = resolveConfiguredWorkspaceRoot(config)
    assertDeploymentRootsSafe(config, this.protectedRoots)
  }

  protected async [Service.init](): Promise<void> {
    const facility = this.ctx.storageDomain
    const existing = facility.get(ACCESS_DOMAIN)
    const domain =
      existing === undefined
        ? await facility.open(SESSION_WRITE_ACCESS_DOMAIN)
        : // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A24: `DomainFacility.get` is the SDK's untyped diagnostic surface by design (only `open` is typed, and it rejects an already-open domain on hot reload), so the reuse path has no typed handle.
          (existing as unknown as Domain<typeof SESSION_WRITE_ACCESS_DOMAIN>)
    this.domain = domain
    this.domainOwned = existing === undefined
    this.access = new AccessStore(
      {
        groups: domain.table('groups'),
        members: domain.table('members'),
        requests: domain.table('requests'),
        forks: domain.table('forks'),
      },
      {
        protectedRoots: this.protectedRoots,
        workspaceFallback: this.configuredWorkspaceRoot,
        lookup: (sessionId) => this.lookupSession(sessionId),
      },
    )
    this.access.auditProtectedState()
    await this.access.reconcileForks()
    this.ctx.effect(() => () => this.closeDomain(), 'session-write-access domain')
    this.ctx.on('agent/created', async ({ agent }) => {
      await this.attributeSession(agent.session.id, agent.session.header)
    })
    this.ctx.on('agent/pre-step', async ({ agent }, next) => {
      const sessionId = agent.session.id
      if (this.blocked.has(sessionId)) return { kind: 'reject' as const }
      if (this.access?.member(sessionId) === undefined) {
        try {
          await this.ensureSession(sessionId)
        } catch (error) {
          this.blocked.set(sessionId, error instanceof Error ? error.message : String(error))
          return { kind: 'reject' as const }
        }
      }
      if (this.access?.member(sessionId) === undefined) return { kind: 'reject' as const }
      return next()
    })
    await super[Service.init]()
    registerWriteAccessChannel(this.ctx, this)
    this.ctx.on('working-directory/access', async (request, next) => {
      const directory = await next()
      this.syncWriteRoots(request.agent)
      return directory
    })
    this.ctx.on('agent/disposed', ({ agent }) => {
      this.releaseWriteRoots(agent.session.id)
    })
    this.ctx.effect(
      () => () => {
        for (const sessionId of this.writeRootGrants.keys()) this.releaseWriteRoots(sessionId)
      },
      'session-write-access: VCS write roots',
    )
    this.ctx.inject(['systemPrompt'], (scope) => {
      scope.systemPrompt.context({
        name: 'sandbox:write-access',
        order: scope.systemPrompt.getContextOrder('SANDBOX_POLICY') + 1,
        text: (context) => {
          const session = context.agent?.session
          if (session === undefined || this.access?.member(session.id) === undefined) return ''
          return 'Persistent session write access: extra writable directories for this session are user-managed and persist across restarts; filesystem tools and confined shell share the same list. When a write outside the workspace is denied, call write_access_status, then write_access_request with the exact absolute directory and a short reason. Only the user can add, approve, or revoke a directory in the write-scope panel.'
        },
      })
    })
    this.ctx.inject(['tools'], (scope) => {
      registerWriteAccessTools(scope, this)
    })
    this.ctx.inject(['agents'], (scope) => {
      for (const agent of scope.agents.list()) {
        this.attributeSession(agent.session.id, agent.session.header).catch((error: unknown) => {
          this.ctx
            .logger('session-write-access')
            .warn('could not attribute an already-live session', {
              sessionId: agent.session.id,
              error: String(error),
            })
        })
      }
    })
  }

  private async closeDomain(): Promise<void> {
    const domain = this.domain
    this.domain = undefined
    if (domain !== undefined && this.domainOwned) await domain.close()
  }

  /** Read one persisted session header for cold child attribution. */
  private async lookupSession(sessionId: string): Promise<SessionFacts | undefined> {
    const query = this.ctx.get('sessionQuery')
    if (query === undefined) return undefined
    try {
      const observation = await query.observeSession(SessionId(sessionId))
      const header = observation.header
      return {
        sessionId,
        ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
        ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
        ...(header.origin === undefined ? {} : { origin: header.origin }),
      }
    } catch {
      return undefined
    }
  }

  /** Attribute one created Agent before its first step. A parent failure rejects creation: the session never runs with incomplete permissions. */
  private async attributeSession(
    sessionId: string,
    header: { cwd?: string; parentSession?: SessionId; origin?: 'subagent'; isSeeded: boolean },
  ): Promise<void> {
    const access = this.access
    if (access === undefined)
      throw new Error('session-write-access: policy store is not initialized')
    const facts: SessionFacts = {
      sessionId,
      ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
      ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
      ...(header.origin === undefined ? {} : { origin: header.origin }),
    }
    try {
      if (header.origin === 'subagent') {
        await access.ensureChildSession(facts)
      } else if (header.isSeeded && this.forkActive && access.member(sessionId) === undefined) {
        this.held.set(sessionId, header.cwd === undefined ? {} : { cwd: header.cwd })
        return
      } else {
        await access.ensureRootSession(facts)
      }
      this.blocked.delete(sessionId)
    } catch (error) {
      this.blocked.set(sessionId, error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  /**
   * Fork through the public Session Controller, then publish the new group. While the host call is in flight, seeded root sessions are held at `agent/pre-step`; attribution uses only the id the host returns.
   * @param sessionId - source session.
   * @param atSeq - optional inclusive event boundary.
   * @returns the new session id after its group is durable.
   */
  async forkSession(sessionId: string, atSeq?: number): Promise<{ sessionId: string }> {
    const access = this.requireAccess()
    if (this.forkActive) throw new ForkBusyError()
    if (access.requireMember(sessionId).member.role !== 'root') {
      throw new AccessError(
        'NOT_FORKABLE',
        'fork a root session; a local subagent shares its family group already',
      )
    }
    this.forkActive = true
    let fork: ForkRecord | undefined
    let childId: string | undefined
    try {
      fork = await access.beginFork(sessionId)
      const controller = this.ctx.get('sessionController')
      if (controller === undefined)
        throw new Error('session-write-access: sessionController is unavailable; cannot fork')
      const created = await controller.fork({
        sessionId: SessionId(sessionId),
        ...(atSeq === undefined ? {} : { atSeq }),
      })
      childId = String(created.sessionId)
      await access.commitFork(fork.forkId, childId)
      return { sessionId: childId }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const hostSucceeded = childId !== undefined
      const reported = childId ?? detailSessionId(error, sessionId)
      if (fork !== undefined && hostSucceeded && reported !== undefined) {
        let applied = false
        try {
          await access.recordForkTarget(fork.forkId, reported)
          await access.reconcileForks()
          applied = this.forkGrantsApplied(reported, fork)
        } catch (recoveryError) {
          this.warnRecoveryFailure(
            'could not finalize the Fork target; checking the created session before cleanup',
            { sessionId: reported, forkId: fork.forkId },
            recoveryError,
          )
        }
        if (applied) {
          try {
            await access.reconcileForks()
          } catch (recoveryError) {
            this.warnRecoveryFailure(
              'Fork grants are applied but the Fork record could not be reconciled; returning the created session',
              { sessionId: reported, forkId: fork.forkId },
              recoveryError,
            )
          }
          return { sessionId: reported }
        }
        let aborted = false
        try {
          await access.abortFork(fork.forkId, reported)
          aborted = true
        } catch {
          aborted = false
        }
        if (!aborted) {
          throw new Error(
            `Fork created session ${reported}; its inherited directories are not confirmed and the Fork record ` +
              `could not be finalized: ${message}. Inspect the write-scope panel before using it.`,
            { cause: error },
          )
        }
        const stillApplied = this.forkGrantsPresent(reported, fork)
        if (stillApplied) {
          throw new Error(
            `Fork created session ${reported}; cleanup left its inherited directories applied and the Fork record ` +
              `failed: ${message}. Inspect the write-scope panel before using it.`,
            { cause: error },
          )
        }
        try {
          await access.ensureRootSession({
            sessionId: reported,
            ...this.held.get(reported),
          })
        } catch (recoveryError) {
          this.warnRecoveryFailure(
            'could not give the Fork-created session its default workspace after cleanup; it stays unattributed',
            { sessionId: reported, forkId: fork.forkId },
            recoveryError,
          )
        }
        throw new Error(
          `Fork created session ${reported} but its inherited directories could not be committed: ${message}. ` +
            'It has the default workspace only.',
          { cause: error },
        )
      }
      if (fork !== undefined) {
        if (reported !== undefined) {
          try {
            await access.recordForkFailure(fork.forkId, reported)
          } catch (recoveryError) {
            this.warnRecoveryFailure(
              'could not mark the failed Fork target; cleanup continues',
              { sessionId: reported, forkId: fork.forkId },
              recoveryError,
            )
          }
          try {
            await access.ensureRootSession({
              sessionId: reported,
              ...this.held.get(reported),
            })
          } catch (recoveryError) {
            this.warnRecoveryFailure(
              'could not give the Fork-created session its default workspace; it stays unattributed',
              { sessionId: reported, forkId: fork.forkId },
              recoveryError,
            )
          }
          throw new Error(
            `Fork failed after creating session ${reported}: ${message}. It has the default workspace only and ` +
              'did not inherit the captured grants.',
            { cause: error },
          )
        }
        await access.failFork(fork.forkId)
      }
      throw error
    } finally {
      await this.releaseHeld(childId)
    }
  }

  /** Release held Fork candidates; a non-target seeded session gets a fresh default group. */
  private async releaseHeld(claimedId: string | undefined): Promise<void> {
    this.forkActive = false
    const pending = [...this.held.entries()]
    this.held.clear()
    for (const [sessionId, facts] of pending) {
      if (sessionId === claimedId) continue
      try {
        await this.requireAccess().ensureRootSession({ sessionId, ...facts })
      } catch (error) {
        this.blocked.set(sessionId, error instanceof Error ? error.message : String(error))
        this.ctx
          .logger('session-write-access')
          .warn('could not attribute a session created during Fork; its steps stay refused', {
            sessionId,
            error: String(error),
          })
      }
    }
  }

  private requireAccess(): AccessStore {
    if (this.access === undefined)
      throw new Error('session-write-access: policy store is not initialized')
    return this.access
  }

  /** Best-effort recovery warning: a throwing log exporter must not change the recovery outcome. */
  private warnRecoveryFailure(
    message: string,
    details: { sessionId: string; forkId: string },
    error: unknown,
  ): void {
    try {
      this.ctx.logger('session-write-access').warn(message, {
        ...details,
        errorCode: failureCode(error),
      })
    } catch {
      return undefined
    }
  }

  /** Whether the target has a group carrying every directory captured by the Fork. */
  private forkGrantsApplied(targetSessionId: string, fork: ForkRecord): boolean {
    const member = this.access?.member(targetSessionId)
    if (member === undefined) return false
    return this.forkGrantsPresent(targetSessionId, fork)
  }

  /** Whether an orphan group still carries the Fork's captured directories. */
  private forkGrantsPresent(targetSessionId: string, fork: ForkRecord): boolean {
    const group = this.access?.group(targetSessionId)
    if (group === undefined) return false
    return fork.grants.every((path) => group.grants.some((grant) => grant.path === path))
  }

  /**
   * Attribute a live session on demand. Used by the tools and the browser route so a session whose creation raced plugin initialization can still be managed; an unknown session is refused rather than guessed.
   * @param sessionId - live session to attribute.
   */
  async ensureSession(sessionId: string): Promise<void> {
    const access = this.requireAccess()
    if (access.member(sessionId) !== undefined) {
      access.requireMember(sessionId)
      return
    }
    const live = this.ctx.get('agents')?.get(SessionId(sessionId))
    if (live === undefined) {
      throw new AccessError(
        'NOT_ATTRIBUTED',
        `session ${JSON.stringify(sessionId)} is not live and has no write-access group`,
      )
    }
    await this.attributeSession(sessionId, live.session.header)
  }

  /** Resolve one capability call: the stock mode and workspace, plus the family's recorded workspace and grants. A child never gains a writable root from its own cwd: an unattributed child refuses to resolve, while an unattributed root keeps the stock policy for its own workspace. */
  override resolve(request: SandboxPolicyRequest = {}): SandboxExecutionPolicy {
    const base = super.resolve(request)
    const session = request.session
    if (
      base.mode === 'workspace-write' &&
      session?.header.cwd === undefined &&
      this.configuredWorkspaceRoot === undefined
    ) {
      throw new Error(
        'session-write-access: this call has no session cwd and the deployment configures no workspaceRoot; ' +
          'refusing to derive a writable workspace from the process cwd',
      )
    }
    if (session === undefined || this.access === undefined) return base
    const member = this.access.member(session.id)
    if (member === undefined) {
      if (session.header.origin === 'subagent') {
        throw new Error(
          `session-write-access: subagent ${JSON.stringify(session.id)} has no committed write-access group yet; ` +
            'refusing to resolve its cwd as a writable root',
        )
      }
      return base
    }
    const group = this.access.group(member.groupId)
    if (group === undefined) {
      throw new Error(
        `session-write-access: group ${JSON.stringify(member.groupId)} is missing; refusing to resolve a partial policy`,
      )
    }
    return applyGroupPolicy(base, group, this.effectiveRoot(session, group.workspaceRoot))
  }

  /** The workspace this call may write: the physical directory the last directory event admitted, else the ceiling. */
  private effectiveRoot(session: Session, ceiling: string): string {
    if (session.header.origin !== 'subagent') return ceiling
    const working = this.ctx.get('workingDirectory')
    if (working === undefined) return ceiling
    const granted = this.writeRootGrants.get(session.id)
    return granted !== undefined && granted.projection === working.get(session)
      ? granted.root
      : ceiling
  }

  /** Keep one subagent's VCS metadata grants aligned with the directory it currently works in. */
  private syncWriteRoots(agent: Agent): void {
    const session = agent.session
    const member =
      session.header.origin === 'subagent' ? this.access?.member(session.id) : undefined
    const group = member === undefined ? undefined : this.access?.group(member.groupId)
    const previous = this.writeRootGrants.get(session.id)
    if (group === undefined) {
      if (previous !== undefined) this.releaseWriteRoots(session.id)
      return
    }
    const working = this.ctx.get('workingDirectory')
    const projection = working?.get(session) ?? ''
    const root = this.admittedRoot(projection, group.workspaceRoot)
    if (previous?.projection === projection && previous.root === root) return
    if (previous !== undefined) this.releaseWriteRoots(session.id)
    const disposers =
      root === group.workspaceRoot
        ? []
        : vcsMetadataRoots(group.workspaceRoot).map((directory) =>
            this.registerWritableRoot(session, directory),
          )
    this.writeRootGrants.set(session.id, { projection, root, disposers })
  }

  /** A symlinked or unavailable directory never narrows the boundary: only a physical child of the ceiling does. */
  private admittedRoot(projection: string, ceiling: string): string {
    if (projection === '') return ceiling
    try {
      const physical = canonicalDirectory(projection)
      return pathContains(ceiling, physical) ? physical : ceiling
    } catch {
      return ceiling
    }
  }

  private releaseWriteRoots(sessionId: string): void {
    const granted = this.writeRootGrants.get(sessionId)
    if (granted === undefined) return
    this.writeRootGrants.delete(sessionId)
    for (const dispose of granted.disposers) dispose()
  }

  /** The browser/tool read model for one session. */
  view(sessionId: string): WriteScopeView {
    const access = this.requireAccess()
    const status = access.status(sessionId)
    const live = this.ctx.get('agents')?.get(SessionId(sessionId))
    const forks = access
      .forks()
      .filter((fork) => fork.sourceSessionId === sessionId)
      .toSorted((left, right) => right.createdAt - left.createdAt)
      .slice(0, 5)
    return {
      ...status,
      pending: status.pending.filter((request) => !this.awaitingApproval.has(request.requestId)),
      deploymentRoots: this.additionalWritableRoots ?? [],
      defaultMode: this.defaultMode,
      effectiveMode:
        live === undefined ? this.defaultMode : this.resolve({ session: live.session }).mode,
      forks,
    }
  }

  /** Add a directory as the user; returns the refreshed view. */
  async addDirectory(
    sessionId: string,
    path: string,
  ): Promise<WriteScopeView & { coveredBy?: string }> {
    const result = await this.requireAccess().addGrant(sessionId, path)
    return {
      ...this.view(sessionId),
      ...(result.coveredBy === undefined ? {} : { coveredBy: result.coveredBy }),
    }
  }

  /** Revoke one directory as the user; returns the refreshed view. */
  async removeDirectory(
    sessionId: string,
    path: string,
  ): Promise<WriteScopeView & { removed: boolean; stillCoveredBy?: string }> {
    const result: RemoveResult = await this.requireAccess().removeGrant(sessionId, path)
    return {
      ...this.view(sessionId),
      removed: result.removed,
      ...(result.stillCoveredBy === undefined ? {} : { stillCoveredBy: result.stillCoveredBy }),
    }
  }

  /** Submit an Agent request; returns the pending record (or the existing grant). */
  async requestDirectory(sessionId: string, path: string, reason: string): Promise<RequestResult> {
    return this.requireAccess().request(sessionId, path, reason)
  }

  /**
   * Block a request on the Host approval seam until the user answers, then commit
   * that answer; `unavailable` means no interactive channel answered and the
   * caller keeps the non-blocking pending flow.
   * @param request - the pending request this answer settles.
   * @param options - the asking tool, its agent, call and cancellation signal.
   * @returns how the request settled.
   */
  async awaitApproval(
    request: RequestRecord,
    options: {
      toolName: string
      agent: Agent | undefined
      callId: ToolExecutionInput['callId']
      signal: AbortSignal
    },
  ): Promise<'allow' | 'deny' | 'cancelled' | 'unavailable'> {
    const approval = this.ctx.get('approval')
    if (approval === undefined || options.agent === undefined) return 'unavailable'
    this.awaitingApproval.add(request.requestId)
    try {
      let outcome: ApprovalOutcome
      try {
        outcome = await approval.request({
          agent: options.agent,
          toolName: options.toolName,
          callId: options.callId,
          reason: `write access under ${request.path}: ${request.reason}`,
          displayReason: {
            en: `Allow write access to ${request.path}? The directory stays writable for this session until you revoke it in the write-scope panel.`,
            zh: `允许写入目录 ${request.path}？该目录会保持可写，直到你在「写入范围」面板撤销。`,
          },
          signal: options.signal,
        })
      } catch {
        return 'unavailable'
      }
      if (outcome === 'allowed-once') {
        await this.requireAccess().decideCurrent(request.requestId, 'allow')
        return 'allow'
      }
      if (outcome === 'rejected') {
        await this.requireAccess().decideCurrent(request.requestId, 'deny')
        return 'deny'
      }
      return outcome === 'cancelled' ? 'cancelled' : 'unavailable'
    } finally {
      this.awaitingApproval.delete(request.requestId)
    }
  }

  /** Apply a user decision and return the refreshed view plus the decision. */
  async decideRequest(
    sessionId: string,
    requestId: string,
    decision: 'allow' | 'deny',
    expectedRevision: number,
  ): Promise<WriteScopeView & { decision: DecisionResult }> {
    const result = await this.requireAccess().decide(
      sessionId,
      requestId,
      decision,
      expectedRevision,
    )
    return { ...this.view(sessionId), decision: result }
  }
}

/** Read the created-session id a Remote failure carries in its details. */
function detailSessionId(error: unknown, sourceSessionId: string): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const details = (error as { details?: unknown }).details
  if (typeof details !== 'object' || details === null) return undefined
  const sessionId = (details as { sessionId?: unknown }).sessionId
  return typeof sessionId === 'string' && sessionId.length > 0 && sessionId !== sourceSessionId
    ? sessionId
    : undefined
}

function failureCode(error: unknown): string {
  if (error instanceof AccessError) return error.code
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/u.test(code)) return code
  }
  return error instanceof Error ? error.name : typeof error
}

export default SessionWriteAccessPolicy
