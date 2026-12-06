/**
 * Contributor adapter tests: the mounts the compositor collects are exactly the grants the pre-migration
 * provider spliced, and every fail-closed guard still refuses the command.
 * @module dsh-toolchain-access/contributor.test
 */
import { Context } from '@deepseek-ai/cordis'
import { BwrapCompositorProvider, Config as CompositorConfig } from 'dsh-bwrap-compositor'
import { describe, expect, it } from 'vitest'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import {
  GrantArgvError,
  ToolchainGrantError,
  resolveGrants,
  toolchainContributor,
} from '../src/index.js'
import type { Config } from '../src/index.js'
import type { GrantEnv, GrantFs, PresetId } from '../src/grants.js'

interface Entry {
  dir?: boolean
  file?: boolean
  uid?: number
  mode?: number
}

/** Deterministic in-memory fs over one table. */
function fakeFs(table: Record<string, Entry>): GrantFs {
  return {
    stat: (path) => {
      const entry = table[path]
      if (entry === undefined) throw new Error(`ENOENT: ${path}`)
      return {
        isDirectory: entry.dir ?? false,
        isFile: entry.file ?? false,
        uid: entry.uid ?? 1000,
        mode: entry.mode ?? 0o755,
      }
    },
    realpath: (path) => {
      if (table[path] === undefined) throw new Error(`ENOENT: ${path}`)
      return path
    },
    ensure: () => undefined,
  }
}

const ENV: GrantEnv = {
  home: '/home/u',
  uid: 1000,
  xdgRuntimeDir: '/run/user/1000',
}

const UV_TABLE: Record<string, Entry> = {
  '/': { dir: true },
  '/ws': { dir: true },
  '/home/u/.cache/uv': { dir: true },
}

function policy(mode: SandboxPolicy['mode'], workspaceRoot = '/ws'): SandboxPolicy {
  return { mode, workspaceRoot }
}

function config(presets: readonly PresetId[], paths: Config['paths'] = {}): Config {
  return { presets, paths }
}

describe('toolchain contributor mounts', () => {
  it('returns exactly the grants the pre-migration provider spliced', () => {
    const fs = fakeFs(UV_TABLE)
    const expected = resolveGrants({
      presets: ['uv-cache'],
      overrides: {},
      env: ENV,
      workspaceRoots: ['/ws'],
      fs,
      prepare: true,
    })
    const mounts = toolchainContributor(config(['uv-cache']), ENV, fs).mounts({
      policy: policy('workspace-write'),
      session: undefined,
      runner: 'bwrap',
    })
    expect(mounts).toEqual(
      expected.binds.map((bind) => ({ source: bind.source, target: bind.destination })),
    )
    expect(mounts.length).toBeGreaterThan(0)
  })

  it('declares its registry name and mount order', () => {
    const contributor = toolchainContributor(config([]), ENV, fakeFs(UV_TABLE))
    expect(contributor.name).toBe('toolchain-access')
    expect(contributor.order).toBe(100)
  })

  it('contributes nothing when every preset is disabled', () => {
    const mounts = toolchainContributor(config([]), ENV, fakeFs(UV_TABLE)).mounts({
      policy: policy('workspace-write'),
      session: undefined,
      runner: 'bwrap',
    })
    expect(mounts).toEqual([])
  })

  it('contributes nothing outside workspace-write', () => {
    const mounts = toolchainContributor(config(['uv-cache']), ENV, fakeFs(UV_TABLE)).mounts({
      policy: policy('read-only'),
      session: undefined,
      runner: 'bwrap',
    })
    expect(mounts).toEqual([])
  })
})

describe('toolchain contributor fail-closed guards', () => {
  it('refuses every non-Linux platform in preflight, before any wrap is built', () => {
    const contributor = toolchainContributor(config(['uv-cache']), ENV, fakeFs(UV_TABLE), 'darwin')
    expect(() =>
      contributor.preflight?.({ policy: policy('workspace-write'), session: undefined }),
    ).toThrowError(/only implemented for the stock Linux bwrap backend, not darwin/u)
  })

  it('preflight stays silent without enabled presets or outside workspace-write', () => {
    const disabled = toolchainContributor(config([]), ENV, fakeFs(UV_TABLE), 'darwin')
    expect(() =>
      disabled.preflight?.({ policy: policy('workspace-write'), session: undefined }),
    ).not.toThrow()
    const readOnly = toolchainContributor(config(['uv-cache']), ENV, fakeFs(UV_TABLE), 'darwin')
    expect(() =>
      readOnly.preflight?.({ policy: policy('read-only'), session: undefined }),
    ).not.toThrow()
  })

  it('refuses a preset that cannot be honored', () => {
    const contributor = toolchainContributor(config(['cargo-cache']), ENV, fakeFs(UV_TABLE))
    expect(() =>
      contributor.mounts({
        policy: policy('workspace-write'),
        session: undefined,
        runner: 'bwrap',
      }),
    ).toThrow(ToolchainGrantError)
  })

  it('refuses a non-stock runner when it would have to carry grants', () => {
    const contributor = toolchainContributor(config(['uv-cache']), ENV, fakeFs(UV_TABLE))
    expect(() =>
      contributor.mounts({
        policy: policy('workspace-write'),
        session: undefined,
        runner: 'bwrap-wrapper',
      }),
    ).toThrowError(
      /not the stock "bwrap" — a configured runnerCommand wrapper or a non-bwrap backend cannot carry directory grants/u,
    )
  })

  it('tolerates a non-stock runner when no grant survives', () => {
    const contributor = toolchainContributor(config(['uv-cache']), ENV, fakeFs(UV_TABLE), 'linux')
    const mounts = contributor.mounts({
      policy: policy('workspace-write', '/home/u/.cache/uv'),
      session: undefined,
      runner: 'bwrap-wrapper',
    })
    expect(mounts).toEqual([])
  })

  it('exposes the argv-contract error the compositor throws', () => {
    expect(new GrantArgvError('detail').message).toContain('detail')
  })
})

describe('toolchain contributor through the compositor', () => {
  it('refuses a non-Linux execution before any wrap is produced', async () => {
    const provider = new BwrapCompositorProvider(new Context(), CompositorConfig({}))
    provider.mounts.contribute(
      toolchainContributor(config(['uv-cache']), ENV, fakeFs(UV_TABLE), 'win32'),
    )
    await expect(provider.confine(['true'], policy('workspace-write'))).rejects.toThrowError(
      /only implemented for the stock Linux bwrap backend, not win32/u,
    )
  })

  it('splices the grants it would have spliced before the migration', async () => {
    const provider = new BwrapCompositorProvider(new Context(), CompositorConfig({}))
    provider.internals.platform = 'linux'
    provider.internals.probeBwrap = () => true
    provider.mounts.contribute(toolchainContributor(config(['uv-cache']), ENV, fakeFs(UV_TABLE)))
    const { argv } = await provider.confine(['true'], policy('workspace-write'))
    expect(argv).toEqual([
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
      '/ws',
      '/ws',
      '--bind',
      '/home/u/.cache/uv',
      '/home/u/.cache/uv',
      '--',
      'true',
    ])
  })
})
