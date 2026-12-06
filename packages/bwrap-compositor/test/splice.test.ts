/**
 * Pinned-layout tests for the bwrap splice: the exact stock profile shape both confined modes must have, where mounts
 * land, the frozen gold standard from the pre-compositor implementation, and every way a non-stock layout fails closed.
 * @module dsh-bwrap-compositor/splice.test
 */
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { GOLDEN_CASES } from './fixtures/golden-argv.js'
import {
  GrantArgvError,
  MountSpecError,
  expectedStockProfileArgs,
  insertMounts,
} from '../src/splice.js'
import type { SandboxMount } from '../src/types.js'

const POLICY = {
  mode: 'workspace-write',
  workspaceRoot: '/ws/proj',
} as const

const READ_ONLY = {
  mode: 'read-only',
  workspaceRoot: '/ws/proj',
} as const

const HEAD = [
  '--ro-bind',
  '/',
  '/',
  '--dev',
  '/dev',
  '--unshare-pid',
  '--proc',
  '/proc',
  '--die-with-parent',
]

const WS_TAIL = ['--tmpfs', '/tmp', '--bind', '/ws/proj', '/ws/proj']

function stockConfined(
  policy: typeof POLICY | typeof READ_ONLY,
  command: readonly string[],
): string[] {
  return ['bwrap', ...expectedStockProfileArgs(policy), '--', ...command]
}

const MOUNT: SandboxMount = { source: '/home/u/.cache/uv', target: '/home/u/.cache/uv' }

describe('expectedStockProfileArgs', () => {
  it('workspace-write appends tmpfs and the canonical workspace bind', () => {
    expect(expectedStockProfileArgs(POLICY)).toEqual([...HEAD, ...WS_TAIL])
  })

  it('read-only is the head alone', () => {
    expect(expectedStockProfileArgs(READ_ONLY)).toEqual(HEAD)
  })
})

const scratch = mkdtempSync(join(tmpdir(), 'compositor-bwrap-'))
const extraRoot = join(scratch, 'extra')
const secondRoot = join(scratch, 'second')
const workspaceRoot = join(scratch, 'ws')
mkdirSync(extraRoot)
mkdirSync(secondRoot)
mkdirSync(workspaceRoot)
const linkedRoot = join(scratch, 'linked')
symlinkSync(extraRoot, linkedRoot)
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

describe('expectedStockProfileArgs with policy extra roots', () => {
  it('binds the workspace, then every additional root in policy order', () => {
    const policy = { ...POLICY, additionalWritableRoots: [extraRoot, secondRoot] } as const
    expect(expectedStockProfileArgs(policy)).toEqual([
      ...HEAD,
      '--tmpfs',
      '/tmp',
      '--bind',
      '/ws/proj',
      '/ws/proj',
      '--bind',
      extraRoot,
      extraRoot,
      '--bind',
      secondRoot,
      secondRoot,
    ])
  })

  it('deduplicates a root the workspace already names', () => {
    const policy = {
      mode: 'workspace-write' as const,
      workspaceRoot,
      additionalWritableRoots: [workspaceRoot, extraRoot],
    }
    expect(expectedStockProfileArgs(policy)).toEqual([
      ...HEAD,
      '--tmpfs',
      '/tmp',
      '--bind',
      workspaceRoot,
      workspaceRoot,
      '--bind',
      extraRoot,
      extraRoot,
    ])
  })

  it('read-only ignores extra roots entirely', () => {
    const policy = { ...READ_ONLY, additionalWritableRoots: [extraRoot] } as const
    expect(expectedStockProfileArgs(policy)).toEqual(HEAD)
  })

  it('a missing extra root is refused by the SDK derivation, not silently dropped', () => {
    const policy = { ...POLICY, additionalWritableRoots: [join(scratch, 'gone')] } as const
    expect(() => expectedStockProfileArgs(policy)).toThrow(/Invalid additional writable directory/u)
  })

  it('a symlinked extra root is refused (the physical path must be named)', () => {
    const policy = { ...POLICY, additionalWritableRoots: [linkedRoot] } as const
    expect(() => expectedStockProfileArgs(policy)).toThrow(/symlinked grants are not supported/u)
  })
})

