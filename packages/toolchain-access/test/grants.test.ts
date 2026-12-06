/**
 * Grant-plan unit tests: pure `resolveGrants` over a fake filesystem, one behavioral fact per case - default derivation, operator-statement trust, every fail-closed floor, and the dedupe/workspace subtraction rules.
 * @module dsh-toolchain-access/grants.test
 */
import { describe, expect, it } from 'vitest'
import {
  defaultBaseTrees,
  pathCovers,
  resolveGrants,
  type GrantEnv,
  type GrantFs,
  type GrantOverrides,
  type PresetId,
} from '../src/grants.js'

interface Entry {
  target?: string
  dir?: boolean
  file?: boolean
  uid?: number
  mode?: number
}

/** Deterministic in-memory fs over ONE table the test (and its ensure) mutates. */
function fakeFs(table: Record<string, Entry>): GrantFs {
  const stat = (path: string) => {
    const entry = table[path]
    if (entry === undefined) throw new Error(`ENOENT: ${path}`)
    return {
      isDirectory: entry.dir ?? false,
      isFile: entry.file ?? false,
      uid: entry.uid ?? 1000,
      mode: entry.mode ?? 0o755,
    }
  }
  return {
    stat,
    realpath: (path: string): string => {
      let current = path
      for (let hop = 0; hop < 16; hop += 1) {
        const entry = table[current]
        if (entry === undefined) throw new Error(`ENOENT: ${current}`)
        if (entry.target === undefined) return current
        current = entry.target
      }
      throw new Error('symlink cycle')
    },
  }
}

const ENV: GrantEnv = {
  home: '/home/u',
  uid: 1000,
  xdgRuntimeDir: '/run/user/1000',
}

/** Resolve with only the paths the test cares about filled in. */
function plan(
  presets: readonly PresetId[],
  entries: Record<string, Entry>,
  extra: {
    overrides?: GrantOverrides
    env?: Partial<GrantEnv>
    workspaceRoots?: readonly string[]
    prepare?: boolean
    ensureError?: { path: string; code: string }
  } = {},
) {
  const table: Record<string, Entry> = { '/': { dir: true }, ...entries }
  const ensured: { path: string; kind: string }[] = []
  const fs: GrantFs = fakeFs(table)
  fs.ensure = (path, kind) => {
    if (extra.ensureError?.path === path) {
      throw Object.assign(new Error('sensitive detail'), { code: extra.ensureError.code })
    }
    ensured.push({ path, kind })
    table[path] =
      kind === 'lock-file' || kind === 'state-file'
        ? { file: true, mode: 0o644 }
        : { dir: true, mode: kind === 'lock-dir' ? 0o700 : 0o755 }
  }
  const result = resolveGrants({
    presets,
    overrides: extra.overrides ?? {},
    env: { ...ENV, ...extra.env },
    workspaceRoots: extra.workspaceRoots ?? [],
    fs,
    prepare: extra.prepare,
  })
  return { ...result, ensured }
}

const dir = (overrides: Entry = {}): Entry => ({ dir: true, ...overrides })

