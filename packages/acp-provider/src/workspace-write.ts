/** @module acp-provider/workspace-write */

import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'
import { workspaceWritableRoots } from '@deepseek-ai/dsh-sandbox'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { isRecord } from './transport.js'

const PATH_FIELDS = [
  'Path',
  'path',
  'file_path',
  'TargetFile',
  'sourcePath',
  'destinationPath',
  'oldPath',
  'newPath',
] as const
const FILE_KINDS = new Set(['edit', 'move'])
const METADATA_SEGMENT = '.git'

function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code
}

function stripTrailingSeparator(path: string): string {
  return path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path
}

function contained(root: string, target: string): boolean {
  if (target === root) return true
  return target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

function absoluteSpelling(path: string, cwd: string): string {
  if (isAbsolute(path)) return path
  return cwd.endsWith(sep) ? `${cwd}${path}` : `${cwd}${sep}${path}`
}

/** A doubled or trailing separator makes a path component vanish when the walk strips it. */
function plainSpelling(spelling: string): boolean {
  return !spelling.endsWith(sep) && !spelling.includes(`${sep}${sep}`)
}

/**
 * Follow a symlink only where the kernel would: never fold `..` before resolving it.
 * A parent reference below the deepest existing directory cannot be verified, because
 * re-joining it could skip over a symlink that would be followed on the real write.
 */
function canonicalTarget(spelling: string): string | undefined {
  const missing: string[] = []
  let current = spelling
  for (;;) {
    try {
      const real = realpathSync.native(current)
      if (missing.includes('..')) return undefined
      return missing.length === 0 ? real : join(real, ...missing)
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) return undefined
      try {
        lstatSync(current)
        return undefined
      } catch (statError) {
        if (!hasCode(statError, 'ENOENT')) return undefined
      }
      const parent = dirname(current)
      if (parent === current) return undefined
      missing.unshift(basename(current))
      current = parent
    }
  }
}

function usablePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) return undefined
  return value
}

/**
 * Collect every path one file tool call can touch, so a second spelling cannot hide
 * a target the backend did not declare in `locations`.
 * @param toolCall - the `session/request_permission` tool call.
 * @returns the deduplicated set, or undefined for a payload no path can be read from.
 */
function targetPaths(toolCall: Record<string, unknown>): Set<string> | undefined {
  const found = new Set<string>()
  if (toolCall.locations !== undefined) {
    if (!Array.isArray(toolCall.locations)) return undefined
    for (const entry of toolCall.locations) {
      const path = isRecord(entry) ? usablePath(entry.path) : undefined
      if (path === undefined) return undefined
      found.add(path)
    }
  }
  for (const input of [toolCall.rawInput, toolCall.args]) {
    if (input === undefined) continue
    if (!isRecord(input)) return undefined
    for (const field of PATH_FIELDS) {
      const value = input[field]
      if (value === undefined) continue
      const path = usablePath(value)
      if (path === undefined) return undefined
      found.add(path)
    }
  }
  return found
}

/**
 * Decide whether one ACP file edit may run without a human prompt under `workspace-write`.
 * Every declared target, both as spelled and as resolved, must stay inside a workspace-owned
 * writable root and out of `.git`; anything unverifiable falls back to the human.
 * @param toolCall - the `session/request_permission` tool call.
 * @param policy - the session's resolved sandbox policy.
 * @param cwd - the turn's working directory relative targets expand against.
 * @param backendCwd - the directory the live ACP process resolves relative targets against.
 * @returns true only for an `edit`/`move` whose whole target set is writable.
 * @throws {SandboxInvalidRootError} When an extra writable root cannot be enforced.
 */
export function allowsWorkspaceWriteFileEdit(
  toolCall: Record<string, unknown>,
  policy: SandboxExecutionPolicy,
  cwd: string,
  backendCwd: string | undefined,
): boolean {
  if (policy.mode !== 'workspace-write') return false
  if (typeof toolCall.kind !== 'string' || !FILE_KINDS.has(toolCall.kind)) return false
  const paths = targetPaths(toolCall)
  if (paths === undefined || paths.size === 0) return false
  const roots = workspaceWritableRoots(policy).map((root) => stripTrailingSeparator(root))
  if (roots.length === 0) return false
  const resolved = new Set<string>()
  for (const path of paths) {
    if (!isAbsolute(path) && backendCwd !== cwd) return false
    const spelling = absoluteSpelling(path, cwd)
    if (!plainSpelling(spelling)) return false
    if (spelling.split(sep).includes(METADATA_SEGMENT)) return false
    const target = canonicalTarget(spelling)
    if (target === undefined) return false
    if (target.split(sep).includes(METADATA_SEGMENT)) return false
    if (!roots.some((root) => contained(root, target))) return false
    resolved.add(target)
  }
  return toolCall.kind !== 'move' || resolved.size >= 2
}
