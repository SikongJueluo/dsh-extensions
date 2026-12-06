/**
 * The pinned bwrap argv contract of `@deepseek-ai/dsh-sandbox-local`, and the one edit this package ever makes to it.
 * @module dsh-bwrap-compositor/splice
 */
import { workspaceWritableRoots } from '@deepseek-ai/dsh-sandbox'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SandboxMount } from './types.js'

const STOCK_PROFILE_HEAD: readonly string[] = Object.freeze([
  '--ro-bind',
  '/',
  '/',
  '--dev',
  '/dev',
  '--unshare-pid',
  '--proc',
  '/proc',
  '--die-with-parent',
])

/** The expected stock profile arguments for one policy (everything between the runner name and the `--` separator), mirroring `bwrapProfileArgs`. */
export function expectedStockProfileArgs(policy: SandboxPolicy): string[] {
  const args = [...STOCK_PROFILE_HEAD]
  if (policy.mode === 'workspace-write') {
    args.push('--tmpfs', '/tmp')
    for (const root of workspaceWritableRoots(policy)) args.push('--bind', root, root)
  }
  return args
}

/** Layout mismatch: the confined argv is not the pinned stock bwrap shape, or the runner cannot carry mounts. */
export class GrantArgvError extends Error {
  constructor(detail: string) {
    super(
      `bwrap-compositor: refusing to splice mounts — the confined argv is not the pinned stock bwrap layout (${detail}); fail closed instead of editing an unfamiliar sandbox layout`,
    )
    this.name = 'GrantArgvError'
  }
}

/** A contributed mount the splice layer cannot accept: a path is not absolute or carries a control character. */
export class MountSpecError extends Error {
  constructor(detail: string) {
    super(
      `bwrap-compositor: refusing to splice mounts — ${detail}; a contributor must declare absolute host and sandbox paths`,
    )
    this.name = 'MountSpecError'
  }
}

function describe(item: string): string {
  return JSON.stringify(item)
}

/**
 * Verify every contributed mount is a splitable `--bind source target` pair: absolute, and free of characters that would
 * split or forge an argv element.
 * @param mounts - the mounts collected from contributors, in mount order.
 * @throws {MountSpecError} A source or target is not absolute or carries a control character.
 */
function assertMountSpecs(mounts: readonly SandboxMount[]): void {
  for (const [index, mount] of mounts.entries()) {
    for (const [role, value] of [
      ['source', mount.source],
      ['target', mount.target],
    ] as const) {
      if (!value.startsWith('/')) {
        throw new MountSpecError(
          `mount ${index} (${JSON.stringify(mount.source)}) has ${role} ${describe(value)}, which is not absolute`,
        )
      }
      if (/[\0\r\n]/u.test(value)) {
        throw new MountSpecError(
          `mount ${index} (${JSON.stringify(mount.source)}) has ${role} ${describe(value)} containing a control character`,
        )
      }
    }
  }
}

/**
 * Verify the confined argv against the pinned stock layout and return it with the mounts spliced in before the `--` separator.
 * @param confined - the argv `super.confine()` produced.
 * @param original - the exact argv that was passed to confine.
 * @param policy - the policy the wrap was built for.
 * @param mounts - the contributed mounts in mount order; each becomes `--bind source target`.
 * @returns the confined argv with the mounts appended after the stock profile, before `--`.
 * @throws {MountSpecError} A mount is not a pair of clean absolute paths.
 * @throws {GrantArgvError} The argv is not the pinned stock layout, or the runner is not `bwrap`.
 */
export function insertMounts(
  confined: readonly string[],
  original: readonly string[],
  policy: SandboxPolicy,
  mounts: readonly SandboxMount[],
): string[] {
  if (mounts.length === 0) return [...confined]
  assertMountSpecs(mounts)
  if (confined[0] !== 'bwrap') {
    throw new GrantArgvError(
      `runner is ${describe(confined[0] ?? '<empty>')}, not the stock "bwrap" — a configured runnerCommand wrapper or a non-bwrap backend cannot carry mounts`,
    )
  }
  const expected = expectedStockProfileArgs(policy)
  for (const [index, want] of expected.entries()) {
    const got = confined[1 + index]
    if (got !== want) {
      throw new GrantArgvError(
        `profile argument ${index} is ${describe(got ?? '<missing>')}, expected ${describe(want)}`,
      )
    }
  }
  const separator = 1 + expected.length
  if (confined[separator] !== '--') {
    throw new GrantArgvError(
      `element ${separator} is ${describe(confined[separator] ?? '<missing>')}, expected the "--" separator`,
    )
  }
  const tail = confined.slice(separator + 1)
  if (tail.length !== original.length || tail.some((item, index) => item !== original[index])) {
    throw new GrantArgvError('the argv after "--" is not the caller argv verbatim')
  }
  const mountArgs: string[] = []
  for (const mount of mounts) {
    mountArgs.push('--bind', mount.source, mount.target)
  }
  return [...confined.slice(0, separator), ...mountArgs, ...confined.slice(separator)]
}
