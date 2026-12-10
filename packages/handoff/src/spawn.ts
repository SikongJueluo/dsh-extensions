/**
 * Fresh-session spawn: the same factory chain the Web "New Session" button uses (`ctx.agents.create` with a mounted preset), plus the first prompt.
 * @module dsh-handoff/spawn
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, AgentOptions } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-title'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import { debugQuietly, errorTag, warnQuietly } from './diagnostics.js'
import { COMPLETE_MARKER, PACKAGE_NAME } from './identity.js'
import { bootstrapPrompt, deliveryPrompt } from './prompt.js'
import type { HandoffRuntime, PendingHandoff } from './pending.js'
import type { ModelChoice } from './choice.js'
import type { PresetKitShim } from './shims.js'
import { markSpawned, metaPathFor, writeReviewBound, writeWorkspaceCreated } from './meta.js'
import { canCreateDetached } from './workspace-create.js'
import { targetBriefDir } from './workspace.js'
import { defaultRoute, sessionRoute, toAgentOptions } from './selection.js'
import { mountedPreset } from './presets.js'

const TITLE_PREFIX = 'Handoff: '
const TITLE_TASK_LIMIT = 40

/** Mint a fresh session identity (the brand is compile-time only). */
function mintSessionId(): SessionId {
  return SessionId(crypto.randomUUID())
}

/** Copy the origin agent's model route into creation options (defined fields only). */
function inheritAgentOptions(ctx: Context, agent: Agent): AgentOptions | undefined {
  const route = sessionRoute(agent)
  const options = toAgentOptions(route)
  if (options === undefined) return undefined
  const maxTokens = agent.options.maxTokens
  return maxTokens === undefined ? options : { ...options, maxTokens }
}

/** Resolve the agent options for the fresh session per the confirmed choice. */
function resolveAgentOptions(
  ctx: Context,
  agent: Agent,
  choice: PendingHandoff['choice'],
): AgentOptions | undefined {
  if (choice.kind === 'model') {
    return toAgentOptions({
      provider: choice.provider,
      model: choice.model,
      ...(choice.reasoningEffort === undefined ? {} : { reasoningEffort: choice.reasoningEffort }),
    })
  }
  if (choice.kind === 'default') {
    return toAgentOptions(defaultRoute(ctx))
  }
  if (choice.kind === 'inherit') return inheritAgentOptions(ctx, agent)
  return undefined
}

/** The route a choice names, or `undefined` when the target preset is meant to pick it. */
function routeFor(
  ctx: Context,
  agent: Agent,
  choice: ModelChoice,
): { provider: string; model: string } | undefined {
  if (choice.kind === 'model') return choice
  if (choice.kind === 'default') return defaultRoute(ctx)
  if (choice.kind === 'inherit') return sessionRoute(agent)
  return undefined
}

/** The choice this preset can start from: a stale explicit route fails here, anything else degrades to the deployment default and then to the preset owning its model. */
function settleChoice(
  ctx: Context,
  pending: PendingHandoff,
  presetId: string | undefined,
  presetKit: PresetKitShim | undefined,
): ModelChoice {
  const choice = pending.choice
  if (presetId === undefined || presetKit === undefined) return choice
  const restricted = presetKit.policyFor(presetId)?.models?.allowProviders !== undefined
  const allowed = (candidate: ModelChoice): boolean => {
    if (candidate.kind === 'preset') return restricted
    const route = routeFor(ctx, pending.agent, candidate)
    return route !== undefined && presetKit.checkModel(presetId, route).allowed
  }
  if (allowed(choice)) return choice
  if (choice.kind === 'model') {
    const verdict = presetKit.checkModel(presetId, choice)
    throw new Error(verdict.reason ?? `模型路由不允许用于预设 ${presetId}`)
  }
  if (allowed({ kind: 'default' })) return { kind: 'default' }
  if (restricted) return { kind: 'preset' }
  throw new Error(`无法为预设 ${presetId} 解析允许的模型路由`)
}

