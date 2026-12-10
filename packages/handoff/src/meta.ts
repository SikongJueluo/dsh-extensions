/**
 * Sidecar handoff metadata: the durable on-disk record that outlives the in-memory `pending` map (and the whole dsh process).
 * @module dsh-handoff/meta
 */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Logger } from '@deepseek-ai/cordis'
import {
  coerceModelChoice,
  coercePresetChoice,
  isRecord,
  type ModelChoice,
  type PresetChoice,
} from './choice.js'
import { errorTag, warnQuietly } from './diagnostics.js'
import type { HandoffTarget } from './workspace.js'

/** The durable record of one handoff attempt. */
export interface HandoffMeta {
  readonly version: 1
  readonly task: string
  readonly originSession: string
  readonly target: HandoffTarget
  readonly choice: ModelChoice
  readonly preset: PresetChoice
  readonly createdAt: number
  readonly spawnedAt?: number
  readonly team?: boolean
  readonly goal?: boolean
  readonly delivery?: HandoffDeliveryMeta
  readonly workspaceCreated?: WorkspaceCreatedMeta
  readonly createWorkspace?: { readonly name?: string; readonly from?: string }
  readonly review?: HandoffReviewMeta
}

/** Delivery-mode facts: which session received the brief, and the idempotency key it was sent with. */
export interface HandoffDeliveryMeta {
  readonly sessionId: string
  readonly title?: string
  readonly requestId: string
}

/** The workspace a creation-mode handoff already made: retry reuses this path. */
export interface WorkspaceCreatedMeta {
  readonly path: string
  readonly name?: string
  readonly bookmark?: string
  readonly baseChange?: string
  readonly vcs?: 'git' | 'jj'
}

/** Review-loop facts persisted beside the handoff record. */
export interface HandoffReviewMeta {
  readonly maxRounds: number
  readonly bindingId?: string
  readonly runId?: string
  readonly boundAt?: number
}

/** What a retry scan recovered: the record plus its two file paths. */
export interface RecoveredHandoff {
  readonly meta: HandoffMeta
  readonly metaPath: string
  readonly briefPath: string
}

const META_SUFFIX = '-handoff.meta.json'

/** The sidecar path for one brief path. */
export function metaPathFor(briefPath: string): string {
  return `${briefPath.replace(/\.md$/u, '')}.meta.json`
}

/** Persist one record; callers decide how a failure degrades. */
export async function writeMeta(metaPath: string, meta: HandoffMeta): Promise<void> {
  await mkdir(dirname(metaPath), { recursive: true })
  await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
}

/** Narrow the review section of an untrusted record. */
function coerceReview(value: unknown): HandoffReviewMeta | undefined {
  if (!isRecord(value)) return undefined
  const record = value
  if (
    typeof record.maxRounds !== 'number' ||
    !Number.isInteger(record.maxRounds) ||
    record.maxRounds < 1
  )
    return undefined
  const bindingId = record.bindingId
  const runId = record.runId
  const boundAt = record.boundAt
  if (bindingId !== undefined && typeof bindingId !== 'string') return undefined
  if (runId !== undefined && typeof runId !== 'string') return undefined
  if (boundAt !== undefined && typeof boundAt !== 'number') return undefined
  return {
    maxRounds: record.maxRounds,
    ...(bindingId === undefined ? {} : { bindingId }),
    ...(runId === undefined ? {} : { runId }),
    ...(boundAt === undefined ? {} : { boundAt }),
  }
}

/** Narrow the workspace-creation intent of an untrusted record. */
function coerceCreateIntent(value: unknown): { name?: string; from?: string } | undefined {
  if (!isRecord(value)) return undefined
  const name = value.name
  const from = value.from
  if (name !== undefined && (typeof name !== 'string' || name.length === 0)) return undefined
  if (from !== undefined && (typeof from !== 'string' || from.length === 0)) return undefined
  return {
    ...(name === undefined ? {} : { name }),
    ...(from === undefined ? {} : { from }),
  }
}

