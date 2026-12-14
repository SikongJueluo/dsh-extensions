/**
 * Workspace roster and target resolution for cross-workspace handoffs.
 * @module dsh-handoff/workspace
 */
import { realpath } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { DEFAULT_BRIEF_DIR } from './identity.js'

/** The registry service face this module consumes (absent in minimal compositions). */
type Registry = Context['workspaceRegistry']
/** One registry entity, as narrowly as we use it. */
type WorkspaceEntity = NonNullable<Awaited<ReturnType<Registry['resolveByPath']>>>

/** One workspace row as pickers show it (browser wire and question card alike). */
export interface WorkspaceSummary {
  readonly id: string
  readonly title: string
  readonly path: string
  readonly missing: boolean
}

/** Where the fresh session should live. */
export interface HandoffTarget {
  readonly workspaceId?: string
  readonly path: string
  readonly title: string
}

/** Everything the pickers need, snapshotted at command time. */
export interface WorkspaceRoster {
  readonly origin: WorkspaceSummary
  readonly others: readonly WorkspaceSummary[]
}

/** Final path segment, for titling an unregistered origin cwd. */
function lastSegment(path: string): string {
  const parts = path.split('/').filter((segment) => segment.length > 0)
  return parts.at(-1) ?? path
}

/** One entity row with a live directory check. */
async function summarize(entity: WorkspaceEntity): Promise<WorkspaceSummary> {
  let missing = false
  try {
    missing = (await entity.status()) !== 'ok'
  } catch {
    missing = true
  }
  return { id: String(entity.id), title: entity.title, path: entity.path, missing }
}

/** The workspace the origin cwd belongs to: registry-resolved when registered, the bare cwd otherwise. The plain handoff needs only this one row, so nothing else is listed or probed. */
export async function snapshotOrigin(ctx: Context, cwd: string): Promise<WorkspaceSummary> {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return { id: '', title: lastSegment(cwd), path: cwd, missing: false }
  const originEntity = await registry.resolveByPath(cwd)
  if (originEntity === undefined) {
    return { id: '', title: lastSegment(cwd), path: cwd, missing: false }
  }
  return summarize(originEntity)
}

/** Every other registered workspace relative to one origin id, each with a `status()` precheck. */
export async function snapshotOthers(
  ctx: Context,
  originId: string,
): Promise<readonly WorkspaceSummary[]> {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return []
  const entities = registry.list().filter((entity) => String(entity.id) !== originId)
  return Promise.all(entities.map((entity) => summarize(entity)))
}

/** Snapshot the roster for one origin cwd: its own workspace (registry-resolved when registered, the bare cwd otherwise) plus every other registered workspace. Compositions without the registry service get an origin-only roster, which reproduces today's behavior. */
export async function snapshotRoster(ctx: Context, cwd: string): Promise<WorkspaceRoster> {
  const origin = await snapshotOrigin(ctx, cwd)
  return { origin, others: await snapshotOthers(ctx, origin.id) }
}

/** One registered workspace row by id, when the registry still lists it: a retry can name its previous target without reading the whole roster. */
export async function summaryById(ctx: Context, id: string): Promise<WorkspaceSummary | undefined> {
  const entity = ctx.get('workspaceRegistry')?.get(WorkspaceId(id))
  return entity === undefined ? undefined : summarize(entity)
}

/** Whether the registry holds a workspace besides the origin one: the card needs the answer to offer its picker, not the rows themselves. */
export function hasOtherWorkspaces(ctx: Context, originId: string): boolean {
  return (
    ctx
      .get('workspaceRegistry')
      ?.list()
      .some((entity) => String(entity.id) !== originId) ?? false
  )
}

/** The target that keeps today's semantics: spawn on the origin cwd. */
export function targetForOrigin(origin: WorkspaceSummary): HandoffTarget {
  return {
    ...(origin.id.length === 0 ? {} : { workspaceId: origin.id }),
    path: origin.path,
    title: origin.title,
  }
}

/** Resolve a picked registry id back into a target, re-checking that the workspace is still registered (the pick may outlive a registry edit). */
export async function resolveTargetById(
  ctx: Context,
  id: string,
): Promise<HandoffTarget | undefined> {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return undefined
  const entity = registry.get(WorkspaceId(id))
  if (entity === undefined) return undefined
  return { workspaceId: id, path: entity.path, title: entity.title }
}

export function consumeTitleSpec(
  ctx: Context,
  rest: string,
): { spec: string; remaining: string } | undefined {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return undefined
  let best: { spec: string; remaining: string } | undefined
  for (const entity of registry.list()) {
    const title = entity.title
    if (title.length === 0) continue
    if (rest === title || rest.startsWith(`${title} `)) {
      const remaining = rest.slice(title.length).trim()
      if (best === undefined || title.length > best.spec.length) best = { spec: title, remaining }
    }
  }
  return best
}

/** Outcome of parsing a `--workspace` spec (or a question card's custom input). */
export type FlagTargetResult = { target: HandoffTarget } | { error: string }

/** Resolve a typed workspace spec against the registry: a unique exact title, or a path that realpaths onto a registered workspace's canonical path. Misses and ambiguities come back as user-facing errors naming the candidates. */
export async function resolveFlagTarget(ctx: Context, spec: string): Promise<FlagTargetResult> {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) {
    return { error: 'this composition has no workspace registry, so --workspace cannot resolve' }
  }
  const trimmed = spec.trim()
  if (trimmed.length === 0) return { error: 'empty --workspace spec' }
  const entities = registry.list()
  const byTitle = entities.filter((entity) => entity.title === trimmed)
  if (byTitle.length > 1) {
    return { error: `多个工作区同名 "${trimmed}"，请改用路径：${spell(byTitle)}` }
  }
  const byTitleEntity = byTitle[0]
  if (byTitleEntity !== undefined) return check(registry, byTitleEntity)
  let canonical: string
  try {
    canonical = await realpath(trimmed)
  } catch {
    return {
      error: `无法解析工作区 "${trimmed}"（按 title 或 workspace 根路径写；候选：${spell(entities)}）`,
    }
  }
  const byPathEntity = entities.find((entity) => entity.path === canonical)
  if (byPathEntity !== undefined) return check(registry, byPathEntity)
  return { error: `"${trimmed}" 不是已注册的工作区根路径（候选：${spell(entities)}）` }
}

/** Reject a resolved-but-directory-less target before any session exists. */
async function check(_registry: Registry, entity: WorkspaceEntity): Promise<FlagTargetResult> {
  const summary = await summarize(entity)
  if (summary.missing) {
    return { error: `工作区 "${summary.title}" 的目录已不存在（${summary.path}）` }
  }
  return { target: { workspaceId: summary.id, path: summary.path, title: summary.title } }
}

/** Compact candidate list for error messages, bounded. */
function spell(entities: readonly WorkspaceEntity[]): string {
  return entities
    .slice(0, 8)
    .map((entity) => `"${entity.title}" (${entity.path})`)
    .join('、')
}

/** Build the cross-workspace brief-copy directory for a target. */
export function targetBriefDir(dir: string | undefined, target: HandoffTarget): string {
  if (dir !== undefined && dir.startsWith('/')) return dir.replace(/\/+$/u, '')
  return `${target.path.replace(/\/+$/u, '')}/${dir ?? DEFAULT_BRIEF_DIR}`
}