/** Confirm the preset actually bound a policy-allowed model: only creation reveals it, because a restricted preset chooses its model itself. */
function boundRouteIssue(
  presetKit: PresetKitShim | undefined,
  presetId: string | undefined,
  restricted: boolean,
  agent: Agent,
): string | undefined {
  if (presetKit === undefined || presetId === undefined || !restricted) return undefined
  const current = agent.model.current()
  if (current === undefined) return `预设 ${presetId} 没有为会话绑定模型`
  const verdict = presetKit.checkModel(presetId, {
    provider: current.provider,
    model: current.model,
  })
  if (verdict.allowed) return undefined
  return `预设 ${presetId} 绑定的模型 ${current.provider}/${current.model} 不被策略允许：${verdict.reason ?? ''}`
}

async function rememberModel(rt: HandoffRuntime, pending: PendingHandoff): Promise<void> {
  if (!pending.rememberModel || rt.preferences === undefined) return
  const remembered = pending.choice.kind === 'preset' ? undefined : pending.choice
  if (remembered === undefined) return
  try {
    const stored = await rt.preferences.write(remembered)
    if (!stored) {
      rt.ctx.logger(PACKAGE_NAME).info('no storage domain; handoff model preference not remembered')
    }
  } catch (error) {
    rt.ctx
      .logger(PACKAGE_NAME)
      .warn('handoff model preference write failed', { error: String(error) })
    notifyOrigin(
      rt,
      pending,
      '[handoff] 本次选择未记住（偏好写入失败）。下次交接仍使用之前记住的模型。',
    )
  }
}

function titleFor(task: string): string {
  const tail = task.length > TITLE_TASK_LIMIT ? `${task.slice(0, TITLE_TASK_LIMIT)}…` : task
  return TITLE_PREFIX + tail
}

async function attachToWorkspace(
  rt: HandoffRuntime,
  pending: PendingHandoff,
  sessionId: SessionId,
  path: string,
): Promise<void> {
  const registry = rt.ctx.get('workspaceRegistry')
  if (registry === undefined) return
  try {
    let workspace: Awaited<ReturnType<typeof registry.resolveByPath>> = undefined
    if (pending.target.workspaceId !== undefined && path === pending.target.path) {
      workspace = registry.get(WorkspaceId(pending.target.workspaceId))
    } else {
      workspace = await registry.resolveByPath(path)
    }
    if (workspace === undefined) return
    await workspace.attachSession(sessionId)
  } catch (error) {
    rt.ctx
      .logger(PACKAGE_NAME)
      .warn('workspace attach failed; session stays ungrouped', { error: String(error) })
  }
}

/** Guard the spawn against a target that vanished between the pick and the brief's completion: `agents.create` itself accepts any absolute cwd, but a session rooted in a missing directory would be unusable. */
async function preflightTarget(rt: HandoffRuntime, pending: PendingHandoff): Promise<void> {
  if (pending.target.workspaceId === undefined) return
  const registry = rt.ctx.get('workspaceRegistry')
  if (registry === undefined) return
  const workspace = registry.get(WorkspaceId(pending.target.workspaceId))
  if (workspace === undefined) {
    throw new Error(`目标工作区已不在注册表中：${pending.target.title} (${pending.target.path})`)
  }
  if ((await workspace.status()) !== 'ok') {
    throw new Error(`目标工作区目录已不存在：${pending.target.title} (${pending.target.path})`)
  }
}

/** Copy the full brief into the target workspace (host-side write, so no sandbox applies) so the successor always has a readable local copy - the origin side may be a per-branch workspace directory that gets cleaned up. Failures degrade to referencing the origin file, which stays readable. */
async function copyBriefToTarget(
  rt: HandoffRuntime,
  path: string,
  title: string,
  briefName: string,
  full: string,
): Promise<string | undefined> {
  const dir = targetBriefDir(rt.config.dir, { path, title })
  const copy = `${dir}/${basename(briefName)}`
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(copy, `${full}\n`, 'utf8')
    return copy
  } catch (error) {
    rt.ctx
      .logger(PACKAGE_NAME)
      .warn('cross-workspace brief copy failed; referencing the origin file', {
        error: String(error),
        path: copy,
      })
    return undefined
  }
}