describe('insertMounts', () => {
  it('splices mounts after the stock profile, before the separator', () => {
    const command = ['cargo', 'build']
    const confined = stockConfined(POLICY, command)
    expect(insertMounts(confined, command, POLICY, [MOUNT])).toEqual([
      'bwrap',
      ...HEAD,
      ...WS_TAIL,
      '--bind',
      '/home/u/.cache/uv',
      '/home/u/.cache/uv',
      '--',
      'cargo',
      'build',
    ])
  })

  it('keeps multiple mounts in contribution order', () => {
    const command = ['true']
    const result = insertMounts(stockConfined(POLICY, command), command, POLICY, [
      { source: '/a', target: '/a' },
      { source: '/b', target: '/b' },
    ])
    expect(result.slice(-8)).toEqual(['--bind', '/a', '/a', '--bind', '/b', '/b', '--', 'true'])
  })

  it('a private-state shadow mounts its source at a different target', () => {
    const command = ['semgrep', 'scan']
    const result = insertMounts(stockConfined(POLICY, command), command, POLICY, [
      { source: '/home/u/.cache/semgrep-state', target: '/home/u/.semgrep' },
    ])
    expect(result).toEqual([
      'bwrap',
      ...HEAD,
      ...WS_TAIL,
      '--bind',
      '/home/u/.cache/semgrep-state',
      '/home/u/.semgrep',
      '--',
      'semgrep',
      'scan',
    ])
  })

  it('a whole-target replacement of /tmp mounts after the stock tmpfs', () => {
    const command = ['bash', '-c', 'echo hi > /tmp/x']
    const mount: SandboxMount = { source: '/tmp/dsh-scratch/session-0123456789ab', target: '/tmp' }
    const stock = stockConfined(POLICY, command)
    const result = insertMounts(stock, command, POLICY, [mount])
    const profileEnd = 1 + expectedStockProfileArgs(POLICY).length
    expect(result).toEqual([
      ...stock.slice(0, profileEnd),
      '--bind',
      mount.source,
      mount.target,
      ...stock.slice(profileEnd),
    ])
    expect(result.indexOf('/tmp/dsh-scratch/session-0123456789ab')).toBeGreaterThan(
      result.indexOf('--tmpfs'),
    )
  })

  it('a command argument containing "--" cannot move the splice point', () => {
    const command = ['printf', '--', '--ro-bind', '/etc', '/etc']
    const confined = stockConfined(POLICY, command)
    const result = insertMounts(confined, command, POLICY, [MOUNT])
    expect(result).toEqual([
      'bwrap',
      ...HEAD,
      ...WS_TAIL,
      '--bind',
      '/home/u/.cache/uv',
      '/home/u/.cache/uv',
      '--',
      'printf',
      '--',
      '--ro-bind',
      '/etc',
      '/etc',
    ])
  })

  it('read-only stock wraps splice identically (position is layout-driven)', () => {
    const command = ['true']
    const result = insertMounts(stockConfined(READ_ONLY, command), command, READ_ONLY, [MOUNT])
    expect(result).toEqual([
      'bwrap',
      ...HEAD,
      '--bind',
      '/home/u/.cache/uv',
      '/home/u/.cache/uv',
      '--',
      'true',
    ])
  })

  it('no mounts return the argv unchanged without layout assumptions', () => {
    const weird = ['/some/wrapper', '--whatever']
    expect(insertMounts(weird, [], READ_ONLY, [])).toEqual(weird)
  })
})

