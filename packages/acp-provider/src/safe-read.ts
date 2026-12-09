/** @module acp-provider/safe-read */

import { lstatSync, realpathSync, statSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { basename, isAbsolute, sep } from 'node:path'
import { workspaceWritableRoots } from '@deepseek-ai/dsh-sandbox'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { isRecord } from './transport.js'

const PATH_FIELDS = [
  'Path',
  'path',
  'file_path',
  'filePath',
  'AbsolutePath',
  'TargetFile',
  'DirectoryPath',
  'SearchPath',
  'SearchDirectory',
  'dir',
  'directory',
  'searchPath',
  'searchDirectory',
] as const
const SAFE_KINDS = new Set(['read', 'search'])
const SENSITIVE_SEGMENTS = new Set([
  '.ssh',
  '.gnupg',
  '.gpg',
  '.aws',
  '.kube',
  '.docker',
  '.dsh',
  '.password-store',
  '.qoder',
  '.gemini',
])
const SENSITIVE_FILES = new Set([
  '.env',
  '.netrc',
  '.git-credentials',
  '.npmrc',
  '.pypirc',
  '.gitconfig',
])
const ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template'])
const SENSITIVE_PREFIXES = ['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519']
const SENSITIVE_SUFFIXES = ['.pem', '.key', '.p12', '.pfx', '.kdbx']
const SYSTEM_READ_ROOTS = ['/nix/store', '/usr']
const SYSTEM_SENSITIVE_ROOTS = [
  '/proc',
  '/sys',
  '/dev',
  '/etc/shadow',
  '/etc/gshadow',
  '/etc/sudoers',
  '/etc/sudoers.d',
  '/run/secrets',
]

interface TargetFacts {
  readonly directory: boolean
  readonly physical: string
}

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

function physicalPath(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch {
    return undefined
  }
}

function usablePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) return undefined
  return value
}

function absoluteSpelling(path: string, cwd: string): string {
  if (isAbsolute(path)) return path
  return cwd.endsWith(sep) ? `${cwd}${path}` : `${cwd}${sep}${path}`
}

/**
 * Collect every path one read or search call can touch, so a second spelling cannot
 * hide a target the backend did not declare in `locations`.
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
 * The configured harness home, as spelled and as resolved.
 * A home that cannot be inspected makes the blacklist unverifiable.
 * @returns the roots, or undefined when a set home cannot be inspected.
 */
function homeRoots(): string[] | undefined {
  const configured = process.env.DSH_HOME?.trim()
  if (configured === undefined || configured === '') return []
  const spelling = stripTrailingSeparator(configured)
  try {
    lstatSync(spelling)
  } catch {
    return undefined
  }
  const physical = physicalPath(spelling)
  if (physical === undefined) return undefined
  return physical === spelling ? [spelling] : [spelling, physical]
}

/** Match one file name, where only the documented environment templates are exempt. */
function sensitiveName(name: string): boolean {
  if (SENSITIVE_FILES.has(name)) return true
  if (name.startsWith('.env.')) return !ENV_TEMPLATES.has(name)
  if (SENSITIVE_PREFIXES.some((prefix) => name.startsWith(prefix))) return true
  return SENSITIVE_SUFFIXES.some((suffix) => name.endsWith(suffix))
}

/**
 * Fold `.` and `..` segments lexically so a no-op segment cannot split a sensitive
 * pair. The realpath check still sees the true target of a folded `..`.
 */
function normalizeSpelling(spelling: string): string {
  const kept: string[] = []
  for (const segment of spelling.split(sep)) {
    if (segment === '.') continue
    if (segment === '..') {
      if (kept.length > 1) kept.pop()
      continue
    }
    kept.push(segment)
  }
  return kept.join(sep)
}

/** Match one literal path spelling against every segment, name, and root rule. */
function sensitivePath(path: string, homes: readonly string[]): boolean {
  const segments = path.split(sep)
  if (segments.some((segment) => SENSITIVE_SEGMENTS.has(segment))) return true
  if (segments.some((segment, index) => segment === 'config' && segments[index - 1] === '.git')) {
    return true
  }
  if (segments.some((segment, index) => segment === 'gh' && segments[index - 1] === '.config')) {
    return true
  }
  if (sensitiveName(basename(path))) return true
  if (SYSTEM_SENSITIVE_ROOTS.some((root) => contained(root, path))) return true
  return homes.some((root) => contained(root.toLowerCase(), path))
}

/** Match one absolute spelling as written and with its no-op segments folded. */
function sensitiveSpelling(spelling: string): boolean {
  const homes = homeRoots()
  if (homes === undefined) return true
  const lowered = spelling.toLowerCase()
  return sensitivePath(lowered, homes) || sensitivePath(normalizeSpelling(lowered), homes)
}

/** Follow one symlink only to learn whether the target is a live file or directory. */
function entryOf(spelling: string): Stats | undefined {
  try {
    const entry = lstatSync(spelling)
    return entry.isSymbolicLink() ? statSync(spelling) : entry
  } catch {
    return undefined
  }
}