async function bindReview(
  rt: HandoffRuntime,
  pending: PendingHandoff,
  sessionId: string,
): Promise<{ runId: string; maxRounds: number } | undefined> {
  const triggers = rt.ctx.get('triggerBindings')
  const maxRounds = pending.review?.maxRounds ?? 5
  if (pending.review === undefined) return undefined
  if (triggers === undefined) {
    rt.ctx
      .logger(PACKAGE_NAME)
      .warn('auto-review requested but dsh-triggers is not mounted; spawning a plain handoff')
    notifyOrigin(
      rt,
      pending,
      '[handoff] 已按普通交接执行：请求了自动审核，但未挂载 dsh-triggers 插件。',
    )
    return undefined
  }
  try {
    const bound = await triggers.bindReviewLoop({
      task: pending.task,
      executorSession: sessionId,
      parentSession: String(pending.agent.id),
      maxRounds,
      autoDeliver: true,
    })
    await writeReviewBound(
      metaPathFor(pending.briefPath),
      {
        bindingId: bound.bindingId,
        runId: bound.runId,
        maxRounds,
      },
      rt.ctx.logger(PACKAGE_NAME),
    )
    rt.ctx.logger(PACKAGE_NAME).info('auto-review loop bound', {
      bindingId: bound.bindingId,
      runId: bound.runId,
      executor: sessionId,
      parent: String(pending.agent.id),
      maxRounds,
    })
    return { runId: bound.runId, maxRounds }
  } catch (error) {
    rt.ctx
      .logger(PACKAGE_NAME)
      .warn('auto-review bind failed; spawning a plain handoff', { error: String(error) })
    notifyOrigin(
      rt,
      pending,
      `[handoff] 自动审核绑定失败（${String(error)}），本次按普通交接执行。`,
    )
    return undefined
  }
}

/** Queue one visible notice line on the origin session (best effort). */
function notifyOrigin(rt: HandoffRuntime, pending: PendingHandoff, text: string): void {
  try {
    pending.agent.followup(
      createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      }),
    )
  } catch (error) {
    warnQuietly(
      rt.ctx.logger(PACKAGE_NAME),
      'handoff notice not delivered for %s (%s)',
      pending.briefPath,
      errorTag(error),
    )
  }
}

/** Turn on the execution shapes the confirmed card asked for; a missing service or a rejection costs a notice, never the handoff. */
async function openAgency(
  rt: HandoffRuntime,
  pending: PendingHandoff,
  agent: Agent,
): Promise<void> {
  if (pending.team) {
    const teams = rt.ctx.get('agentTeams')
    if (teams === undefined) {
      notifyOrigin(
        rt,
        pending,
        '[handoff] Agent team 未开启：宿主没有 agent-teams 服务，交接已继续。',
      )
    } else {
      try {
        await teams.setEnabled(agent, true)
      } catch (error) {
        warnQuietly(
          rt.ctx.logger(PACKAGE_NAME),
          'handoff team enable failed for %s (%s)',
          pending.briefPath,
          errorTag(error),
        )
        notifyOrigin(rt, pending, `[handoff] Agent team 开启失败（${errorTag(error)}），交接继续。`)
      }
    }
  }
  if (pending.goal) {
    const goals = rt.ctx.get('goals')
    if (goals === undefined) {
      notifyOrigin(rt, pending, '[handoff] Goal 未创建：宿主没有 goals 服务，交接已继续。')
    } else {
      try {
        goals.create(agent, { objective: pending.task })
      } catch (error) {
        warnQuietly(
          rt.ctx.logger(PACKAGE_NAME),
          'handoff goal create failed for %s (%s)',
          pending.briefPath,
          errorTag(error),
        )
        notifyOrigin(rt, pending, `[handoff] Goal 创建失败（${errorTag(error)}），交接继续。`)
      }
    }
  }
}

/**
 * Hand the brief to an existing session: queue it as one user message, then tell the origin.
 * @returns the target session id.
 */
