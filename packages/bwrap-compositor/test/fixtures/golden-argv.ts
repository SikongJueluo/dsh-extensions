/**
 * Frozen gold standard for the splice layer: generated from `packages/toolchain-access/src/bwrap.ts` at the pinned pre-compositor
 * change-id `svulwwkzpzkm`; regenerate with `test/fixtures/generate-golden.ts`, never edit by hand.
 * @module dsh-bwrap-compositor/golden-argv
 */

/** One policy/command/mount combination and the argv the archived implementation produced for it. */
export interface GoldenCase {
  name: string
  policy: { mode: 'workspace-write' | 'read-only'; workspaceRoot: string }
  command: string[]
  mounts: { source: string; target: string }[]
  expectedArgv: string[]
}

export const GOLDEN_CASES: readonly GoldenCase[] = [
  {
    name: 'workspace-write cache and shadow mounts',
    policy: {
      mode: 'workspace-write',
      workspaceRoot: '/ws/proj',
    },
    command: ['cargo', 'build', '--release'],
    mounts: [
      {
        source: '/home/u/.cache/uv',
        target: '/home/u/.cache/uv',
      },
      {
        source: '/home/u/.cache/semgrep-state',
        target: '/home/u/.semgrep',
      },
    ],
    expectedArgv: [
      'bwrap',
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--unshare-pid',
      '--proc',
      '/proc',
      '--die-with-parent',
      '--tmpfs',
      '/tmp',
      '--bind',
      '/ws/proj',
      '/ws/proj',
      '--bind',
      '/home/u/.cache/uv',
      '/home/u/.cache/uv',
      '--bind',
      '/home/u/.cache/semgrep-state',
      '/home/u/.semgrep',
      '--',
      'cargo',
      'build',
      '--release',
    ],
  },
  {
    name: 'read-only with a caller separator',
    policy: {
      mode: 'read-only',
      workspaceRoot: '/ws/proj',
    },
    command: ['printf', '--', '--ro-bind', '/etc', '/etc'],
    mounts: [
      {
        source: '/home/u/.cache/nix',
        target: '/home/u/.cache/nix',
      },
    ],
    expectedArgv: [
      'bwrap',
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--unshare-pid',
      '--proc',
      '/proc',
      '--die-with-parent',
      '--bind',
      '/home/u/.cache/nix',
      '/home/u/.cache/nix',
      '--',
      'printf',
      '--',
      '--ro-bind',
      '/etc',
      '/etc',
    ],
  },
  {
    name: 'workspace-write without mounts',
    policy: {
      mode: 'workspace-write',
      workspaceRoot: '/ws/proj',
    },
    command: ['true'],
    mounts: [],
    expectedArgv: [
      'bwrap',
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--unshare-pid',
      '--proc',
      '/proc',
      '--die-with-parent',
      '--tmpfs',
      '/tmp',
      '--bind',
      '/ws/proj',
      '/ws/proj',
      '--',
      'true',
    ],
  },
]
