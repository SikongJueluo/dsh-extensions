import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import type { Dirent } from 'node:fs'
import { access, lstat, open, readdir, readlink, realpath, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Logger } from '@deepseek-ai/cordis'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { debugQuietly, errorTag } from './diagnostics.js'
import { isRecord } from './record.js'

export const INSPECT_LIMITS = {
  maxToolCalls: 12,

  maxOutputBytes: 32 * 1024,

  maxReadBytes: 12 * 1024,

  maxFileBytes: 256 * 1024,

  maxScanBytes: 4 * 1024 * 1024,

  maxVisitedFiles: 400,

  maxMatches: 60,

  maxListEntries: 200,

  maxPathChars: 4096,

  maxMatchLineChars: 300,
} as const

export interface InspectResult {
  text: string

  isError: boolean

  incomplete?: boolean
}

export interface InspectProblem {
  readonly category: 'budget' | 'evidence-unavailable' | 'evidence-changed'
  readonly message: string
}

export interface Inspector {
  readonly tools: readonly ToolSchema[]

  execute(name: string, argumentsJson: string): Promise<InspectResult>

  references(): readonly string[]

  changedFiles(): Promise<readonly string[]>

  /**
   * Reports whether the whole file was read in this investigation.
   * Candidates are tried in order; only a missing path advances to the next candidate.
   * A candidate that exists but is refused or incompletely read ends the query as false.
   */
  fullyRead(path: string | readonly string[]): Promise<boolean>

  problem(): InspectProblem | undefined

  invalidated(): boolean
}

const INSPECT_TOOLS: readonly ToolSchema[] = [
  {
    name: 'read_file',
    description:
      'Read one UTF-8 text file, read-only. Text files outside the session workspace may be read too; results are line-numbered and capped.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            'Absolute path, or a path relative to the working directory. Credential, secret, VCS, and host-system paths are refused.',
        },
        offset: {
          type: 'integer',
          description: '1-based first line to return; defaults to 1.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum lines to return; defaults to 400, capped at 600.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_dir',
    description:
      'List one directory, read-only, with entry kinds and file sizes; credential, secret, VCS, and host-system entries are omitted.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            'Absolute directory, or a directory relative to the working directory; defaults to the working directory.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search_files',
    description:
      'Case-insensitive literal text search across text files; skips VCS, cache, dependency, build, and sensitive directories, and files larger than 256 KiB.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Literal text to find (not a regular expression).',
        },
        path: {
          type: 'string',
          description:
            'Text file or directory to search, absolute or relative to the working directory; defaults to the working directory.',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
]

const DENIED_DIRS = new Set([
  '.git',
  '.jj',
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.dsh',
  '.password-store',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '.tox',
])

const SEARCH_SKIP_DIRS = new Set(['dist', 'build', 'target', 'coverage'])

const DENIED_FILE =
  /^(?:\.env(?!\.(?:example|sample|template)$)[^/]*|\.netrc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]*\.(?:pem|key|p12|pfx))$/iu

const DENIED_HOST_FILES = new Set(['/etc/shadow', '/etc/gshadow', '/etc/sudoers'])

const DENIED_HOST_DIRS = ['/proc', '/sys', '/dev']

function bytesOf(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function hashOf(raw: Buffer): string {
  return createHash('sha256').update(raw).digest('hex')
}

function lineRange(start: number, end: number): string {
  return start === end ? `${start}` : `${start}-${end}`
}

function isDeniedComponent(name: string): boolean {
  return DENIED_DIRS.has(name) || DENIED_FILE.test(name)
}

function clipLine(line: string): string {
  return line.length > INSPECT_LIMITS.maxMatchLineChars
    ? `${line.slice(0, INSPECT_LIMITS.maxMatchLineChars)}…`
    : line
}

function argumentObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return undefined
    return parsed
  } catch {
    return undefined
  }
}

function stringArgument(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name]
  return typeof value === 'string' && value !== '' ? value : undefined
}