export async function deliverHandoff(
  rt: HandoffRuntime,
  pending: PendingHandoff,
  rawBrief: string,
): Promise<string> {
  const delivery = pending.delivery
  if (delivery === undefined) throw new Error('delivery target was not recorded')
  const controller = rt.ctx.get('sessionController')
  if (controller === undefined) throw new Error('宿主没有 session-controller，无法投递到已有会话')
  const stripped = rawBrief.split(COMPLETE_MARKER)[0] ?? rawBrief
  const full = stripped.trimEnd()
  const brief =
    full.length <= rt.maxBriefChars
      ? full
      : `${full.slice(0, rt.maxBriefChars)}\n\n[handoff] 简报超长，已截断至 ${rt.maxBriefChars} 字符；完整内容见 ${pending.briefPath}`
  await controller.prompt(
    {
      sessionId: SessionId(delivery.sessionId),
      requestId: brandString<SessionRequestId>(delivery.requestId),
      mode: 'queue',
      content: [{ type: 'text', text: deliveryPrompt(pending, brief) }],
    },
    new AbortController().signal,
  )
  await markSpawned(metaPathFor(pending.briefPath))
  notifyOrigin(
    rt,
    pending,
    `[handoff] 已交接给 ${delivery.title ?? '(无标题会话)'}（${delivery.sessionId}），简报：${pending.briefPath}。`,
  )
  rt.ctx.logger(PACKAGE_NAME).info('handoff delivered to an existing session', {
    origin: String(pending.agent.id),
    session: delivery.sessionId,
    briefPath: pending.briefPath,
    requestId: delivery.requestId,
  })
  return delivery.sessionId
}

/** What a creation round produced, in the shape both the sidecar and the spawn flow need. */
interface CreatedWorkspaceState {
  readonly path: string
  readonly name?: string
  readonly bookmark?: string
  readonly baseChange?: string
  readonly vcs?: 'git' | 'jj'
}

/** Create the workspace before any session exists (jj only); throws with the partial artifacts named. */
async function createDetachedWorkspace(
  ctx: Context,
  source: PendingHandoff,
  request: { name?: string; from?: string },
): Promise<CreatedWorkspaceState> {
  const worktrees = ctx.get('worktrees')
  if (worktrees?.createDetached === undefined) throw new Error('no detached workspace entry point')
  const created = await worktrees.createDetached({
    sessionId: String(source.agent.id),
    cwd: source.target.path,
    ...(request.name === undefined ? {} : { name: request.name }),
    from: request.from ?? '@-',
  })
  return {
    path: created.path,
    ...(created.workspace === undefined ? {} : { name: created.workspace }),
    ...(created.bookmark === undefined ? {} : { bookmark: created.bookmark }),
    ...(created.baseChange === undefined ? {} : { baseChange: created.baseChange }),
    ...(created.vcs === undefined ? {} : { vcs: created.vcs }),
  }
}

/** Whether a detached attempt failed because the repository needs the stock Git order instead. */
function isDetachedUnsupported(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'DETACHED_WORKSPACE_NEEDS_JJ'
  )
}

/** Create the workspace from the fresh session (stock Git runtime); throws after the session exists. */
async function createWorkspaceFromSession(
  ctx: Context,
  agent: Agent,
  request: { name?: string; from?: string },
): Promise<CreatedWorkspaceState> {
  const worktrees = ctx.get('worktrees')
  if (worktrees?.create === undefined) throw new Error('no workspace creation entry point')
  const created = await worktrees.create(agent, {
    ...(request.name === undefined ? {} : { name: request.name }),
    ...(request.from === undefined ? {} : { from: request.from }),
  })
  return {
    path: created.path,
    ...(created.vcs === undefined ? {} : { vcs: created.vcs }),
    ...(request.name === undefined ? {} : { name: request.name }),
  }
}

/**
 * Create the fresh session and hand it the brief as its first turn.
 * @returns the new session id.
 */