/** Narrow the created-workspace section of an untrusted record. */
function coerceWorkspaceCreated(value: unknown): WorkspaceCreatedMeta | undefined {
  if (!isRecord(value)) return undefined
  const record = value
  if (typeof record.path !== 'string' || record.path.length === 0) return undefined
  for (const key of ['name', 'bookmark', 'baseChange'] as const) {
    if (record[key] !== undefined && typeof record[key] !== 'string') return undefined
  }
  const vcs = record.vcs
  if (vcs !== undefined && vcs !== 'git' && vcs !== 'jj') return undefined
  return {
    path: record.path,
    ...(record.name === undefined || typeof record.name !== 'string' ? {} : { name: record.name }),
    ...(record.bookmark === undefined || typeof record.bookmark !== 'string'
      ? {}
      : { bookmark: record.bookmark }),
    ...(record.baseChange === undefined || typeof record.baseChange !== 'string'
      ? {}
      : { baseChange: record.baseChange }),
    ...(vcs === undefined ? {} : { vcs }),
  }
}

/** Narrow the delivery section of an untrusted record. */
function coerceDelivery(value: unknown): HandoffDeliveryMeta | undefined {
  if (!isRecord(value)) return undefined
  const record = value
  if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) return undefined
  if (typeof record.requestId !== 'string' || record.requestId.length === 0) return undefined
  if (record.title !== undefined && typeof record.title !== 'string') return undefined
  return {
    sessionId: record.sessionId,
    requestId: record.requestId,
    ...(record.title === undefined ? {} : { title: record.title }),
  }
}

/** Narrow one untrusted JSON document into a record; corrupt files read as absent. */
function coerceMeta(value: unknown): HandoffMeta | undefined {
  if (!isRecord(value)) return undefined
  const record = value
  if (record.version !== 1) return undefined
  if (typeof record.task !== 'string' || record.task.length === 0) return undefined
  if (typeof record.originSession !== 'string' || record.originSession.length === 0)
    return undefined
  const targetRecord = record.target
  if (!isRecord(targetRecord)) return undefined
  if (typeof targetRecord.path !== 'string' || targetRecord.path.length === 0) return undefined
  if (typeof targetRecord.title !== 'string' || targetRecord.title.length === 0) return undefined
  const workspaceId = targetRecord.workspaceId
  if (workspaceId !== undefined && typeof workspaceId !== 'string') return undefined
  const choice = coerceModelChoice(record.choice)
  if (choice === undefined) return undefined
  const preset =
    record.preset === undefined
      ? { kind: 'inherit' as const }
      : (coercePresetChoice(record.preset) ?? { kind: 'inherit' as const })
  if (typeof record.createdAt !== 'number') return undefined
  const spawnedAt = record.spawnedAt
  if (spawnedAt !== undefined && typeof spawnedAt !== 'number') return undefined
  const team = record.team
  const goal = record.goal
  if (team !== undefined && typeof team !== 'boolean') return undefined
  if (goal !== undefined && typeof goal !== 'boolean') return undefined
  const createWorkspace = coerceCreateIntent(record.createWorkspace)
  if (record.createWorkspace !== undefined && createWorkspace === undefined) return undefined
  const workspaceCreated = coerceWorkspaceCreated(record.workspaceCreated)
  if (record.workspaceCreated !== undefined && workspaceCreated === undefined) return undefined
  const delivery = coerceDelivery(record.delivery)
  if (record.delivery !== undefined && delivery === undefined) return undefined
  const review = record.review === undefined ? undefined : coerceReview(record.review)
  if (record.review !== undefined && review === undefined) return undefined
  return {
    version: 1,
    task: record.task,
    originSession: record.originSession,
    target: {
      ...(workspaceId === undefined ? {} : { workspaceId }),
      path: targetRecord.path,
      title: targetRecord.title,
    },
    choice,
    preset,
    createdAt: record.createdAt,
    ...(spawnedAt === undefined ? {} : { spawnedAt }),
    ...(team === undefined ? {} : { team }),
    ...(goal === undefined ? {} : { goal }),
    ...(delivery === undefined ? {} : { delivery }),
    ...(createWorkspace === undefined ? {} : { createWorkspace }),
    ...(workspaceCreated === undefined ? {} : { workspaceCreated }),
    ...(review === undefined ? {} : { review }),
  }
}