describe('default derivation', () => {
  it('derives every preset from HOME/XDG defaults', () => {
    const result = plan(
      ['uv-cache', 'cargo-cache', 'pnpm-store', 'pnpm-runtime-locks', 'pnpm-engine'],
      {
        '/home/u/.cache/uv': dir(),
        '/home/u/.cargo/registry': dir(),
        '/home/u/.cargo/git': dir(),
        '/home/u/.cargo/.package-cache': { file: true, mode: 0o644 },
        '/home/u/.cargo/.package-cache-mutate': { file: true, mode: 0o644 },
        '/home/u/.cargo/.global-cache': { file: true, mode: 0o644 },
        '/home/u/.local/share/pnpm/store': dir(),
        '/home/u/.local/share/pnpm': dir(),
        '/run/user/1000': { dir: true, mode: 0o700 },
        '/run/user/1000/pnpm-store-operation-locks-1000': { dir: true, mode: 0o700 },
      },
    )
    expect(result.issues).toEqual([])
    expect(result.binds.map((bind) => bind.source)).toEqual([
      '/home/u/.cache/uv',
      '/home/u/.cargo/registry',
      '/home/u/.cargo/git',
      '/home/u/.cargo/.package-cache',
      '/home/u/.cargo/.package-cache-mutate',
      '/home/u/.cargo/.global-cache',
      '/run/user/1000/pnpm-store-operation-locks-1000',
      '/home/u/.local/share/pnpm',
    ])
  })

  it('honors exported anchors (CARGO_HOME, PNPM_HOME, XDG_*) even outside HOME', () => {
    const result = plan(
      ['cargo-cache', 'pnpm-store'],
      {
        '/data/cargo/registry': dir(),
        '/data/cargo/git': dir(),
        '/data/cargo/.package-cache': { file: true, mode: 0o644 },
        '/data/cargo/.package-cache-mutate': { file: true, mode: 0o644 },
        '/data/cargo/.global-cache': { file: true, mode: 0o644 },
        '/data/pnpm/store': dir(),
      },
      { env: { cargoHome: '/data/cargo', pnpmHome: '/data/pnpm' } },
    )
    expect(result.issues).toEqual([])
    expect(result.binds.map((bind) => bind.source)).toEqual([
      '/data/cargo/registry',
      '/data/cargo/git',
      '/data/cargo/.package-cache',
      '/data/cargo/.package-cache-mutate',
      '/data/cargo/.global-cache',
      '/data/pnpm/store',
    ])
  })

  it('real filesystem: symlinked runtime root, first initialization is not misrefused', async () => {
    const { mkdtempSync, mkdirSync, symlinkSync, rmSync, statSync } = await import('node:fs')
    const path = await import('node:path')
    const join = path.join.bind(path)
    const dirname = path.dirname.bind(path)
    const { fileURLToPath } = await import('node:url')
    const { nodeGrantFs, resolveGrants: resolve } = await import('../src/index.js')
    const workspace = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
    const root = mkdtempSync(join(workspace, '.tca-runtime-'))
    try {
      const realRuntime = join(root, 'real-runtime')
      mkdirSync(realRuntime, { recursive: true, mode: 0o700 })
      symlinkSync(realRuntime, join(root, 'link-runtime'))
      const lockName = `pnpm-store-operation-locks-${process.getuid?.() ?? 1000}`
      const env = {
        home: join(root, 'home'),
        uid: process.getuid?.() ?? -1,
        xdgRuntimeDir: join(root, 'link-runtime'),
      }
      const first = resolve({
        presets: ['pnpm-runtime-locks'],
        overrides: {},
        env,
        workspaceRoots: [],
        fs: nodeGrantFs(),
        prepare: true,
      })
      expect(first.issues).toEqual([])
      expect(first.binds.map((bind) => bind.source)).toEqual([join(realRuntime, lockName)])
      const stats = statSync(join(realRuntime, lockName))
      expect(stats.isDirectory()).toBe(true)
      expect(stats.mode & 0o777).toBe(0o700)
      const again = resolve({
        presets: ['pnpm-runtime-locks'],
        overrides: {},
        env,
        workspaceRoots: [],
        fs: nodeGrantFs(),
      })
      expect(again.issues).toEqual([])
      expect(again.binds.map((bind) => bind.source)).toEqual([join(realRuntime, lockName)])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses pnpm-runtime-locks without XDG_RUNTIME_DIR (shared lock domain would split)', () => {
    const result = plan(['pnpm-runtime-locks'], {}, { env: { xdgRuntimeDir: undefined } })
    expect(result.binds).toEqual([])
    expect(result.issues).toHaveLength(1)
    expect(result.issues[0]?.reason).toBe('runtime-dir-unset')
  })

  it('just-runtime binds exactly $XDG_RUNTIME_DIR/just and prepares it 0700 at confine time', () => {
    const standard = plan(['just-runtime'], {
      '/run/user/1000': { dir: true, mode: 0o700 },
      '/run/user/1000/just': dir({ mode: 0o700 }),
    })
    expect(standard.issues).toEqual([])
    expect(standard.binds).toEqual([
      { source: '/run/user/1000/just', destination: '/run/user/1000/just', preset: 'just-runtime' },
    ])

    const missing = plan(
      ['just-runtime'],
      { '/run/user/1000': { dir: true, mode: 0o700 } },
      {
        prepare: true,
      },
    )
    expect(missing.issues).toEqual([])
    expect(missing.binds.map((bind) => bind.source)).toEqual(['/run/user/1000/just'])
    expect(missing.ensured).toEqual([{ path: '/run/user/1000/just', kind: 'lock-dir' }])
  })

  it('just-runtime fails closed when the runtime dir is unset, missing, or not private', () => {
    const unset = plan(['just-runtime'], {}, { env: { xdgRuntimeDir: undefined } })
    expect(unset.binds).toEqual([])
    expect(unset.issues[0]?.reason).toBe('runtime-dir-unset')

    const groupWritable = plan(['just-runtime'], { '/run/user/1000': { dir: true, mode: 0o775 } })
    expect(groupWritable.binds).toEqual([])
    expect(groupWritable.issues[0]?.reason).toBe('runtime-dir-unwritable')

    const missingDir = plan(['just-runtime'], {})
    expect(missingDir.binds).toEqual([])
    expect(missingDir.issues[0]?.reason).toBe('runtime-dir-unwritable')

    const foreign = plan(['just-runtime'], { '/run/user/1000': { dir: true, mode: 0o700, uid: 0 } })
    expect(foreign.binds).toEqual([])
    expect(foreign.issues[0]?.reason).toBe('runtime-dir-unwritable')
  })

  it('a broken runtime dir poisons both runtime-dir presets together (no partial grants)', () => {
    const result = plan(['pnpm-runtime-locks', 'just-runtime'], {
      '/run/user/1000': { dir: true, mode: 0o775 },
      '/run/user/1000/pnpm-store-operation-locks-1000': { dir: true, mode: 0o700 },
      '/run/user/1000/just': { dir: true, mode: 0o700 },
    })
    expect(result.binds).toEqual([])
    expect(result.issues.map((issue) => issue.preset)).toEqual([
      'pnpm-runtime-locks',
      'just-runtime',
    ])
    expect(result.issues.every((issue) => issue.reason === 'runtime-dir-unwritable')).toBe(true)
  })

  it('an explicit lock-dir override does NOT skip the runtime-root validation', () => {
    const groupWritable = plan(
      ['pnpm-runtime-locks'],
      {
        '/run/user/1000': { dir: true, mode: 0o775 },
        '/run/user/1000/pnpm-store-operation-locks-1000': { dir: true, mode: 0o700 },
      },
      { overrides: { pnpmRuntimeLocks: '/run/user/1000/pnpm-store-operation-locks-1000' } },
    )
    expect(groupWritable.binds).toEqual([])
    expect(groupWritable.issues[0]?.reason).toBe('runtime-dir-unwritable')

    const unset = plan(
      ['pnpm-runtime-locks'],
      { '/data/my-locks': dir() },
      { env: { xdgRuntimeDir: undefined }, overrides: { pnpmRuntimeLocks: '/data/my-locks' } },
    )
    expect(unset.binds).toEqual([])
    expect(unset.issues[0]?.reason).toBe('runtime-dir-unset')
  })

  it('an explicit lock-dir override must BE the dir pnpm actually locks', () => {
    const standard = {
      '/run/user/1000': { dir: true, mode: 0o700 },
      '/run/user/1000/pnpm-store-operation-locks-1000': { dir: true, mode: 0o700 },
    } as const
    const sameDir = plan(
      ['pnpm-runtime-locks'],
      { ...standard },
      {
        overrides: { pnpmRuntimeLocks: '/run/user/1000/pnpm-store-operation-locks-1000' },
      },
    )
    expect(sameDir.issues).toEqual([])
    expect(sameDir.binds.map((bind) => bind.source)).toEqual([
      '/run/user/1000/pnpm-store-operation-locks-1000',
    ])

    const relocated = plan(
      ['pnpm-runtime-locks'],
      { ...standard, '/data/my-locks': dir() },
      {
        overrides: { pnpmRuntimeLocks: '/data/my-locks' },
      },
    )
    expect(relocated.binds).toEqual([])
    expect(relocated.issues[0]?.reason).toBe('lock-dir-mismatch')
    expect(relocated.issues[0]?.message).toContain('/run/user/1000/pnpm-store-operation-locks-1000')
  })
})

describe('typst-cache', () => {
  it.each([
    [undefined, '/home/u/.cache/typst'],
    ['/data/cache/', '/data/cache/typst'],
  ])('binds exactly the Typst cache for XDG_CACHE_HOME=%s', (xdgCacheHome, cache) => {
    const result = plan(['typst-cache'], { [cache]: dir() }, { env: { xdgCacheHome } })
    expect(result.issues).toEqual([])
    expect(result.binds).toEqual([{ source: cache, destination: cache, preset: 'typst-cache' }])
  })

  it('prepares only the missing Typst cache at confine time', () => {
    const result = plan(['typst-cache'], {}, { prepare: true })
    expect(result.issues).toEqual([])
    expect(result.ensured).toEqual([{ path: '/home/u/.cache/typst', kind: 'cache-dir' }])
  })

  it.each(['/home/u/.cache', '/home/u/.cache/neighbour'])('rejects a symlink to %s', (target) => {
    const result = plan(['typst-cache'], {
      '/home/u/.cache/typst': { target },
      [target]: dir(),
    })
    expect(result.binds).toEqual([])
    expect(result.issues[0]?.reason).toBe('cache-dir-mismatch')
  })

  it('rejects a regular file at the cache path', () => {
    const result = plan(['typst-cache'], {
      '/home/u/.cache/typst': { file: true, mode: 0o644 },
    })
    expect(result.binds).toEqual([])
    expect(result.issues[0]?.reason).toBe('not-a-directory')
  })
})

describe('nix-cache', () => {
  it.each([
    [undefined, undefined, '/home/u/.cache/nix'],
    [undefined, '/data/nix-cache', '/data/nix-cache/nix'],
    ['/data/moved', undefined, '/data/moved/nix'],
  ])(
    'binds exactly the nix client cache for NIX_CACHE_HOME=%s, XDG_CACHE_HOME=%s',
    (nixCacheHome, xdgCacheHome, cache) => {
      const result = plan(
        ['nix-cache'],
        { [cache]: dir() },
        { env: { nixCacheHome, xdgCacheHome } },
      )
      expect(result.issues).toEqual([])
      expect(result.binds).toEqual([{ source: cache, destination: cache, preset: 'nix-cache' }])
    },
  )

  it('prepares only the missing nix cache at confine time (never an explicit anchor)', () => {
    const missing = plan(['nix-cache'], {}, { prepare: true })
    expect(missing.issues).toEqual([])
    expect(missing.ensured).toEqual([{ path: '/home/u/.cache/nix', kind: 'cache-dir' }])

    const explicit = plan(
      ['nix-cache'],
      {},
      { env: { nixCacheHome: '/data/nix-base' }, prepare: true },
    )
    expect(explicit.binds).toEqual([])
    expect(explicit.ensured).toEqual([])
    expect(explicit.issues[0]?.reason).toBe('missing')

    const existingUnderEnv = plan(
      ['nix-cache'],
      { '/data/nix-base/nix': dir() },
      { env: { nixCacheHome: '/data/nix-base' } },
    )
    expect(existingUnderEnv.issues).toEqual([])
    expect(existingUnderEnv.binds.map((bind) => bind.source)).toEqual(['/data/nix-base/nix'])
    expect(existingUnderEnv.ensured).toEqual([])
  })
})

describe('fail-closed validation', () => {
  it('reports a missing path with the preset named', () => {
    const result = plan(['uv-cache'], {})
    expect(result.binds).toEqual([])
    expect(result.issues).toHaveLength(1)
    expect(result.issues[0]?.reason).toBe('missing')
    expect(result.issues[0]?.message).toContain('uv-cache')
    expect(result.issues[0]?.message).toContain('/home/u/.cache/uv')
  })

  it('refuses foreign-owned paths', () => {
    const result = plan(['uv-cache'], { '/home/u/.cache/uv': dir({ uid: 0 }) })
    expect(result.issues[0]?.reason).toBe('not-owner')
  })

  it('refuses group- and world-writable paths', () => {
    const groupWritable = plan(['uv-cache'], { '/home/u/.cache/uv': dir({ mode: 0o770 }) })
    expect(groupWritable.issues[0]?.reason).toBe('group-or-world-writable')
    const worldWritable = plan(['uv-cache'], { '/home/u/.cache/uv': dir({ mode: 0o777 }) })
    expect(worldWritable.issues[0]?.reason).toBe('group-or-world-writable')
  })

  it('refuses floor roots through symlink targets', () => {
    const result = plan(['uv-cache'], {
      '/home/u/.cache/uv': { target: '/etc/uv' },
      '/etc/uv': dir(),
    })
    expect(result.issues[0]?.reason).toBe('floor-path')
  })

  it('refuses the runtime-dir root itself (session sockets live there)', () => {
    const result = plan(
      ['pnpm-runtime-locks'],
      { '/run/user/1000': { dir: true, mode: 0o700 } },
      { overrides: { pnpmRuntimeLocks: '/run/user/1000' } },
    )
    expect(result.issues[0]?.reason).toBe('floor-path')
  })

  it('refuses the home directory itself, even explicitly configured', () => {
    const result = plan(['uv-cache'], { '/home/u': dir() }, { overrides: { uvCache: '/home/u' } })
    expect(result.issues[0]?.reason).toBe('floor-path')
  })

  it('refuses the WHOLE home through a symlinked HOME spelling (P1 regression)', () => {
    const table: Record<string, Entry> = {
      '/': { dir: true },
      '/home/link': { target: '/data/u' },
      '/data/u': { dir: true },
    }
    const result = resolveGrants({
      presets: ['uv-cache'],
      overrides: { uvCache: '/home/link' },
      env: { ...ENV, home: '/home/link' },
      workspaceRoots: [],
      fs: fakeFs(table),
    })
    expect(result.binds).toEqual([])
    expect(result.issues[0]?.reason).toBe('floor-path')
    expect(result.issues[0]?.message).toContain('home directory itself')
  })

  it('real filesystem: symlinked HOME cannot be granted whole (reviewer fixture)', async () => {
    const { mkdtempSync, mkdirSync, symlinkSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const path = await import('node:path')
    const join = path.join.bind(path)
    const { nodeGrantFs, resolveGrants: resolve } = await import('../src/index.js')
    const root = mkdtempSync(join(tmpdir(), 'tca-home-'))
    try {
      const actual = join(root, 'actual-home')
      mkdirSync(actual, { recursive: true })
      symlinkSync(actual, join(root, 'home-link'))
      const result = resolve({
        presets: ['uv-cache'],
        overrides: { uvCache: join(root, 'home-link') },
        env: { home: join(root, 'home-link'), uid: process.getuid?.() ?? -1 },
        workspaceRoots: [],
        fs: nodeGrantFs(),
      })
      expect(result.binds).toEqual([])
      expect(result.issues[0]?.reason).toBe('floor-path')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses credential and token trees, including via symlinks and runtime-dir spellings', () => {
    const direct = plan(
      ['uv-cache'],
      { '/home/u/.netrc': { file: true, mode: 0o600 } },
      { overrides: { uvCache: '/home/u/.netrc' } },
    )
    expect(direct.issues[0]?.reason).toBe('credential-segment')

    const linked = plan(['uv-cache'], {
      '/home/u/.cache/uv': { target: '/home/u/.ssh/uv' },
      '/home/u/.ssh/uv': { dir: true },
    })
    expect(linked.issues[0]?.reason).toBe('credential-segment')

    for (const path of ['/home/u/.git-credentials', '/home/u/.npmrc', '/run/user/1000/gnupg']) {
      const table: Record<string, Entry> = {
        '/home/u/.git-credentials': { file: true, mode: 0o600 },
        '/home/u/.npmrc': { file: true, mode: 0o600 },
        '/run/user/1000/gnupg': { dir: true, mode: 0o700 },
      }
      const result = resolveGrants({
        presets: ['uv-cache'],
        overrides: { uvCache: path },
        env: ENV,
        workspaceRoots: [],
        fs: fakeFs(table),
      })
      expect(result.issues[0]?.reason, path).toBe('credential-segment')
    }
  })

  it('binds the canonical target, not the spelling, for symlinked grants', () => {
    const result = plan(
      ['uv-cache'],
      {
        '/data/uv-real': dir(),
        '/home/u/.cache/uv': { target: '/data/uv-real' },
      },
      { overrides: { uvCache: '/home/u/.cache/uv' } },
    )
    expect(result.issues).toEqual([])
    expect(result.binds).toEqual([
      { source: '/data/uv-real', destination: '/data/uv-real', preset: 'uv-cache' },
    ])
  })

  it('rejects paths the owner cannot write (a grant must keep the tool working)', () => {
    const dirResult = plan(['uv-cache'], { '/home/u/.cache/uv': dir({ mode: 0o555 }) })
    expect(dirResult.issues[0]?.reason).toBe('not-owner-writable')
    const fileResult = plan(['cargo-cache'], {
      '/home/u/.cargo/registry': dir(),
      '/home/u/.cargo/git': dir(),
      '/home/u/.cargo/.package-cache': { file: true, mode: 0o444 },
      '/home/u/.cargo/.package-cache-mutate': { file: true, mode: 0o644 },
      '/home/u/.cargo/.global-cache': { file: true, mode: 0o644 },
    })
    expect(fileResult.issues[0]?.reason).toBe('not-owner-writable')
  })

  it("refuses pnpm-runtime-locks when the runtime dir fails pnpm's own conditions", () => {
    const groupWritable = plan(['pnpm-runtime-locks'], {
      '/run/user/1000': { dir: true, mode: 0o775 },
      '/run/user/1000/pnpm-store-operation-locks-1000': { dir: true, mode: 0o700 },
    })
    expect(groupWritable.binds).toEqual([])
    expect(groupWritable.issues[0]?.reason).toBe('runtime-dir-unwritable')

    const notSearchable = plan(['pnpm-runtime-locks'], {
      '/run/user/1000': { dir: true, mode: 0o600 },
    })
    expect(notSearchable.issues[0]?.reason).toBe('runtime-dir-unwritable')

    const foreign = plan(['pnpm-runtime-locks'], {
      '/run/user/1000': { dir: true, mode: 0o700, uid: 0 },
    })
    expect(foreign.issues[0]?.reason).toBe('runtime-dir-unwritable')

    const standard = plan(['pnpm-runtime-locks'], {
      '/run/user/1000': { dir: true, mode: 0o700 },
      '/run/user/1000/pnpm-store-operation-locks-1000': { dir: true, mode: 0o700 },
    })
    expect(standard.issues).toEqual([])
    expect(standard.binds.map((bind) => bind.source)).toEqual([
      '/run/user/1000/pnpm-store-operation-locks-1000',
    ])
  })

  it('a HOME with a trailing slash or a symlinked HOME still derives defaults', () => {
    const trailing = plan(
      ['uv-cache'],
      { '/home/u/.cache/uv': dir() },
      { env: { home: '/home/u/' } },
    )
    expect(trailing.issues).toEqual([])
    expect(trailing.binds.map((bind) => bind.source)).toEqual(['/home/u/.cache/uv'])

    const symlinked = resolveGrants({
      presets: ['uv-cache'],
      overrides: {},
      env: { ...ENV, home: '/home/link' },
      workspaceRoots: [],
      fs: fakeFs({
        '/': { dir: true },
        '/home/link': { target: '/data/u' },
        '/home/link/.cache': { target: '/data/u/.cache' },
        '/home/link/.cache/uv': { target: '/data/u/.cache/uv' },
        '/data/u/.cache': { dir: true },
        '/data/u/.cache/uv': { dir: true },
      }),
    })
    expect(symlinked.issues).toEqual([])
    expect(symlinked.binds.map((bind) => bind.source)).toEqual(['/data/u/.cache/uv'])
  })

  it('one bad preset poisons the whole plan (no partial grants)', () => {
    const result = plan(['uv-cache', 'cargo-cache'], {
      '/home/u/.cache/uv': dir(),
      '/home/u/.cargo/registry': dir(),
      '/home/u/.cargo/git': dir(),
    })
    expect(result.binds).toEqual([])
    expect(result.issues.length).toBeGreaterThanOrEqual(3)
    expect(result.issues.every((issue) => issue.reason === 'missing')).toBe(true)
  })

  it('refuses non-absolute paths', () => {
    const result = plan(['uv-cache'], {}, { overrides: { uvCache: 'relative/uv' } })
    expect(result.issues[0]?.reason).toBe('outside-default-bases')
    expect(result.issues[0]?.message).toContain('absolute')
  })

  it('refuses sockets and other non-file non-dir nodes', () => {
    const result = plan(['uv-cache'], { '/home/u/.cache/uv': { uid: 1000, mode: 0o644 } })
    expect(result.issues[0]?.reason).toBe('not-dir-or-file')
  })

  it('an explicit ~/.cache override is honored (operator statement, not a default)', () => {
    const result = plan(
      ['uv-cache'],
      { '/home/u/.cache': dir() },
      { overrides: { uvCache: '/home/u/.cache' } },
    )
    expect(result.issues).toEqual([])
    expect(result.binds.map((bind) => bind.source)).toEqual(['/home/u/.cache'])
  })
})

describe('explicit overrides', () => {
  it('an explicit override may sit outside the default base trees', () => {
    const result = plan(
      ['uv-cache'],
      { '/data/uv-cache': dir() },
      { overrides: { uvCache: '/data/uv-cache' } },
    )
    expect(result.issues).toEqual([])
    expect(result.binds.map((bind) => bind.source)).toEqual(['/data/uv-cache'])
  })

  it('cargoHome override anchors all five cargo grants', () => {
    const result = plan(
      ['cargo-cache'],
      {
        '/data/cargo/registry': dir(),
        '/data/cargo/git': dir(),
        '/data/cargo/.package-cache': { file: true, mode: 0o644 },
        '/data/cargo/.package-cache-mutate': { file: true, mode: 0o644 },
        '/data/cargo/.global-cache': { file: true, mode: 0o644 },
      },
      { overrides: { cargoHome: '/data/cargo' } },
    )
    expect(result.issues).toEqual([])
    expect(result.binds).toHaveLength(5)
  })
})

describe('dedupe and workspace subtraction', () => {
  it('keeps the outermost path and notes the covered one, regardless of preset order', () => {
    const engineFirst = plan(['pnpm-engine', 'pnpm-store'], {
      '/home/u/.local/share/pnpm': dir(),
      '/home/u/.local/share/pnpm/store': dir(),
    })
    const storeFirst = plan(['pnpm-store', 'pnpm-engine'], {
      '/home/u/.local/share/pnpm': dir(),
      '/home/u/.local/share/pnpm/store': dir(),
    })
    for (const result of [engineFirst, storeFirst]) {
      expect(result.binds.map((bind) => bind.source)).toEqual(['/home/u/.local/share/pnpm'])
      expect(result.notes).toEqual([
        { preset: 'pnpm-store', path: '/home/u/.local/share/pnpm/store', covered: 'another-grant' },
      ])
    }
  })

  it('drops grants already inside the workspace root', () => {
    const result = plan(
      ['uv-cache'],
      { '/ws/proj/.uv-cache': dir() },
      {
        overrides: { uvCache: '/ws/proj/.uv-cache' },
        workspaceRoots: ['/ws/proj'],
      },
    )
    expect(result.binds).toEqual([])
    expect(result.notes[0]?.covered).toBe('workspace')
  })
})

describe('java toolchain presets', () => {
  const GRADLE_DIRS = [
    '/home/u/.gradle/caches',
    '/home/u/.gradle/wrapper',
    '/home/u/.gradle/daemon',
    '/home/u/.gradle/native',
    '/home/u/.gradle/workers',
    '/home/u/.gradle/notifications',
    '/home/u/.gradle/kotlin-dsl',
    '/home/u/.gradle/.tmp',
  ]
  const gradleTree = (): Record<string, Entry> => ({
    '/home/u/.gradle': dir(),
    ...Object.fromEntries(GRADLE_DIRS.map((path) => [path, dir()])),
  })

  it('gradle-cache grants the cache/lock subdirectories, never the root', () => {
    const entries: Record<string, Entry> = {
      ...gradleTree(),
      '/home/u/.gradle/gradle.properties': { file: true, mode: 0o600 },
    }
    const result = plan(['gradle-cache'], entries)
    expect(result.issues).toEqual([])
    expect(result.binds.map((bind) => bind.source)).toEqual(GRADLE_DIRS)
    expect(result.binds.some((bind) => bind.source.includes('gradle.properties'))).toBe(false)
  })

  it('gradle-jdks is separate executable-content trust, not part of gradle-cache', () => {
    const withBoth = plan(['gradle-cache', 'gradle-jdks'], {
      ...gradleTree(),
      '/home/u/.gradle/jdks': dir(),
    })
    expect(withBoth.issues).toEqual([])
    expect(withBoth.binds.map((bind) => bind.source)).toContain('/home/u/.gradle/jdks')

    const cacheOnly = plan(['gradle-cache'], { ...gradleTree(), '/home/u/.gradle/jdks': dir() })
    expect(cacheOnly.binds.map((bind) => bind.source)).not.toContain('/home/u/.gradle/jdks')
  })

  it('GRADLE_USER_HOME exported counts as explicit: outside HOME ok, never prepared', () => {
    const entries: Record<string, Entry> = {
      '/data/gradle': dir(),
      ...Object.fromEntries(
        GRADLE_DIRS.map((path) => [path.replace('/home/u/.gradle/', '/data/gradle/'), dir()]),
      ),
    }
    const viaEnv = plan(['gradle-cache'], entries, { env: { gradleUserHome: '/data/gradle' } })
    expect(viaEnv.issues).toEqual([])
    expect(viaEnv.binds).toHaveLength(GRADLE_DIRS.length)

    const missingSub = plan(
      ['gradle-cache'],
      { ...entries, '/data/gradle/caches': undefined as unknown as Entry },
      { env: { gradleUserHome: '/data/gradle' }, prepare: true },
    )
    expect(missingSub.binds).toEqual([])
    expect(missingSub.issues[0]?.reason).toBe('missing')
    expect(missingSub.ensured).toEqual([])
  })

  it('maven-cache grants repository/ and wrapper/, never settings.xml at the root', () => {
    const result = plan(['maven-cache'], {
      '/home/u/.m2': dir(),
      '/home/u/.m2/repository': dir(),
      '/home/u/.m2/wrapper': dir(),
      '/home/u/.m2/settings.xml': { file: true, mode: 0o600 },
    })
    expect(result.issues).toEqual([])
    expect(result.binds.map((bind) => bind.source)).toEqual([
      '/home/u/.m2/repository',
      '/home/u/.m2/wrapper',
    ])
    expect(result.binds.some((bind) => bind.source.includes('settings.xml'))).toBe(false)
  })

  it('mavenHome override anchors both maven grants and skips preparation', () => {
    const result = plan(
      ['maven-cache'],
      { '/data/m2/repository': dir(), '/data/m2/wrapper': dir() },
      { overrides: { mavenHome: '/data/m2' }, prepare: true },
    )
    expect(result.issues).toEqual([])
    expect(result.binds.map((bind) => bind.source)).toEqual([
      '/data/m2/repository',
      '/data/m2/wrapper',
    ])
    expect(result.ensured).toEqual([])
  })
})

describe('semgrep state preset', () => {
  const SEMGREP_ENTRIES: Record<string, Entry> = {
    '/home/u/.cache/semgrep-state': dir(),
    '/home/u/.cache/semgrep_version': { file: true, mode: 0o644 },
    '/home/u/.semgrep': dir(),
  }

  it('mounts a private state dir over ~/.semgrep and grants the version cache file', () => {
    const result = plan(['semgrep-state'], SEMGREP_ENTRIES)
    expect(result.issues).toEqual([])
    expect(result.binds).toEqual([
      {
        source: '/home/u/.cache/semgrep_version',
        destination: '/home/u/.cache/semgrep_version',
        preset: 'semgrep-state',
      },
      {
        source: '/home/u/.cache/semgrep-state',
        destination: '/home/u/.semgrep',
        preset: 'semgrep-state',
      },
    ])
    expect(result.binds.some((bind) => bind.source === '/home/u/.semgrep')).toBe(false)
  })

  it('controlled preparation creates the state dir, the mount point and the cache file', () => {
    const result = plan(['semgrep-state'], {}, { prepare: true })
    expect(result.issues).toEqual([])
    expect(result.ensured).toEqual([
      { path: '/home/u/.cache/semgrep-state', kind: 'cache-dir' },
      { path: '/home/u/.semgrep', kind: 'mount-dir' },
      { path: '/home/u/.cache/semgrep_version', kind: 'state-file' },
    ])
    expect(result.binds.map((bind) => bind.destination)).toEqual([
      '/home/u/.cache/semgrep_version',
      '/home/u/.semgrep',
    ])
  })

  it('reports the errno when a grant cannot be prepared', () => {
    const result = plan(
      ['uv-cache'],
      {},
      {
        prepare: true,
        ensureError: { path: '/home/u/.cache/uv', code: 'EACCES' },
      },
    )
    expect(result.binds).toEqual([])
    expect(result.issues[0]?.reason).toBe('missing')
    expect(result.issues[0]?.message).toContain('EACCES')
    expect(result.issues[0]?.message).not.toContain('sensitive detail')
  })

  it('reports the errno when a private-state mount point cannot be prepared', () => {
    const result = plan(
      ['semgrep-state'],
      {},
      {
        prepare: true,
        ensureError: { path: '/home/u/.semgrep', code: 'ENOTDIR' },
      },
    )
    expect(result.binds).toEqual([])
    expect(result.issues[0]?.reason).toBe('missing')
    expect(result.issues[0]?.message).toContain('ENOTDIR')
  })

  it('a missing mount point without prepare fails closed', () => {
    const result = plan(['semgrep-state'], {
      '/home/u/.cache/semgrep-state': dir(),
      '/home/u/.cache/semgrep_version': { file: true, mode: 0o644 },
    })
    expect(result.binds).toEqual([])
    expect(result.issues[0]?.reason).toBe('missing')
    expect(result.issues[0]?.message).toContain('/home/u/.semgrep')
  })

  it('a mount point that is not a directory is refused', () => {
    const result = plan(['semgrep-state'], {
      ...SEMGREP_ENTRIES,
      '/home/u/.semgrep': { file: true, mode: 0o600 },
    })
    expect(result.binds).toEqual([])
    expect(result.issues[0]?.reason).toBe('not-a-directory')
  })

  it('a shadow source that is not a directory is refused', () => {
    const result = plan(['semgrep-state'], {
      ...SEMGREP_ENTRIES,
      '/home/u/.cache/semgrep-state': { file: true, mode: 0o644 },
    })
    expect(result.binds).toEqual([])
    expect(result.issues[0]?.reason).toBe('not-a-directory')
    expect(result.issues[0]?.message).toContain('private-state source')
  })

  it('follows XDG_CONFIG_HOME only when it is an existing directory (semgrep rule)', () => {
    const withXdg = plan(
      ['semgrep-state'],
      {
        '/home/u/.config': dir(),
        '/home/u/.config/.semgrep': dir(),
        '/home/u/.cache/semgrep-state': dir(),
        '/home/u/.cache/semgrep_version': { file: true, mode: 0o644 },
      },
      { env: { xdgConfigHome: '/home/u/.config' } },
    )
    expect(withXdg.issues).toEqual([])
    expect(withXdg.binds.at(-1)?.destination).toBe('/home/u/.config/.semgrep')

    const missingXdg = plan(['semgrep-state'], SEMGREP_ENTRIES, {
      env: { xdgConfigHome: '/home/u/.config' },
    })
    expect(missingXdg.issues).toEqual([])
    expect(missingXdg.binds.at(-1)?.destination).toBe('/home/u/.semgrep')
  })

  it('the mount point may cross a credential tree, a grant source may not', () => {
    const shadow = plan(
      ['semgrep-state'],
      {
        '/home/u/.config': dir(),
        '/home/u/.config/.semgrep': dir(),
        '/home/u/.cache/semgrep-state': dir(),
        '/home/u/.cache/semgrep_version': { file: true, mode: 0o644 },
      },
      { env: { xdgConfigHome: '/home/u/.config' } },
    )
    expect(shadow.issues).toEqual([])
    expect(shadow.binds.at(-1)?.source).toBe('/home/u/.cache/semgrep-state')

    const source = plan(
      ['semgrep-state'],
      {
        ...SEMGREP_ENTRIES,
        '/home/u/.config/semgrep-state': dir(),
      },
      { overrides: { semgrepState: '/home/u/.config/semgrep-state' } },
    )
    expect(source.binds).toEqual([])
    expect(source.issues[0]?.reason).toBe('credential-segment')
  })

  it('the mount point is refused inside a system floor (XDG_CONFIG_HOME=/etc)', () => {
    const result = plan(
      ['semgrep-state'],
      {
        '/etc': dir(),
        '/home/u/.cache/semgrep-state': dir(),
        '/home/u/.cache/semgrep_version': { file: true, mode: 0o644 },
      },
      { env: { xdgConfigHome: '/etc' }, prepare: true },
    )
    expect(result.binds).toEqual([])
    expect(result.issues[0]?.reason).toBe('floor-path')
    expect(result.ensured).toEqual([])
  })

  it('a workspace root covering the mount point drops the shadow (already writable)', () => {
    const result = plan(['semgrep-state'], SEMGREP_ENTRIES, { workspaceRoots: ['/home/u'] })
    expect(result.binds).toEqual([])
    expect(result.notes.every((note) => note.covered === 'workspace')).toBe(true)
  })

  it('keeps the shadow even when another grant already covers its source', () => {
    const result = plan(
      ['uv-cache', 'semgrep-state'],
      {
        '/data/cache': dir(),
        '/data/cache/semgrep-state': dir(),
        '/home/u/.cache/semgrep_version': { file: true, mode: 0o644 },
        '/home/u/.semgrep': dir(),
      },
      {
        overrides: { uvCache: '/data/cache', semgrepState: '/data/cache/semgrep-state' },
      },
    )
    expect(result.issues).toEqual([])
    expect(result.binds.find((bind) => bind.destination === '/home/u/.semgrep')).toMatchObject({
      source: '/data/cache/semgrep-state',
      preset: 'semgrep-state',
    })
    expect(result.binds.filter((bind) => bind.source === '/data/cache/semgrep-state')).toHaveLength(
      1,
    )
  })

  it('honors SEMGREP_LOG_FILE / SEMGREP_VERSION_CACHE_PATH as explicit files', () => {
    const result = plan(
      ['semgrep-state'],
      {
        '/home/u/.cache/semgrep-state': dir(),
        '/data/state/semgrep.log': { file: true, mode: 0o644 },
        '/data/cache/semgrep_version': { file: true, mode: 0o644 },
        '/home/u/.semgrep': dir(),
      },
      {
        env: {
          semgrepLogFile: '/data/state/semgrep.log',
          semgrepVersionCache: '/data/cache/semgrep_version',
        },
      },
    )
    expect(result.issues).toEqual([])
    expect(result.binds.map((bind) => bind.source)).toEqual([
      '/data/state/semgrep.log',
      '/data/cache/semgrep_version',
      '/home/u/.cache/semgrep-state',
    ])
  })

  it('a log inside the shadowed folder needs no extra bind', () => {
    const result = plan(['semgrep-state'], SEMGREP_ENTRIES, {
      env: { semgrepLogFile: '/home/u/.semgrep/semgrep.log' },
    })
    expect(result.issues).toEqual([])
    expect(result.binds.map((bind) => bind.source)).toEqual([
      '/home/u/.cache/semgrep_version',
      '/home/u/.cache/semgrep-state',
    ])
  })

  it("the version-cache default follows semgrep's XDG_CACHE_HOME is-a-directory test", () => {
    const result = plan(
      ['semgrep-state'],
      {
        '/data/xdg-cache': dir(),
        '/data/xdg-cache/semgrep-state': dir(),
        '/data/xdg-cache/semgrep_version': { file: true, mode: 0o644 },
        '/home/u/.semgrep': dir(),
      },
      { env: { xdgCacheHome: '/data/xdg-cache' } },
    )
    expect(result.issues).toEqual([])
    expect(result.binds.map((bind) => bind.source)).toEqual([
      '/data/xdg-cache/semgrep_version',
      '/data/xdg-cache/semgrep-state',
    ])
  })
})

describe('controlled preparation (confine time only)', () => {
  it('creates a missing default lock dir as 0700 (reboot-wiped /run/user)', () => {
    const result = plan(
      ['pnpm-runtime-locks'],
      { '/run/user/1000': { dir: true, mode: 0o700 } },
      { prepare: true },
    )
    expect(result.issues).toEqual([])
    expect(result.binds.map((bind) => bind.source)).toEqual([
      '/run/user/1000/pnpm-store-operation-locks-1000',
    ])
    expect(result.ensured).toEqual([
      { path: '/run/user/1000/pnpm-store-operation-locks-1000', kind: 'lock-dir' },
    ])
  })

  it('creates missing default cache dirs and the cargo lock files with the right kinds', () => {
    const result = plan(['uv-cache', 'cargo-cache'], {}, { prepare: true })
    expect(result.issues).toEqual([])
    expect(result.ensured).toEqual([
      { path: '/home/u/.cache/uv', kind: 'cache-dir' },
      { path: '/home/u/.cargo/registry', kind: 'cache-dir' },
      { path: '/home/u/.cargo/git', kind: 'cache-dir' },
      { path: '/home/u/.cargo/.package-cache', kind: 'lock-file' },
      { path: '/home/u/.cargo/.package-cache-mutate', kind: 'lock-file' },
      { path: '/home/u/.cargo/.global-cache', kind: 'lock-file' },
    ])
  })

  it('never prepares explicitly configured paths', () => {
    const result = plan(
      ['uv-cache'],
      {},
      { overrides: { uvCache: '/data/uv-cache' }, prepare: true },
    )
    expect(result.binds).toEqual([])
    expect(result.ensured).toEqual([])
    expect(result.issues[0]?.reason).toBe('missing')
  })

  it('never prepares without the prepare flag (plugin load stays side-effect-free)', () => {
    const result = plan(['uv-cache'], {})
    expect(result.ensured).toEqual([])
    expect(result.issues[0]?.reason).toBe('missing')
  })

  it('a concurrent creator racing the ensure still resolves (EEXIST is success)', () => {
    const table: Record<string, Entry> = {
      '/': { dir: true },
      '/home/u/.cargo': { dir: true },
      '/home/u/.cargo/registry': { dir: true },
      '/home/u/.cargo/git': { dir: true },
      '/home/u/.cargo/.package-cache': { file: true, mode: 0o644 },
      '/home/u/.cargo/.package-cache-mutate': { file: true, mode: 0o644 },
      '/home/u/.cargo/.global-cache': { file: true, mode: 0o644 },
    }
    const fs = fakeFs(table)
    fs.ensure = () => {
      throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' })
    }
    const result = resolveGrants({
      presets: ['cargo-cache'],
      overrides: {},
      env: ENV,
      workspaceRoots: [],
      fs,
      prepare: true,
    })
    expect(result.issues).toEqual([])
    expect(result.binds.map((bind) => bind.source)).toContain('/home/u/.cargo/.package-cache')
  })

  it('refuses to create a default under a symlinked base pointing at a system tree', () => {
    const table: Record<string, Entry> = {
      '/': { dir: true },
      '/home/u': { dir: true },
      '/home/u/.cache': { target: '/var/cache' },
      '/var/cache': { dir: true },
    }
    const ensured: string[] = []
    const fs = fakeFs(table)
    fs.ensure = (path) => {
      ensured.push(path)
      table[path] = { dir: true }
    }
    const result = resolveGrants({
      presets: ['uv-cache'],
      overrides: {},
      env: ENV,
      workspaceRoots: [],
      fs,
      prepare: true,
    })
    expect(ensured).toEqual([])
    expect(result.binds).toEqual([])
    expect(result.issues[0]?.reason).toBe('floor-path')
  })
})

describe('helpers', () => {
  it('pathCovers matches exact and descendant only (inputs are canonical by contract)', () => {
    expect(pathCovers('/a', '/a')).toBe(true)
    expect(pathCovers('/a', '/a/b')).toBe(true)
    expect(pathCovers('/a', '/ab')).toBe(false)
  })

  it('defaultBaseTrees contains the HOME-derived and exported bases', () => {
    expect(defaultBaseTrees(ENV)).toContain('/home/u/.cache')
    expect(defaultBaseTrees(ENV)).toContain('/home/u/.local/share')
    expect(defaultBaseTrees(ENV)).toContain('/run/user/1000')
  })
})