export async function spawnHandoff(
  rt: HandoffRuntime,
  pending: PendingHandoff,
  rawBrief: string,
): Promise<SessionId> {
  const { ctx } = rt
  const creation = pending.createWorkspace
  const needsCreation = creation !== undefined && pending.workspaceCreated === undefined
  if (!needsCreation) await preflightTarget(rt, pending)

  let created: CreatedWorkspaceState | undefined = pending.workspaceCreated
  const ownDirectory = pending.target.path === pending.cwd
  if (needsCreation && creation !== undefined && ownDirectory && canCreateDetached(ctx)) {
    try {
      created = await createDetachedWorkspace(ctx, pending, creation)
    } catch (error) {
      if (!isDetachedUnsupported(error))
        throw new Error(`新建工作区失败：${String(error)}`, { cause: error })
    }
    if (created !== undefined) {
      await writeWorkspaceCreated(metaPathFor(pending.briefPath), created, ctx.logger(PACKAGE_NAME))
    }
  }

  const sessionId = mintSessionId()
  const preset = await mountedPreset(ctx, pending.agent, pending.preset)
  const presetKit = ctx.get('presetKit')
  const choice = settleChoice(ctx, pending, preset.id, presetKit)
  const agentOptions = resolveAgentOptions(ctx, pending.agent, choice)
  const policy = preset.id === undefined ? undefined : presetKit?.policyFor(preset.id)
  const restricted = policy?.models?.allowProviders !== undefined

  const handle: AgentHandle = await ctx.agents.create({
    sessionId,
    ...(agentOptions !== undefined ? { agentOptions } : {}),
    meta: {
      cwd: created?.path ?? pending.target.path,
      ...(preset.id !== undefined ? { agentPreset: preset.id } : {}),
    },
    ...(preset.setup !== undefined ? { setup: preset.setup } : {}),
  })

  if (needsCreation && created === undefined && creation !== undefined) {
    try {
      created = await createWorkspaceFromSession(ctx, handle.agent, creation)
    } catch (error) {
      await handle.dispose()
      throw new Error(`新建工作区失败：${String(error)}（会话 ${sessionId} 已停止）`, {
        cause: error,
      })
    }
    await writeWorkspaceCreated(metaPathFor(pending.briefPath), created, ctx.logger(PACKAGE_NAME))
  }

  const targetPath = created?.path ?? pending.target.path
  const targetTitle = created?.name ?? pending.target.title
  const stripped = rawBrief.split(COMPLETE_MARKER)[0] ?? rawBrief
  const full = stripped.trimEnd()
  const copiedPath =
    created === undefined && !pending.crossWorkspace
      ? undefined
      : await copyBriefToTarget(rt, targetPath, targetTitle, basename(pending.briefPath), full)
  const briefRef = copiedPath ?? pending.briefPath
  const brief =
    full.length <= rt.maxBriefChars
      ? full
      : `${full.slice(0, rt.maxBriefChars)}\n\n[handoff] 简报超长，已截断至 ${rt.maxBriefChars} 字符；完整内容见 ${briefRef}`

  const boundIssue = boundRouteIssue(presetKit, preset.id, restricted, handle.agent)
  if (boundIssue !== undefined) {
    await handle.dispose()
    throw new Error(`${boundIssue}（会话 ${String(sessionId)} 已停止，宿主保留其持久化记录）`)
  }
  await markSpawned(metaPathFor(pending.briefPath))
  await rememberModel(rt, pending)
  await attachToWorkspace(rt, pending, sessionId, targetPath)
  const review = await bindReview(rt, pending, sessionId)

  await openAgency(rt, pending, handle.agent)

  const promptPending =
    created === undefined
      ? pending
      : { ...pending, crossWorkspace: true, target: { path: targetPath, title: targetTitle } }

  handle.agent.followup(
    createUserMessage({
      content: [{ type: 'text', text: bootstrapPrompt(promptPending, brief, review) }],
      source: { kind: 'user' },
    }),
  )

  try {
    ctx.get('sessionTitle')?.rename(handle.agent.session, titleFor(pending.task))
  } catch (error) {
    debugQuietly(
      ctx.logger(PACKAGE_NAME),
      'handoff session title not set for %s (%s)',
      String(sessionId),
      errorTag(error),
    )
  }

  ctx.logger(PACKAGE_NAME).info('handoff session spawned', {
    origin: String(pending.agent.id),
    session: String(sessionId),
    briefPath: pending.briefPath,
    ...(copiedPath === undefined ? {} : { briefCopy: copiedPath }),
    target: targetPath,
    ...(created?.name === undefined ? {} : { workspace: created.name }),
    preset: preset.id ?? '(none)',
  })
  return sessionId
}