/**
 * The newest record that never spawned: the handoff a bare `/handoff` resumes.
 * Timestamp slugs sort lexically, so the file name orders the scan; corrupt
 * records are skipped and an absent directory simply means "nothing to retry".
 * @param dir - the brief directory to scan.
 * @param logger - optional sink for a skipped record.
 */
export async function findLatestUnspawned(
  dir: string,
  logger?: Pick<Logger, 'warn'>,
): Promise<RecoveredHandoff | undefined> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return undefined
  }
  const newestFirst = names
    .filter((name) => name.endsWith(META_SUFFIX))
    .toSorted()
    .toReversed()
  for (const name of newestFirst) {
    const metaPath = `${dir.replace(/\/+$/u, '')}/${name}`
    try {
      const meta = coerceMeta(JSON.parse(await readFile(metaPath, 'utf8')))
      if (meta !== undefined && meta.spawnedAt === undefined) {
        return { meta, metaPath, briefPath: `${metaPath.slice(0, -'.meta.json'.length)}.md` }
      }
    } catch (error) {
      warnQuietly(
        logger,
        'handoff meta record skipped as unreadable: %s (%s)',
        metaPath,
        errorTag(error),
      )
    }
  }
  return undefined
}

/** Record that the fresh session exists, so a later bare `/handoff` cannot double-spawn one brief. Never throws: a missing record (pre-feature brief, or a meta write that already failed with its own warning) is a no-op. */
export async function markSpawned(metaPath: string): Promise<boolean> {
  try {
    const meta = coerceMeta(JSON.parse(await readFile(metaPath, 'utf8')))
    if (meta === undefined || meta.spawnedAt !== undefined) return false
    await writeFile(
      metaPath,
      `${JSON.stringify({ ...meta, spawnedAt: Date.now() }, null, 2)}\n`,
      'utf8',
    )
    return true
  } catch {
    return false
  }
}

/** Record the workspace a creation-mode handoff made, so a retry reuses it. Never throws. */
export async function writeWorkspaceCreated(
  metaPath: string,
  created: WorkspaceCreatedMeta,
  logger?: Pick<Logger, 'warn'>,
): Promise<void> {
  try {
    const meta = coerceMeta(JSON.parse(await readFile(metaPath, 'utf8')))
    if (meta === undefined) return
    await writeFile(
      metaPath,
      `${JSON.stringify({ ...meta, workspaceCreated: created }, null, 2)}\n`,
      'utf8',
    )
  } catch (error) {
    warnQuietly(
      logger,
      'handoff workspace creation not recorded in %s (%s)',
      metaPath,
      errorTag(error),
    )
  }
}

/**
 * Record that the review loop is bound (runId in hand), so the sidecar tells the
 * truth about an auto-review handoff even if dsh dies right after. Never throws:
 * the loop itself is already live, this only costs inspectability.
 * @param metaPath - the sidecar record to update.
 * @param review - the binding facts to persist.
 * @param logger - optional sink for a failed write.
 */
export async function writeReviewBound(
  metaPath: string,
  review: { bindingId: string; runId: string; maxRounds: number },
  logger?: Pick<Logger, 'warn'>,
): Promise<void> {
  try {
    const meta = coerceMeta(JSON.parse(await readFile(metaPath, 'utf8')))
    if (meta === undefined) return
    await writeFile(
      metaPath,
      `${JSON.stringify({ ...meta, review: { ...review, boundAt: Date.now() } }, null, 2)}\n`,
      'utf8',
    )
  } catch (error) {
    warnQuietly(logger, 'handoff review binding not recorded in %s (%s)', metaPath, errorTag(error))
  }
}
