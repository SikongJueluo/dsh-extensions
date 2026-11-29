import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, open, opendir, readlink, realpath, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Logger } from '@deepseek-ai/cordis'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { debugQuietly, errorTag } from './diagnostics.js'
import { isRecord } from './record.js'

export interface InspectResult {
  text: string

  isError: boolean

  incomplete?: boolean
}

export interface InspectProblem {
  readonly category: 'evidence-unavailable' | 'evidence-changed'
  readonly message: string
}

type ReadStatus = { kind: 'read' } | { kind: 'unread'; path: string } | { kind: 'unavailable' }

export interface Inspector {
  readonly tools: readonly ToolSchema[]

  execute(name: string, argumentsJson: string): Promise<InspectResult>

  references(): readonly string[]

  changedFiles(): Promise<readonly string[]>

  /**
   * Checks the first existing candidate in order, using only metadata and recorded coverage.
   * A refused or unverifiable candidate stops the search.
   */
  readStatus(path: string | readonly string[]): Promise<ReadStatus>

  problem(): InspectProblem | undefined

  invalidated(): boolean
}

const INSPECT_TOOLS = [
  {
    name: 'read_file',
    description:
      'Read one UTF-8 text file, read-only. Text files outside the session workspace may be read too; results are line-numbered.',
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
          minimum: 1,
          description: '1-based first line to return; defaults to 1.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          description: 'Number of lines to return. Omit to read through the end of the file.',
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
      'Case-insensitive literal text search across text files; skips VCS, cache, dependency, build, and sensitive directories.',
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
] satisfies readonly ToolSchema[]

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

function lineRange(start: number, end: number): string {
  return start === end ? `${start}` : `${start}-${end}`
}

function isDeniedComponent(name: string): boolean {
  return DENIED_DIRS.has(name) || DENIED_FILE.test(name)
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

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

interface Resolved {
  logical: string

  real: string

  label: string
}

type LookupFailure = { kind: 'missing' | 'refused'; message: string }

interface ReadVersion {
  logical: string
  real: string
  hash: string
  mtimeMs: number
  size: number
}

type OpenResult =
  | { kind: 'opened'; hash: string; totalLines: number; mtimeMs: number; size: number }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'refused'; reason: string }

type OpenDirResult =
  | { kind: 'opened'; dir: string; close(): Promise<void> }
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
  refs: Set<string>
  reads: Map<string, ReadVersion>
  coverage: Map<string, ReadCoverage>
  fatalProblem?: InspectProblem
  lookupMiss?: InspectProblem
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

type LineVisitor = (lines: readonly string[], firstLine: number) => void

async function readContent(
  handle: FileHandle,
  signal: AbortSignal | undefined,
  onLines?: LineVisitor,
): Promise<{ hash: string; totalLines: number } | undefined> {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(64 * 1024)
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let line = ''
  let totalLines = 1
  for (;;) {
    signal?.throwIfAborted()
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
    signal?.throwIfAborted()
    if (bytesRead === 0) break
    const bytes = buffer.subarray(0, bytesRead)
    hash.update(bytes)
    if (onLines === undefined) continue
    if (bytes.includes(0)) return undefined
    const text = decoder.decode(bytes, { stream: true })
    const lines = text.split('\n')
    const trailing = lines.pop() ?? ''
    if (lines.length === 0) {
      line += trailing
      continue
    }
    lines[0] = line + (lines[0] ?? '')
    onLines(lines, totalLines)
    totalLines += lines.length
    line = trailing
  }
  if (onLines !== undefined) onLines([line + decoder.decode()], totalLines)
  return { hash: hash.digest('hex'), totalLines }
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
    refs: new Set(),
    reads: new Map(),
    coverage: new Map(),
    invalidated: false,
    changed: new Set(),
  }

  const markProblem = (category: InspectProblem['category'], message: string): void => {
    state.fatalProblem ??= { category, message }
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
    if (isAbsolute(input)) return input
    if (!state.cwdVerified) return undefined
    return `${state.cwd}${sep}${input}`
  }

  const resolvePath = async (input: string): Promise<Resolved | LookupFailure> => {
    const logical = candidatePath(input)
    if (logical === undefined) {
      return {
        kind: 'refused',
        message: `path is unverifiable: the working directory ${cwd ?? 'unavailable'} cannot be resolved`,
      }
    }
    const spelledRefusal = deny(input, logical, logical)
    if (spelledRefusal !== undefined) return { kind: 'refused', message: spelledRefusal }
    const unavailable = `path is unavailable: ${input}`
    let prefix = logical
    for (;;) {
      signal?.throwIfAborted()
      let real: string
      try {
        real = await realpath(prefix)
      } catch (error) {
        if (!isMissingPath(error) || state.reads.has(logical))
          return { kind: 'refused', message: unavailable }
        try {
          await lstat(prefix)
          return { kind: 'refused', message: unavailable }
        } catch (entryError) {
          if (!isMissingPath(entryError)) return { kind: 'refused', message: unavailable }
        }
        const parent = dirname(prefix)
        if (parent === prefix) return { kind: 'refused', message: unavailable }
        prefix = parent
        continue
      }
      const target =
        prefix === logical ? real : resolve(`${real}${sep}${logical.slice(prefix.length)}`)
      const label = labelOf(root, logical, target)
      const refused = deny(label, real, target)
      if (refused !== undefined) return { kind: 'refused', message: refused }
      if (!procFd && !contains(root, target)) {
        return {
          kind: 'refused',
          message: `path is unverifiable: cross-directory evidence cannot be verified on this platform: ${input}`,
        }
      }
      if (prefix !== logical) return { kind: 'missing', message: unavailable }
      return { logical, real, label }
    }
  }

  const failedLookup = ({ kind, message }: LookupFailure): InspectResult => {
    if (kind === 'refused') return fail(message)
    state.lookupMiss = { category: 'evidence-unavailable', message }
    return { text: message, isError: true }
  }

  const invalidate = (label: string): void => {
    state.invalidated = true
    state.changed.add(label)
    markProblem('evidence-changed', `evidence changed during the investigation: ${label}`)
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
      invalidate(resolved.label)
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
    onLines?: LineVisitor,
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
      const content = await readContent(handle, signal, onLines)
      if (content === undefined)
        return { kind: 'unavailable', reason: `not a UTF-8 text file: ${label}` }
      return { kind: 'opened', ...content, mtimeMs: info.mtimeMs, size: info.size }
    } finally {
      await handle.close()
    }
  }

  const openApprovedDir = async (
    real: string,
    label: string,
    source = real,
  ): Promise<OpenDirResult> => {
    signal?.throwIfAborted()
    let expected
    try {
      expected = await stat(source)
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
      return { kind: 'opened', dir: real, close: () => Promise.resolve() }
    }
    let handle: FileHandle
    try {
      handle = await open(
        source,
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
      kept = true
      return { kind: 'opened', dir, close: () => handle.close() }
    } finally {
      if (!kept) await handle.close().catch(() => undefined)
    }
  }

  const readOne = async (args: Record<string, unknown>): Promise<InspectResult> => {
    const input = stringArgument(args, 'path')
    if (input === undefined) return fail('read_file needs a path')
    if (args.offset !== undefined && !positiveInteger(args.offset))
      return fail('read_file offset must be a positive integer')
    if (args.limit !== undefined && !positiveInteger(args.limit))
      return fail('read_file limit must be a positive integer')
    const offset = args.offset ?? 1
    const limit = args.limit ?? Infinity
    const resolved = await resolvePath(input)
    if ('kind' in resolved) return failedLookup(resolved)
    const chunks: string[] = []
    let returned = 0
    const opened = await openApproved(resolved.real, resolved.label, (lines, firstLine) => {
      const from = Math.max(0, offset - firstLine)
      const selected = lines.slice(from, from + limit - returned)
      if (selected.length === 0) return
      chunks.push(selected.map((line, i) => `${firstLine + from + i}: ${line}`).join('\n'))
      returned += selected.length
    })
    if (opened.kind !== 'opened') return fail(opened.reason)
    if (offset > opened.totalLines) {
      return fail(
        `offset ${offset} is past the end of ${resolved.label} (${opened.totalLines} lines)`,
      )
    }
    if (!recordRead(resolved, opened.hash, opened)) {
      return fail(
        `evidence changed since it was first read: ${resolved.label}`,
        'evidence-changed',
        true,
      )
    }
    recordCoverage(resolved.real, opened.hash, opened, opened.totalLines, offset, returned)
    state.refs.add(`${resolved.label}:${lineRange(offset, offset + returned - 1)}`)
    delete state.lookupMiss
    return { text: chunks.join('\n'), isError: false }
  }

  const listOne = async (args: Record<string, unknown>): Promise<InspectResult> => {
    const input = stringArgument(args, 'path') ?? '.'
    const resolved = await resolvePath(input)
    if ('kind' in resolved) return failedLookup(resolved)
    const opened = await openApprovedDir(resolved.real, resolved.label)
    if (opened.kind !== 'opened') return fail(opened.reason)
    try {
      const lines: string[] = []
      for await (const entry of await opendir(opened.dir)) {
        signal?.throwIfAborted()
        const full = join(resolved.real, entry.name)
        if (deny(labelOf(root, full, full), full, full) !== undefined) continue
        if (entry.isDirectory()) lines.push(`dir  ${entry.name}/`)
        else if (entry.isSymbolicLink()) lines.push(`link ${entry.name}`)
        else {
          const child = await lstat(join(opened.dir, entry.name))
          lines.push(`file ${entry.name} (${child.size} bytes)`)
        }
      }
      state.refs.add(resolved.label === '.' ? 'list:.' : `list:${resolved.label}`)
      return { text: lines.join('\n'), isError: false }
    } finally {
      await opened.close()
    }
  }

  const searchOne = async (args: Record<string, unknown>): Promise<InspectResult> => {
    const needle = stringArgument(args, 'text')
    if (needle === undefined) return fail('search_files needs literal text')
    const input = stringArgument(args, 'path') ?? '.'
    const resolved = await resolvePath(input)
    if ('kind' in resolved) return failedLookup(resolved)
    const needleLower = needle.toLowerCase()
    let matches = ''
    const searchFile = async (file: Resolved, source: string): Promise<string | undefined> => {
      let found = ''
      const refs: string[] = []
      const opened = await openApproved(
        file.real,
        file.label,
        (lines, firstLine) => {
          const group: string[] = []
          lines.forEach((line, index) => {
            if (!line.toLowerCase().includes(needleLower)) return
            const ref = `${file.label}:${firstLine + index}`
            group.push(`${ref}: ${line.trim()}\n`)
            refs.push(ref)
          })
          found += group.join('')
        },
        source,
      )
      if (opened.kind !== 'opened') return opened.reason
      if (!recordRead(file, opened.hash, opened))
        return `evidence changed during search: ${file.label}`
      for (const ref of refs) state.refs.add(ref)
      matches += found
      return undefined
    }

    let incomplete: string | undefined
    const visit = async (real: string, source: string): Promise<void> => {
      const opened = await openApprovedDir(real, labelOf(root, real, real), source)
      if (opened.kind !== 'opened') {
        incomplete ??= opened.reason
        return
      }
      try {
        for await (const entry of await opendir(opened.dir)) {
          signal?.throwIfAborted()
          const full = join(real, entry.name)
          if (deny(labelOf(root, full, full), full, full) !== undefined) continue
          const child = join(opened.dir, entry.name)
          if (entry.isDirectory()) {
            if (!SEARCH_SKIP_DIRS.has(entry.name)) await visit(full, child)
          } else if (entry.isFile()) {
            const problem = await searchFile(
              { logical: full, real: full, label: labelOf(root, full, full) },
              child,
            )
            if (problem !== undefined) incomplete ??= problem
          }
        }
      } finally {
        await opened.close()
      }
    }

    if ((await stat(resolved.real)).isDirectory()) await visit(resolved.real, resolved.real)
    else {
      const problem = await searchFile(resolved, resolved.real)
      if (problem !== undefined)
        return fail(problem, state.invalidated ? 'evidence-changed' : 'evidence-unavailable')
    }
    const text = matches === '' ? `no matches for ${JSON.stringify(needle)}` : matches.slice(0, -1)
    if (incomplete !== undefined)
      return fail(`${text}\nsearch incomplete: ${incomplete}`, 'evidence-unavailable', true)
    return { text, isError: false }
  }

  const versionChanged = async (before: ReadVersion): Promise<boolean> => {
    signal?.throwIfAborted()
    try {
      const realNow = await realpath(before.logical)
      if (realNow !== before.real) return true
      const after = await stat(realNow)
      if (!after.isFile() || after.mtimeMs !== before.mtimeMs || after.size !== before.size)
        return true
      const opened = await openApproved(realNow, labelOf(root, before.logical, before.real))
      return opened.kind !== 'opened' || opened.hash !== before.hash
    } catch {
      signal?.throwIfAborted()
      return true
    }
  }

  const statusOf = async (
    { logical, real, label }: Resolved,
    path: string,
  ): Promise<ReadStatus> => {
    if (state.changed.has(label)) return { kind: 'unavailable' }
    let current
    try {
      current = await stat(real)
      if (!current.isFile()) return { kind: 'unavailable' }
      await access(real, constants.R_OK)
    } catch {
      return { kind: 'unavailable' }
    }
    const coverage = state.coverage.get(real)
    const prior = state.reads.get(logical)
    if (
      (prior !== undefined && prior.real !== real) ||
      (coverage !== undefined &&
        (coverage.mtimeMs !== current.mtimeMs ||
          coverage.size !== current.size ||
          (prior !== undefined && prior.hash !== coverage.hash)))
    ) {
      invalidate(label)
      return { kind: 'unavailable' }
    }
    const only = coverage?.ranges[0]
    if (
      coverage === undefined ||
      coverage.ranges.length !== 1 ||
      only === undefined ||
      only[0] > 1 ||
      only[1] < coverage.totalLines
    ) {
      return { kind: 'unread', path }
    }
    if (prior === undefined) {
      const binding = {
        logical,
        real,
        hash: coverage.hash,
        mtimeMs: coverage.mtimeMs,
        size: coverage.size,
      }
      if (await versionChanged(binding)) {
        invalidate(label)
        return { kind: 'unavailable' }
      }
      state.reads.set(logical, binding)
    }
    return { kind: 'read' }
  }

  return {
    tools: INSPECT_TOOLS,
    async execute(name, argumentsJson) {
      signal?.throwIfAborted()
      const args = argumentObject(argumentsJson)
      if (args === undefined) return fail('tool arguments are not a JSON object')
      const tool = INSPECT_TOOLS.find((item) => item.name === name)
      if (tool === undefined) return fail(`unknown evidence tool: ${name}`)
      if (Object.keys(args).some((key) => !Object.hasOwn(tool.parameters.properties, key)))
        return fail(`unexpected argument for ${name}`)
      if ('path' in args && stringArgument(args, 'path') === undefined)
        return fail(`${name} needs a non-empty path`)
      try {
        if (name === 'read_file') return await readOne(args)
        if (name === 'list_dir') return await listOne(args)
        return await searchOne(args)
      } catch (error) {
        if (signal?.aborted === true) throw error
        return fail(
          `evidence tool failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    },
    references: () => [...state.refs],
    problem: () => state.fatalProblem ?? state.lookupMiss,
    invalidated: () => state.invalidated,
    async readStatus(path) {
      const candidates = typeof path === 'string' ? [path] : path
      for (const candidate of candidates) {
        const resolved = await resolvePath(candidate)
        if (!('kind' in resolved)) return statusOf(resolved, candidate)
        if (resolved.kind === 'refused') return { kind: 'unavailable' }
      }
      return { kind: 'unavailable' }
    },
    async changedFiles() {
      const changed = new Set(state.changed)
      for (const before of state.reads.values()) {
        if (await versionChanged(before)) changed.add(labelOf(root, before.logical, before.real))
      }
      return [...changed]
    },
  }
}