describe('gold standard from the pre-compositor implementation', () => {
  for (const testCase of GOLDEN_CASES) {
    it(`${testCase.name}: reproduces the frozen argv element for element`, () => {
      const policy = { mode: testCase.policy.mode, workspaceRoot: testCase.policy.workspaceRoot }
      const confined = ['bwrap', ...expectedStockProfileArgs(policy), '--', ...testCase.command]
      const argv = insertMounts(confined, testCase.command, policy, testCase.mounts)
      expect(argv).toEqual(testCase.expectedArgv)
      expect(argv.length).toBe(testCase.expectedArgv.length)
    })
  }
})

describe('fail-closed on non-stock layouts', () => {
  const command = ['cargo', 'build']

  it('a runnerCommand wrapper prefix is refused', () => {
    const wrapped = ['/opt/bwrap-shim', ...expectedStockProfileArgs(POLICY), '--', ...command]
    expect(() => insertMounts(wrapped, command, POLICY, [MOUNT])).toThrow(GrantArgvError)
    expect(() => insertMounts(wrapped, command, POLICY, [MOUNT])).toThrow(
      /runner is "\/opt\/bwrap-shim"/u,
    )
  })

  it('a mutated profile element is refused with its index', () => {
    const mutated = stockConfined(POLICY, command)
    mutated[3] = '/dev/null'
    expect(() => insertMounts(mutated, command, POLICY, [MOUNT])).toThrow(/profile argument 2/u)
  })

  it('an extra profile argument shifts the separator and is refused', () => {
    const extra = ['bwrap', ...expectedStockProfileArgs(POLICY), '--new-flag', '--', ...command]
    expect(() => insertMounts(extra, command, POLICY, [MOUNT])).toThrow(/"--" separator/u)
  })

  it('a missing separator is refused', () => {
    const noSep = ['bwrap', ...expectedStockProfileArgs(POLICY), ...command]
    expect(() => insertMounts(noSep, command, POLICY, [MOUNT])).toThrow(/separator/u)
  })

  it('a tail that differs from the caller argv is refused', () => {
    const swapped = [
      'bwrap',
      ...expectedStockProfileArgs(POLICY),
      '--',
      'cargo',
      'build',
      '--release',
    ]
    expect(() => insertMounts(swapped, command, POLICY, [MOUNT])).toThrow(/caller argv/u)
  })

  it('the Landlock launcher is not the stock runner and is refused', () => {
    const landlock = ['/usr/lib/landlock-run', '--ro', '/', '--', ...command]
    expect(() => insertMounts(landlock, command, POLICY, [MOUNT])).toThrow(GrantArgvError)
  })

  it('a refused layout never yields an executable argv', () => {
    const wrapped = ['/opt/bwrap-shim', ...expectedStockProfileArgs(POLICY), '--', ...command]
    let returned: string[] | undefined
    try {
      returned = insertMounts(wrapped, command, POLICY, [MOUNT])
    } catch (error) {
      expect(error).toBeInstanceOf(GrantArgvError)
    }
    expect(returned).toBeUndefined()
  })
})

describe('mount specification validation', () => {
  const command = ['true']

  it('a relative source is refused before the layout is trusted', () => {
    expect(() =>
      insertMounts(stockConfined(POLICY, command), command, POLICY, [
        { source: 'relative/cache', target: '/cache' },
      ]),
    ).toThrow(MountSpecError)
  })

  it('a relative target is refused', () => {
    expect(() =>
      insertMounts(stockConfined(POLICY, command), command, POLICY, [
        { source: '/cache', target: 'tmp' },
      ]),
    ).toThrow(/has target "tmp", which is not absolute/u)
  })

  it('a newline in a path is refused (no argument injection)', () => {
    expect(() =>
      insertMounts(stockConfined(POLICY, command), command, POLICY, [
        { source: '/cache\n--dev', target: '/cache' },
      ]),
    ).toThrow(/control character/u)
  })

  it('the error names the offending mount and its role', () => {
    expect(() =>
      insertMounts(stockConfined(POLICY, command), command, POLICY, [
        { source: '/ok', target: '/ok' },
        { source: '/bad', target: 'not-absolute' },
      ]),
    ).toThrow(/mount 1 \("\/bad"\) has target/u)
  })
})
