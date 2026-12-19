/**
 * Refuse file-tool mutations under the host /tmp: bash's /tmp is the session scratch directory, while a
 * file-tool write there lands in the harness process's own /tmp, which no shell ever reads.
 * @module dsh-session-tmp/guard
 */
import { isAbsolute, relative, resolve } from 'node:path'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ToolErrorInfo } from '@deepseek-ai/dsh-tools'

/** One tool call as the guard sees it: the tool name, its parsed arguments, and the calling session. */
export interface ScratchCall {
  readonly name: string
  readonly arguments: unknown
  readonly session: Session | undefined
}

/** Host facts the guard needs, injected so tests stay deterministic; `hostTmp` is the canonical host /tmp. */
export interface ScratchGuardContext {
  /** Whether this session's bash really replaced /tmp with the scratch directory. */
  active(session: Session | undefined): boolean
  readonly hostTmp: string
  /** This session's scratch directory, or undefined when it has none. */
  scratchDir(session: Session | undefined): string | undefined
  /** The working directory a relative argument resolves against. */
  cwd(session: Session | undefined): string | undefined
}

type PathExtractor = (args: unknown) => readonly string[]

const ERROR: ToolErrorInfo = { name: 'session-tmp', code: 'SESSION_TMP_USE_DSH_SCRATCH' }

const MUTATIONS: Readonly<Record<string, PathExtractor>> = {
  write: (args) => spellings(field(args, 'file_path')),
  edit: (args) => spellings(field(args, 'file_path')),
  str_replace_editor: (args) => {
    const command = field(args, 'command')
    return command === 'create' || command === 'str_replace' || command === 'insert'
      ? spellings(field(args, 'path'))
      : []
  },
  apply_patch: (args) => patchSpellings(field(args, 'input')),
}

function field(args: unknown, key: string): unknown {
  return typeof args === 'object' && args !== null ? (Reflect.get(args, key) as unknown) : undefined
}

function spellings(value: unknown): readonly string[] {
  return typeof value === 'string' && value.trim().length > 0 ? [value] : []
}

function patchSpellings(input: unknown): readonly string[] {
  if (typeof input !== 'string') return []
  const paths: string[] = []
  for (const line of input.split('\n')) {
    const match =
      /^\*\*\* (?:Add|Update|Delete) File: (.+)$/u.exec(line) ??
      /^\*\*\* Move to: (.+)$/u.exec(line)
    if (match?.[1] !== undefined) paths.push(match[1].trim())
  }
  return paths
}

function isUnder(path: string, root: string): boolean {
  const rest = relative(root, path)
  return rest === '' || (!rest.startsWith('..') && !isAbsolute(rest))
}

function reasonFor(target: string, scratch: string): string {
  return (
    `file tools cannot write /tmp: bash's /tmp is this session's scratch directory (${scratch}), so ` +
    `writing ${target} lands in the harness process's own /tmp, which no shell ever reads. ` +
    `Write to ${scratch} instead; bash reaches the same directory as $DSH_SCRATCH.`
  )
}

/**
 * Deny a file-tool mutation that would write the harness process's /tmp instead of the session scratch.
 * @param call - the tool name, its arguments, and the calling session.
 * @param context - the activation switch, host /tmp, the session scratch directory, and its cwd.
 * @returns the denial to hand the model, or undefined to leave the call alone.
 */
export function scratchWriteDenial(
  call: ScratchCall,
  context: ScratchGuardContext,
): { reason: string; info: ToolErrorInfo } | undefined {
  const extract = MUTATIONS[call.name]
  if (extract === undefined) return undefined
  const targets = extract(call.arguments)
  if (targets.length === 0 || !context.active(call.session)) return undefined
  const scratch = context.scratchDir(call.session)
  if (scratch === undefined) return undefined
  const cwd = context.cwd(call.session) ?? process.cwd()
  const stray = targets
    .map((target) => resolve(cwd, target))
    .find((target) => isUnder(target, context.hostTmp) && !isUnder(target, scratch))
  if (stray === undefined) return undefined
  return { reason: reasonFor(stray, scratch), info: ERROR }
}