/**
 * Resolve one target's kind and physical path, refusing anything but a regular file
 * or directory reachable through a live symlink chain.
 * @param spelling - the absolute target spelling without a trailing separator.
 * @returns the resolved facts, or undefined when the target cannot be inspected.
 */
function inspectTarget(spelling: string): TargetFacts | undefined {
  const entry = entryOf(spelling)
  if (entry === undefined || (!entry.isFile() && !entry.isDirectory())) return undefined
  const physical = physicalPath(spelling)
  if (physical === undefined) return undefined
  return { directory: entry.isDirectory(), physical }
}

/** A root that resolves to an existing directory, as its physical path. */
function physicalDirectory(path: string): string | undefined {
  const physical = physicalPath(path)
  if (physical === undefined) return undefined
  const entry = entryOf(physical)
  return entry !== undefined && entry.isDirectory() ? physical : undefined
}

/**
 * The workspace-owned roots a directory read or search may enter.
 * @param policy - the session's resolved sandbox policy.
 * @returns the canonical roots, or undefined when the workspace root is unusable.
 * @throws {SandboxInvalidRootError} When an extra writable root cannot be enforced.
 */
function workspaceRoots(policy: SandboxExecutionPolicy): string[] | undefined {
  if (!isAbsolute(policy.workspaceRoot)) return undefined
  if (physicalDirectory(policy.workspaceRoot) === undefined) return undefined
  return workspaceWritableRoots(policy)
}

/** `read-only` may search only the physical workspace, never an extra writable grant. */
function readOnlyRoots(policy: SandboxExecutionPolicy): string[] | undefined {
  if (!isAbsolute(policy.workspaceRoot)) return undefined
  const physical = physicalDirectory(policy.workspaceRoot)
  return physical === undefined ? undefined : [physical]
}

/**
 * Add one fixed system root, spelled and resolved.
 * A root missing on this host grants nothing; one that exists but cannot be
 * resolved fails the verdict.
 * @param roots - the root set to extend.
 * @param root - the fixed system root to add.
 * @returns false when the root exists but cannot be resolved.
 */
function addSystemRoot(roots: Set<string>, root: string): boolean {
  try {
    lstatSync(root)
  } catch (error) {
    return hasCode(error, 'ENOENT')
  }
  roots.add(root)
  const physical = physicalPath(root)
  if (physical === undefined) return false
  roots.add(stripTrailingSeparator(physical))
  return true
}

/**
 * The directories a directory read or search may enter, as canonical roots.
 * @param policy - the session's resolved sandbox policy.
 * @returns the roots, or undefined when a root cannot be resolved.
 * @throws {SandboxInvalidRootError} When an extra writable root cannot be enforced.
 */
function safeRoots(policy: SandboxExecutionPolicy): string[] | undefined {
  const owned = policy.mode === 'workspace-write' ? workspaceRoots(policy) : readOnlyRoots(policy)
  if (owned === undefined) return undefined
  const roots = new Set(owned.map((root) => stripTrailingSeparator(root)))
  for (const root of SYSTEM_READ_ROOTS) {
    if (!addSystemRoot(roots, root)) return undefined
  }
  return [...roots]
}

/**
 * Decide whether one ACP read or search may run without a human prompt.
 * Single-file reads only need to stay out of the sensitive-path blacklist; directory
 * reads and searches must also resolve inside a safe search root.
 * @param toolCall - the `session/request_permission` tool call.
 * @param policy - the session's resolved sandbox policy.
 * @param cwd - the turn's working directory relative targets expand against.
 * @param backendCwd - the directory the live ACP process resolves relative targets against.
 * @returns true only when every declared target is safe to release.
 * @throws {SandboxInvalidRootError} When an extra writable root cannot be enforced.
 */
export function allowsSafeReadOrSearch(
  toolCall: Record<string, unknown>,
  policy: SandboxExecutionPolicy,
  cwd: string,
  backendCwd: string | undefined,
): boolean {
  if (policy.mode !== 'read-only' && policy.mode !== 'workspace-write') return false
  if (typeof toolCall.kind !== 'string' || !SAFE_KINDS.has(toolCall.kind)) return false
  const paths = targetPaths(toolCall)
  if (paths === undefined || paths.size === 0) return false
  const roots = safeRoots(policy)
  if (roots === undefined) return false
  for (const path of paths) {
    if (!isAbsolute(path) && backendCwd !== cwd) return false
    const spelling = absoluteSpelling(path, cwd)
    if (spelling.includes(`${sep}${sep}`)) return false
    const trimmed = stripTrailingSeparator(spelling)
    if (sensitiveSpelling(trimmed)) return false
    const target = inspectTarget(trimmed)
    if (target === undefined) return false
    if (trimmed !== spelling && !target.directory) return false
    if (sensitiveSpelling(target.physical)) return false
    if (toolCall.kind === 'read' && !target.directory) continue
    if (!roots.some((root) => contained(root, target.physical))) return false
  }
  return true
}