function integerArgument(args: Record<string, unknown>, name: string): number | undefined {
  const value = args[name]
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined
}

interface Resolved {
  logical: string

  real: string

  label: string
}

interface ReadVersion {
  logical: string
  real: string
  hash: string
  mtimeMs: number
  size: number
}

type OpenResult =
  | { kind: 'opened'; raw: Buffer; mtimeMs: number; size: number }
  | { kind: 'budget'; reason: string }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'refused'; reason: string }

type OpenDirResult =
  | { kind: 'opened'; dir: string; entries: readonly Dirent[]; close(): Promise<void> }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'refused'; reason: string }

interface ReadCoverage {
  totalLines: number
  hash: string
  mtimeMs: number
  size: number
  ranges: [number, number][]
}

interface InspectorState {
  root: string
  cwd: string
  cwdVerified: boolean
  calls: number
  outputBytes: number
  refs: string[]
  reads: Map<string, ReadVersion>
  coverage: Map<string, ReadCoverage>
  problem?: InspectProblem
  invalidated: boolean
  changed: Set<string>
}

function relativeToRoot(root: string, real: string): string {
  const rel = relative(root, real)
  return rel === '' ? '.' : rel.split(sep).join('/')
}

function contains(root: string, candidate: string): boolean {
  if (candidate === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return candidate.startsWith(prefix)
}

function labelOf(root: string, logical: string, real: string): string {
  if (contains(root, logical) && contains(root, real)) return relativeToRoot(root, logical)
  return real
}

async function sensitiveHostRoots(): Promise<string[]> {
  const candidates = [...DENIED_HOST_DIRS, ...DENIED_HOST_FILES, join(homedir(), '.dsh')]
  const dshHome = process.env.DSH_HOME?.trim()
  if (dshHome !== undefined && dshHome !== '') candidates.push(dshHome)
  const roots: string[] = []
  for (const candidate of candidates) {
    const spelled = resolve(candidate)
    roots.push(spelled)
    try {
      const real = await realpath(spelled)
      if (real !== spelled) roots.push(real)
    } catch {
      continue
    }
  }
  return roots
}

async function procFdAvailable(): Promise<boolean> {
  try {
    return (await stat('/proc/self/fd')).isDirectory()
  } catch {
    return false
  }
}

function deniedComponent(absolute: string): string | undefined {
  return absolute.split(sep).find((part) => part !== '' && part !== '.' && isDeniedComponent(part))
}

function isDeniedPath(path: string, sensitiveRoots: readonly string[]): boolean {
  return (
    DENIED_HOST_FILES.has(path) ||
    sensitiveRoots.some((root) => contains(root, path)) ||
    deniedComponent(path) !== undefined
  )
}

function denyReason(
  label: string,
  logical: string,
  real: string,
  sensitiveRoots: readonly string[],
): string | undefined {
  const denied = isDeniedPath(logical, sensitiveRoots) || isDeniedPath(real, sensitiveRoots)
  return denied ? `path is not readable as approval evidence: ${label}` : undefined
}

function isMissingPath(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

async function openedPathOf(handle: FileHandle): Promise<string | undefined> {
  try {
    const target = await readlink(`/proc/self/fd/${handle.fd}`)
    return target.endsWith(' (deleted)') ? undefined : target
  } catch {
    return undefined
  }
}

async function readBounded(handle: FileHandle): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let total = 0
  for (;;) {
    const chunk = Buffer.allocUnsafe(64 * 1024)
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, total)
    if (bytesRead === 0) return Buffer.concat(chunks)
    total += bytesRead
    if (total > INSPECT_LIMITS.maxFileBytes) return undefined
    chunks.push(chunk.subarray(0, bytesRead))
  }
}

function mergedRange(
  ranges: readonly [number, number][],
  start: number,
  end: number,
): [number, number][] {
  const merged: [number, number][] = []
  for (const [from, to] of [...ranges, [start, end] as [number, number]].toSorted(
    (left, right) => left[0] - right[0],
  )) {
    const last = merged.at(-1)
    if (last !== undefined && from <= last[1] + 1) last[1] = Math.max(last[1], to)
    else merged.push([from, to])
  }
  return merged
}

