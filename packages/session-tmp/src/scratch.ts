/**
 * Scratch-directory mechanics: one absolute, owner-controlled root outside /tmp, one `session-<hash>`
 * directory per root session, and a startup sweep that only ever removes entries of that exact shape.
 * @module dsh-session-tmp/scratch
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import type { Stats } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

export const DEFAULT_SCRATCH_ROOT = dshHomePath('scratch')

const SESSION_DIR_RE = /^session-[0-9a-f]{12}$/u
const DAY_MS = 86_400_000

/**
 * Occupied-path handling: `repair` moves a non-directory root aside and recreates it (pass true only
 * after this process validated the root, so a misconfigured root cannot displace a user file);
 * `onQuarantine` receives the occupied path and its new location.
 */
export interface ScratchRootOptions {
  repair?: boolean
  onQuarantine?: (from: string, to: string) => void
}

/** Move one occupied path aside under a name that cannot collide, never deleting anything. */
function quarantine(path: string): string {
  let aside = `${path}.occupied-${randomUUID()}`
  while (existsSync(aside)) aside = `${path}.occupied-${randomUUID()}`
  renameSync(path, aside)
  return aside
}

/**
 * Derive the stable directory name for one root session.
 * @param rootSessionId - the id of the outermost session in a subagent chain.
 * @returns `session-` plus the first 12 lowercase hex characters of its SHA-256.
 */
export function scratchDirName(rootSessionId: string): string {
  return `session-${createHash('sha256').update(rootSessionId).digest('hex').slice(0, 12)}`
}

/**
 * Create the scratch root when missing and return its canonical physical path. An existing directory is
 * never rewritten: a different mode or owner is refused, so a misconfigured `root` cannot take over HOME
 * or a workspace by having its permissions tightened and its children swept.
 * @param root - absolute path of the scratch root.
 * @param options - repair mode and the quarantine notice for an occupied root.
 * @returns the canonical path, which is the only spelling safe to register as a writable root.
 * @throws {Error} The path is relative, is not a directory, is owned by another user, or is not 0700.
 */
export function ensureScratchRoot(root: string, options: ScratchRootOptions = {}): string {
  if (!isAbsolute(root)) throw new Error(`dsh-session-tmp: scratch root ${root} is not absolute`)
  let occupied = false
  try {
    occupied = !statSync(root).isDirectory()
  } catch {
    mkdirSync(root, { recursive: true, mode: 0o700 })
  }
  if (occupied) {
    if (options.repair !== true) {
      throw new Error(`dsh-session-tmp: scratch root ${root} is not a directory`)
    }
    const rootAside = quarantine(root)
    options.onQuarantine?.(root, rootAside)
    mkdirSync(root, { recursive: true, mode: 0o700 })
  }
  const stats = statSync(root)
  if (!stats.isDirectory())
    throw new Error(`dsh-session-tmp: scratch root ${root} is not a directory`)
  const uid = process.geteuid?.()
  if (uid !== undefined && stats.uid !== uid) {
    throw new Error(`dsh-session-tmp: scratch root ${root} is not owned by uid ${uid}`)
  }
  if ((stats.mode & 0o777) !== 0o700) {
    throw new Error(`dsh-session-tmp: scratch root ${root} must already be mode 0700`)
  }
  return realpathSync.native(root)
}

/**
 * Materialize one root session's scratch directory and return its canonical path. A path taken by a
 * file or symlink is moved aside, never deleted, so a registered writable root always validates.
 * @param root - absolute path of the scratch root.
 * @param rootSessionId - the id of the outermost session in a subagent chain.
 * @param options - repair mode and the quarantine notice for an occupied root or session path.
 * @returns the canonical session directory.
 */
export function sessionScratchDir(
  root: string,
  rootSessionId: string,
  options: ScratchRootOptions = {},
): string {
  const canonicalRoot = ensureScratchRoot(root, options)
  const dir = join(canonicalRoot, scratchDirName(rootSessionId))
  let existing: Stats | undefined
  try {
    existing = lstatSync(dir)
  } catch {
    existing = undefined
  }
  if (existing !== undefined && !existing.isDirectory()) {
    const aside = quarantine(dir)
    options.onQuarantine?.(dir, aside)
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  return realpathSync.native(dir)
}

/**
 * Remove session directories older than the retention window.
 * Only real directories whose name matches `session-[0-9a-f]{12}` are candidates.
 * @param root - absolute path of the scratch root.
 * @param retentionDays - keep anything younger than this many days.
 * @param now - current epoch milliseconds.
 * @returns the directory names that were removed.
 */
export function sweepScratch(root: string, retentionDays: number, now: number): string[] {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const cutoff = now - retentionDays * DAY_MS
  const removed: string[] = []
  for (const entry of entries) {
    if (!SESSION_DIR_RE.test(entry.name)) continue
    const path = join(root, entry.name)
    let stats
    try {
      stats = lstatSync(path)
    } catch {
      continue
    }
    if (!stats.isDirectory() || stats.mtimeMs >= cutoff) continue
    try {
      rmSync(path, { recursive: true, force: true })
      removed.push(entry.name)
    } catch {
      continue
    }
  }
  return removed
}