export async function createInspector(
  workspace: string | undefined,
  cwd: string | undefined,
  signal?: AbortSignal,
  logger?: Pick<Logger, 'debug'>,
): Promise<Inspector | undefined> {
  if (workspace === undefined) return undefined
  signal?.throwIfAborted()
  let root: string
  try {
    root = await realpath(workspace)
    if (!(await stat(root)).isDirectory()) return undefined
    await access(root, constants.R_OK | constants.X_OK)
  } catch {
    return undefined
  }
  signal?.throwIfAborted()
  const sensitiveRoots = await sensitiveHostRoots()
  const procFd = await procFdAvailable()
  signal?.throwIfAborted()
  let base = root
  let cwdVerified = cwd === undefined
  if (cwd !== undefined) {
    try {
      base = await realpath(cwd)
      cwdVerified = true
    } catch (error) {
      debugQuietly(
        logger,
        'auto-permit: cwd %s is unresolved; relative evidence paths will be refused (%s)',
        cwd,
        errorTag(error),
      )
    }
  }

  const state: InspectorState = {
    root,
    cwd: base,
    cwdVerified,
    calls: 0,
    outputBytes: 0,
    refs: [],
    reads: new Map(),
    coverage: new Map(),
    invalidated: false,
    changed: new Set(),
  }

  const markProblem = (category: InspectProblem['category'], message: string): void => {
    state.problem ??= { category, message }
  }

  const fail = (
    message: string,
    category: InspectProblem['category'] = 'evidence-unavailable',
    incomplete = false,
  ): InspectResult => {
    markProblem(category, message)
    return { text: message, isError: true, ...(incomplete ? { incomplete: true } : {}) }
  }

  const deny = (label: string, logical: string, real: string): string | undefined =>
    denyReason(label, logical, real, sensitiveRoots)

  const candidatePath = (input: string): string | undefined => {
    if (input.length > INSPECT_LIMITS.maxPathChars) return undefined
    if (isAbsolute(input)) return input
    if (!state.cwdVerified) return undefined
    return `${state.cwd}${sep}${input}`
  }

  const resolvePath = async (input: string): Promise<Resolved | string> => {
    signal?.throwIfAborted()
    if (input.length > INSPECT_LIMITS.maxPathChars) return 'path is too long'
    const logical = candidatePath(input)
    if (logical === undefined) {
      return `path is unverifiable: the working directory ${cwd ?? 'unavailable'} cannot be resolved`
    }
    let real: string
    try {
      real = await realpath(logical)
    } catch {
      return `path is unavailable: ${input}`
    }
    const label = labelOf(root, logical, real)
    const refused = deny(label, logical, real)
    if (refused !== undefined) return refused
    if (!procFd && !contains(root, real)) {
      return `path is unverifiable: cross-directory evidence cannot be verified on this platform: ${input}`
    }
    return { logical, real, label }
  }

  const recordRef = (ref: string): void => {
    if (!state.refs.includes(ref)) state.refs.push(ref)
  }

  const recordRead = (
    resolved: Resolved,
    hash: string,
    info: { mtimeMs: number; size: number },
  ): boolean => {
    const prior = state.reads.get(resolved.logical)
    if (prior === undefined) {
      state.reads.set(resolved.logical, {
        logical: resolved.logical,
        real: resolved.real,
        hash,
        mtimeMs: info.mtimeMs,
        size: info.size,
      })
      return true
    }
    if (prior.real !== resolved.real || prior.hash !== hash) {
      const accessed = labelOf(root, resolved.logical, resolved.real)
      state.invalidated = true
      state.changed.add(accessed)
      markProblem('evidence-changed', `evidence changed during the investigation: ${accessed}`)
      return false
    }
    return true
  }

  const recordCoverage = (
    real: string,
    hash: string,
    info: { mtimeMs: number; size: number },
    totalLines: number,
    offset: number,
    returned: number,
  ): void => {
    if (returned <= 0) return
    const prior = state.coverage.get(real)
    const ranges =
      prior !== undefined && prior.hash === hash
        ? mergedRange(prior.ranges, offset, offset + returned - 1)
        : [[offset, offset + returned - 1] as [number, number]]
    state.coverage.set(real, {
      totalLines,
      hash,
      mtimeMs: info.mtimeMs,
      size: info.size,
      ranges,
    })
  }

  const openApproved = async (
    real: string,
    label: string,
    source: string = real,
  ): Promise<OpenResult> => {
    signal?.throwIfAborted()
    let expected
    try {
      expected = await stat(source)
    } catch {
      return { kind: 'unavailable', reason: `path is unavailable: ${label}` }
    }
    if (!expected.isFile()) return { kind: 'unavailable', reason: `not a regular file: ${label}` }
    let handle: FileHandle
    try {
      handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch (error) {
      return { kind: 'refused', reason: `path is unverifiable: ${label} (${errorTag(error)})` }
    }
    try {
      const info = await handle.stat()
      if (!info.isFile()) return { kind: 'unavailable', reason: `not a regular file: ${label}` }
      if (info.size > INSPECT_LIMITS.maxFileBytes) {
        return {
          kind: 'budget',
          reason: `file is too large to read (${info.size} bytes): ${label}`,
        }
      }
      let anchored: string
      try {
        anchored = await realpath(source)
      } catch {
        return {
          kind: 'refused',
          reason: `path is unverifiable: ${label} is no longer the approved path`,
        }
      }
      const refused = deny(labelOf(root, real, anchored), anchored, anchored)
      if (refused !== undefined) return { kind: 'refused', reason: refused }
      let confirmed
      try {
        confirmed = await stat(source)
      } catch {
        return {
          kind: 'refused',
          reason: `path is unverifiable: ${label} is no longer the approved path`,
        }
      }
      const changed =
        anchored !== real ||
        confirmed.dev !== info.dev ||
        confirmed.ino !== info.ino ||
        expected.dev !== info.dev ||
        expected.ino !== info.ino
      if (changed) {
        return {
          kind: 'refused',
          reason: `path is unverifiable: ${label} changed identity before it was opened`,
        }
      }
      if (procFd) {
        const opened = await openedPathOf(handle)
        if (opened === undefined) {
          return {
            kind: 'refused',
            reason: `path is unverifiable: the opened file cannot be confirmed for ${label}`,
          }
        }
        const openedRefused = deny(labelOf(root, real, opened), opened, opened)
        if (openedRefused !== undefined) return { kind: 'refused', reason: openedRefused }
        if (opened !== real) {
          return {
            kind: 'refused',
            reason: `path is unverifiable: ${label} is no longer the approved path`,
          }
        }
      }
      const raw = await readBounded(handle)
      signal?.throwIfAborted()
      if (raw === undefined) {
        return { kind: 'budget', reason: `file grew too large to read: ${label}` }
      }
      return { kind: 'opened', raw, mtimeMs: info.mtimeMs, size: info.size }
    } finally {
      await handle.close()
    }
  }

  const openApprovedDir = async (real: string, label: string): Promise<OpenDirResult> => {
    signal?.throwIfAborted()
    let expected
    try {
      expected = await stat(real)
    } catch {
      return { kind: 'unavailable', reason: `path is unavailable: ${label}` }
    }
    if (!expected.isDirectory()) return { kind: 'unavailable', reason: `not a directory: ${label}` }
    if (!procFd) {
      if (!contains(root, real)) {
        return {
          kind: 'refused',
          reason: `path is unverifiable: cross-directory evidence cannot be verified on this platform: ${label}`,
        }
      }
      try {
        const entries = await readdir(real, { withFileTypes: true })
        return { kind: 'opened', dir: real, entries, close: () => Promise.resolve() }
      } catch {
        return { kind: 'unavailable', reason: `cannot read directory: ${label}` }
      }
    }
    let handle: FileHandle
    try {
      handle = await open(
        real,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )
    } catch (error) {
      return { kind: 'refused', reason: `path is unverifiable: ${label} (${errorTag(error)})` }
    }
    let kept = false
    try {
      const info = await handle.stat()
      if (!info.isDirectory()) return { kind: 'unavailable', reason: `not a directory: ${label}` }
      let anchored: string
      try {
        anchored = await realpath(real)
      } catch {
        return {
          kind: 'refused',
          reason: `path is unverifiable: ${label} is no longer the approved path`,
        }
      }
      const refused = deny(labelOf(root, real, anchored), anchored, anchored)
      if (refused !== undefined) return { kind: 'refused', reason: refused }
      let confirmed
      try {
        confirmed = await stat(real)
      } catch {
        return {
          kind: 'refused',
          reason: `path is unverifiable: ${label} is no longer the approved path`,
        }
      }
      const changed =
        anchored !== real ||
        confirmed.dev !== info.dev ||
        confirmed.ino !== info.ino ||
        expected.dev !== info.dev ||
        expected.ino !== info.ino
      if (changed) {
        return {
          kind: 'refused',
          reason: `path is unverifiable: ${label} changed identity before it was opened`,
        }
      }
      const opened = await openedPathOf(handle)
      if (opened === undefined) {
        return {
          kind: 'refused',
          reason: `path is unverifiable: the opened directory cannot be confirmed for ${label}`,
        }
      }
      const openedRefused = deny(labelOf(root, real, opened), opened, opened)
      if (openedRefused !== undefined) return { kind: 'refused', reason: openedRefused }
      if (opened !== real) {
        return {
          kind: 'refused',
          reason: `path is unverifiable: ${label} is no longer the approved path`,
        }
      }
      const dir = `/proc/self/fd/${handle.fd}`
      let entries: Dirent[]
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return { kind: 'unavailable', reason: `cannot read directory: ${label}` }
      }
      kept = true
      return { kind: 'opened', dir, entries, close: () => handle.close() }
    } finally {
      if (!kept) await handle.close().catch(() => undefined)
    }
  }

  const spend = (text: string, incomplete = false): InspectResult => {
    const bytes = bytesOf(text)
    if (state.outputBytes + bytes > INSPECT_LIMITS.maxOutputBytes) {
      return fail(
        `evidence output budget exhausted after ${state.outputBytes} of ${INSPECT_LIMITS.maxOutputBytes} bytes; return DEFER`,
        'budget',
        true,
      )
    }
    state.outputBytes += bytes
    if (incomplete) {
      markProblem('budget', 'evidence result was truncated or capped')
    }
    return { text, isError: false, ...(incomplete ? { incomplete: true } : {}) }
  }

  const readOne = async (args: Record<string, unknown>): Promise<InspectResult> => {
    const input = stringArgument(args, 'path')
    if (input === undefined) return fail('read_file needs a path')
    const resolved = await resolvePath(input)
    if (typeof resolved === 'string') return fail(resolved)
    const opened = await openApproved(resolved.real, resolved.label)
    if (opened.kind === 'budget') return fail(opened.reason, 'budget', true)
    if (opened.kind !== 'opened') return fail(opened.reason)
    const { raw } = opened
    const info = { mtimeMs: opened.mtimeMs, size: opened.size }
    if (raw.subarray(0, 1024).includes(0)) {
      return fail(`not a UTF-8 text file: ${resolved.label}`)
    }
    const lines = raw.toString('utf8').split('\n')
    const offset = Math.max(1, integerArgument(args, 'offset') ?? 1)
    const limit = Math.min(600, Math.max(1, integerArgument(args, 'limit') ?? 400))
    if (offset > lines.length) {
      return fail(`offset ${offset} is past the end of ${resolved.label} (${lines.length} lines)`)
    }
    const hash = hashOf(raw)
    if (!recordRead(resolved, hash, info)) {
      return fail(
        `evidence changed since it was first read: ${resolved.label}`,
        'evidence-changed',
        true,
      )
    }
    const selected = lines.slice(offset - 1, offset - 1 + limit)
    let text = selected.map((line, index) => `${offset + index}: ${line}`).join('\n')
    let truncated = false
    let returned = selected.length
    if (bytesOf(text) > INSPECT_LIMITS.maxReadBytes) {
      const kept: string[] = []
      let used = 0
      for (const line of selected) {
        const next = `${offset + kept.length}: ${line}`
        if (used + bytesOf(next) + 1 > INSPECT_LIMITS.maxReadBytes) break
        kept.push(next)
        used += bytesOf(next) + 1
      }
      text = kept.join('\n')
      returned = kept.length
      truncated = true
    }
    if (truncated) text += '\n…[truncated; request a narrower offset/limit]'
    recordRef(
      `${resolved.label}:${lineRange(offset, Math.max(offset, Math.min(offset - 1 + returned, lines.length)))}`,
    )
    const result = spend(text, truncated)
    if (!result.isError) {
      recordCoverage(resolved.real, hash, info, lines.length, offset, returned)
    }
    return result
  }

  const listOne = async (args: Record<string, unknown>): Promise<InspectResult> => {
    const input = stringArgument(args, 'path') ?? '.'
    const resolved = await resolvePath(input)
    if (typeof resolved === 'string') return fail(resolved)
    const opened = await openApprovedDir(resolved.real, resolved.label)
    if (opened.kind !== 'opened') return fail(opened.reason)
    try {
      signal?.throwIfAborted()
      const eligible = opened.entries
        .filter((entry) => !isDeniedComponent(entry.name))
        .filter((entry) => {
          const full = resolve(resolved.real, entry.name)
          return deny(labelOf(root, full, full), full, full) === undefined
        })
        .toSorted(
          (a, b) =>
            Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name),
        )
      const visible = eligible.slice(0, INSPECT_LIMITS.maxListEntries)
      const lines: string[] = []
      for (const entry of visible) {
        if (entry.isDirectory()) {
          lines.push(`dir  ${entry.name}/`)
          continue
        }
        if (entry.isSymbolicLink()) {
          lines.push(`link ${entry.name}`)
          continue
        }
        try {
          const child = await lstat(join(opened.dir, entry.name))
          lines.push(`file ${entry.name} (${child.size} bytes)`)
        } catch {
          lines.push(`file ${entry.name}`)
        }
      }
      const omitted = eligible.length - visible.length
      if (omitted > 0) lines.push(`…[${omitted} more entries omitted]`)
      recordRef(resolved.label === '.' ? 'list:.' : `list:${resolved.label}`)
      return spend(lines.join('\n'), omitted > 0)
    } finally {
      await opened.close()
    }
  }

  const searchOne = async (args: Record<string, unknown>): Promise<InspectResult> => {
    const needle = stringArgument(args, 'text')
    if (needle === undefined) return fail('search_files needs literal text')
    const input = stringArgument(args, 'path') ?? '.'
    const resolved = await resolvePath(input)
    if (typeof resolved === 'string') return fail(resolved)
    const baseInfo = await stat(resolved.real)
    const needleLower = needle.toLowerCase()
    const matches: string[] = []
    let visited = 0
    let scanned = 0
    let skipped = 0
    let lineTruncated = false
    let capped = false

    const visit = async (dirReal: string): Promise<void> => {
      if (capped) return
      signal?.throwIfAborted()
      const opened = await openApprovedDir(dirReal, labelOf(root, dirReal, dirReal))
      if (opened.kind !== 'opened') {
        markProblem('evidence-unavailable', opened.reason)
        capped = true
        return
      }
      try {
        const entries = [...opened.entries]
        entries.sort(
          (a, b) =>
            Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name),
        )
        for (const entry of entries) {
          if (capped) return
          if (isDeniedComponent(entry.name)) continue
          if (entry.isDirectory() && SEARCH_SKIP_DIRS.has(entry.name)) continue
          const full = join(dirReal, entry.name)
          if (deny(labelOf(root, full, full), full, full) !== undefined) continue
          if (entry.isDirectory()) {
            await visit(full)
            continue
          }
          if (!entry.isFile()) continue
          visited += 1
          if (visited > INSPECT_LIMITS.maxVisitedFiles) {
            capped = true
            return
          }
          const label = labelOf(root, full, full)
          let raw: Buffer
          try {
            const fileInfo = await stat(full)
            if (fileInfo.size > INSPECT_LIMITS.maxFileBytes) {
              skipped += 1
              continue
            }
            if (scanned + fileInfo.size > INSPECT_LIMITS.maxScanBytes) {
              capped = true
              return
            }
            const openedFile = await openApproved(full, label, join(opened.dir, entry.name))
            if (openedFile.kind === 'refused') {
              markProblem('evidence-unavailable', openedFile.reason)
              capped = true
              return
            }
            if (openedFile.kind !== 'opened') {
              skipped += 1
              continue
            }
            raw = openedFile.raw
            scanned += raw.length
            if (
              !recordRead({ logical: full, real: full, label }, hashOf(raw), {
                mtimeMs: openedFile.mtimeMs,
                size: openedFile.size,
              })
            ) {
              capped = true
              return
            }
          } catch {
            skipped += 1
            continue
          }
          if (raw.subarray(0, 1024).includes(0)) {
            skipped += 1
            continue
          }
          const lines = raw.toString('utf8').split('\n')
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i] ?? ''
            if (!line.toLowerCase().includes(needleLower)) continue
            const trimmed = line.trim()
            if (trimmed.length > INSPECT_LIMITS.maxMatchLineChars) lineTruncated = true
            matches.push(`${label}:${i + 1}: ${clipLine(trimmed)}`)
            recordRef(`${label}:${i + 1}`)
            if (matches.length >= INSPECT_LIMITS.maxMatches) {
              capped = true
              return
            }
          }
        }
      } finally {
        await opened.close()
      }
    }

    if (baseInfo.isDirectory()) {
      await visit(resolved.real)
    } else {
      if (!baseInfo.isFile()) return fail(`not a regular file: ${resolved.label}`)
      if (baseInfo.size > INSPECT_LIMITS.maxFileBytes) {
        return fail(
          `file is too large to search (${baseInfo.size} bytes): ${resolved.label}`,
          'budget',
          true,
        )
      }
      const opened = await openApproved(resolved.real, resolved.label)
      if (opened.kind === 'budget') return fail(opened.reason, 'budget', true)
      if (opened.kind !== 'opened') return fail(opened.reason)
      const { raw } = opened
      if (raw.subarray(0, 1024).includes(0)) {
        return fail(`not a UTF-8 text file: ${resolved.label}`)
      }
      if (!recordRead(resolved, hashOf(raw), { mtimeMs: opened.mtimeMs, size: opened.size })) {
        return fail(
          `evidence changed since it was first read: ${resolved.label}`,
          'evidence-changed',
          true,
        )
      }
      const lines = raw.toString('utf8').split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? ''
        if (!line.toLowerCase().includes(needleLower)) continue
        const trimmed = line.trim()
        if (trimmed.length > INSPECT_LIMITS.maxMatchLineChars) lineTruncated = true
        matches.push(`${resolved.label}:${i + 1}: ${clipLine(trimmed)}`)
        recordRef(`${resolved.label}:${i + 1}`)
        if (matches.length >= INSPECT_LIMITS.maxMatches) {
          capped = true
          break
        }
      }
    }

    const notes: string[] = []
    if (skipped > 0) notes.push(`${skipped} large or binary file(s) skipped`)
    if (lineTruncated) notes.push('one or more matched lines were truncated')
    const note = notes.length > 0 ? `\n…[${notes.join('; ')}]` : ''
    const incomplete = capped || skipped > 0 || lineTruncated
    if (matches.length === 0) {
      return spend(
        `no matches for ${JSON.stringify(needle)}${capped ? ' (search capped)' : ''}${note}`,
        incomplete,
      )
    }
    const text =
      matches.join('\n') + (capped ? '\n…[search capped; results are incomplete]' : '') + note
    return spend(text, incomplete)
  }

  const fullReadOf = async (logical: string, real: string): Promise<boolean> => {
    const label = labelOf(root, logical, real)
    if (deny(label, logical, real) !== undefined) return false
    if (!procFd && !contains(root, real)) return false
    const coverage = state.coverage.get(real)
    if (coverage === undefined) return false
    if (state.changed.has(label)) return false
    const [only] = coverage.ranges
    const complete =
      coverage.ranges.length === 1 &&
      only !== undefined &&
      only[0] <= 1 &&
      only[1] >= coverage.totalLines
    if (!complete) return false
    let current
    try {
      current = await stat(real)
    } catch {
      return false
    }
    if (
      !current.isFile() ||
      current.mtimeMs !== coverage.mtimeMs ||
      current.size !== coverage.size
    ) {
      return false
    }
    const prior = state.reads.get(logical)
    if (prior !== undefined && (prior.real !== real || prior.hash !== coverage.hash)) {
      state.invalidated = true
      state.changed.add(label)
      markProblem('evidence-changed', `evidence changed during the investigation: ${label}`)
      return false
    }
    state.reads.set(logical, {
      logical,
      real,
      hash: coverage.hash,
      mtimeMs: coverage.mtimeMs,
      size: coverage.size,
    })
    return true
  }

  return {
    tools: INSPECT_TOOLS,
    async execute(name, argumentsJson) {
      if (state.calls >= INSPECT_LIMITS.maxToolCalls) {
        return fail(
          `tool budget exhausted (${INSPECT_LIMITS.maxToolCalls} calls); return DEFER`,
          'budget',
          true,
        )
      }
      if (state.outputBytes >= INSPECT_LIMITS.maxOutputBytes) {
        return fail(
          `evidence budget exhausted (${INSPECT_LIMITS.maxOutputBytes} bytes); return DEFER`,
          'budget',
          true,
        )
      }
      state.calls += 1
      const args = argumentObject(argumentsJson)
      if (args === undefined) return fail('tool arguments are not a JSON object')
      try {
        if (name === 'read_file') return await readOne(args)
        if (name === 'list_dir') return await listOne(args)
        if (name === 'search_files') return await searchOne(args)
        return fail(`unknown evidence tool: ${name}`)
      } catch (error) {
        if (signal?.aborted === true) throw error
        return fail(
          `evidence tool failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    },
    references: () => [...state.refs],
    problem: () => state.problem,
    invalidated: () => state.invalidated,
    async fullyRead(path) {
      const candidates = typeof path === 'string' ? [path] : path
      for (const candidate of candidates) {
        const logical = candidatePath(candidate)
        if (logical === undefined) return false
        let real: string
        try {
          real = await realpath(logical)
        } catch (error) {
          if (!isMissingPath(error)) return false
          continue
        }
        return fullReadOf(logical, real)
      }
      return false
    },
    async changedFiles() {
      const changed = new Set(state.changed)
      for (const [logical, before] of state.reads) {
        const accessed = labelOf(root, logical, before.real)
        let realNow: string
        try {
          realNow = await realpath(logical)
        } catch {
          changed.add(accessed)
          continue
        }
        if (realNow !== before.real) {
          changed.add(accessed)
          continue
        }
        try {
          const after = await stat(realNow)
          if (
            !after.isFile() ||
            after.mtimeMs !== before.mtimeMs ||
            after.size !== before.size ||
            after.size > INSPECT_LIMITS.maxFileBytes
          ) {
            changed.add(accessed)
            continue
          }
          const opened = await openApproved(realNow, accessed)
          if (opened.kind !== 'opened' || hashOf(opened.raw) !== before.hash) changed.add(accessed)
        } catch {
          changed.add(accessed)
        }
      }
      return [...changed]
    },
  }
}
