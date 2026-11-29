import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  access,
  chmod,
  lstat,
  mkdtemp,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { INSPECT_LIMITS, createInspector } from '../src/inspect.js'
import type { Inspector } from '../src/inspect.js'

let root: string
let outside: string
let dshHome: string
let inspector: Inspector
let priorDshHome: string | undefined

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-inspect-'))
  outside = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-outside-'))
  dshHome = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-home-'))
  priorDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome

  await mkdir(join(root, 'scripts'))
  await mkdir(join(root, 'src'))
  await mkdir(join(root, '.git'))
  await writeFile(
    join(root, 'scripts', 'build.sh'),
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'podman build -t local/app:test .',
      'podman run --rm -v "$PWD:/src:ro" local/app:test check',
    ].join('\n'),
  )
  await writeFile(join(root, 'src', 'app.py'), 'def main():\n    print("hello")\n')
  await writeFile(join(root, '.env'), 'SECRET=do-not-read\n')
  await writeFile(join(root, '.env.example'), 'EXAMPLE=public\n')
  await writeFile(join(root, '.git', 'config'), '[remote "origin"]\n')

  await writeFile(join(outside, 'secret.txt'), 'outside-token-xyz\n')
  await writeFile(join(outside, 'readonly-lib.tcl'), 'read_verilog rtl/common.v\n')
  await writeFile(join(outside, '.env'), 'OUTSIDE_SECRET=do-not-read\n')
  await mkdir(join(outside, '.ssh'))
  await writeFile(join(outside, '.ssh', 'id_rsa'), 'PRIVATE-KEY\n')

  await mkdir(join(dshHome, 'profiles'))
  await writeFile(join(dshHome, 'config.yaml'), 'home: do-not-read\n')

  await symlink(join(outside, 'secret.txt'), join(root, 'escape.txt'))
  await symlink(join(outside, '.env'), join(root, 'leak-env.txt'))
  await symlink(join(dshHome, 'config.yaml'), join(root, 'dsh-link.yaml'))
})

beforeEach(async () => {
  inspector = (await createInspector(root, root)) as Inspector
})

afterAll(async () => {
  if (priorDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = priorDshHome
  await rm(root, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
  await rm(dshHome, { recursive: true, force: true })
})

describe('read_file', () => {
  it('returns bounded line-numbered text', async () => {
    const result = await inspector.execute(
      'read_file',
      JSON.stringify({ path: 'scripts/build.sh' }),
    )
    expect(result.isError).toBe(false)
    expect(result.text).toContain('1: #!/usr/bin/env bash')
    expect(result.text).toContain('3: podman build -t local/app:test .')
    expect(inspector.references()).toContain('scripts/build.sh:1-4')
  })

  it('honours offset and limit', async () => {
    const result = await inspector.execute(
      'read_file',
      JSON.stringify({ path: 'scripts/build.sh', offset: 3, limit: 1 }),
    )
    expect(result.text).toBe('3: podman build -t local/app:test .')
  })

  it('reads an ordinary text file outside the workspace under its real path', async () => {
    const result = await inspector.execute(
      'read_file',
      JSON.stringify({ path: join(outside, 'readonly-lib.tcl') }),
    )
    expect(result.isError).toBe(false)
    expect(result.text).toContain('1: read_verilog rtl/common.v')
    expect(inspector.references()).toContain(`${await realpath(outside)}/readonly-lib.tcl:1-2`)
  })

  it('follows a workspace symlink to the outside file it really names', async () => {
    const result = await inspector.execute('read_file', JSON.stringify({ path: 'escape.txt' }))
    expect(result.isError).toBe(false)
    expect(result.text).toContain('outside-token-xyz')
    const target = await realpath(join(outside, 'secret.txt'))
    expect(inspector.references()).toContain(`${target}:1-2`)
    expect(inspector.references().some((ref) => ref.startsWith('escape.txt:'))).toBe(false)
  })

  it('never returns secret-looking files or VCS internals', async () => {
    const env = await inspector.execute('read_file', JSON.stringify({ path: '.env' }))
    expect(env.isError).toBe(true)
    expect(env.text).toContain('not readable')
    const git = await inspector.execute('read_file', JSON.stringify({ path: '.git/config' }))
    expect(git.isError).toBe(true)
    const example = await inspector.execute('read_file', JSON.stringify({ path: '.env.example' }))
    expect(example.isError).toBe(false)
    expect(example.text).toContain('EXAMPLE=public')
  })

  it('never returns sensitive files reached outside the workspace', async () => {
    for (const path of [join(outside, '.env'), join(outside, '.ssh', 'id_rsa')]) {
      const result = await inspector.execute('read_file', JSON.stringify({ path }))
      expect(result.isError).toBe(true)
      expect(result.text).toContain('not readable')
    }
  })

  it('rejects a workspace symlink that resolves to a sensitive target', async () => {
    const result = await inspector.execute('read_file', JSON.stringify({ path: 'leak-env.txt' }))
    expect(result.isError).toBe(true)
    expect(result.text).toContain('not readable')
    expect(result.text).not.toContain('OUTSIDE_SECRET')
  })

  it('rejects a sensitive name even when it points at an ordinary file', async () => {
    const plain = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-plain-'))
    try {
      await writeFile(join(plain, 'notes.txt'), 'ordinary text\n')
      await symlink(join(plain, 'notes.txt'), join(plain, '.env'))
      await symlink(join(plain, 'notes.txt'), join(plain, 'credentials.pem'))
      const scoped = (await createInspector(plain, plain)) as Inspector
      for (const path of ['.env', 'credentials.pem']) {
        const result = await scoped.execute('read_file', JSON.stringify({ path }))
        expect(result.isError).toBe(true)
        expect(result.text).toContain('not readable')
      }
      const direct = await scoped.execute('read_file', JSON.stringify({ path: 'notes.txt' }))
      expect(direct.isError).toBe(false)
      expect(direct.text).toContain('ordinary text')
    } finally {
      await rm(plain, { recursive: true, force: true })
    }
  })

  it('rejects a denied directory reached through a symlink alias', async () => {
    const aliased = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-alias-'))
    try {
      await mkdir(join(aliased, 'keys'))
      await writeFile(join(aliased, 'keys', 'note.txt'), 'private note\n')
      await symlink(join(aliased, 'keys'), join(aliased, '.ssh'))
      const scoped = (await createInspector(aliased, aliased)) as Inspector
      const viaLink = await scoped.execute('read_file', JSON.stringify({ path: '.ssh/note.txt' }))
      expect(viaLink.isError).toBe(true)
      expect(viaLink.text).toContain('not readable')
      const listed = await scoped.execute('list_dir', JSON.stringify({ path: 'keys' }))
      expect(listed.isError).toBe(false)
    } finally {
      await rm(aliased, { recursive: true, force: true })
    }
  })

  it('rejects the DSH home and symlinks into it', async () => {
    const direct = await inspector.execute(
      'read_file',
      JSON.stringify({ path: join(dshHome, 'config.yaml') }),
    )
    expect(direct.isError).toBe(true)
    expect(direct.text).toContain('not readable')
    const listed = await inspector.execute(
      'list_dir',
      JSON.stringify({ path: join(dshHome, 'profiles') }),
    )
    expect(listed.isError).toBe(true)
    expect(listed.text).toContain('not readable')
    const linked = await inspector.execute('read_file', JSON.stringify({ path: 'dsh-link.yaml' }))
    expect(linked.isError).toBe(true)
    expect(linked.text).toContain('not readable')
  })

  it('rejects both spellings of a symlinked DSH home', async () => {
    const realHome = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-realhome-'))
    const linkHome = `${realHome}-link`
    const prior = process.env.DSH_HOME
    try {
      await writeFile(join(realHome, 'state.yaml'), 'secret-state\n')
      await symlink(realHome, linkHome)
      process.env.DSH_HOME = linkHome
      const scoped = (await createInspector(root, root)) as Inspector
      for (const path of [join(linkHome, 'state.yaml'), join(realHome, 'state.yaml')]) {
        const result = await scoped.execute('read_file', JSON.stringify({ path }))
        expect(result.isError).toBe(true)
        expect(result.text).toContain('not readable')
      }
    } finally {
      if (prior === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prior
      await rm(linkHome, { force: true })
      await rm(realHome, { recursive: true, force: true })
    }
  })

  it('rejects host pseudo filesystems and shadow databases', async () => {
    for (const path of ['/proc/self/status', '/etc/shadow', '/etc/sudoers']) {
      const result = await inspector.execute('read_file', JSON.stringify({ path }))
      expect(result.isError).toBe(true)
      expect(result.text).toContain('not readable')
    }
    const devices = await inspector.execute('list_dir', JSON.stringify({ path: '/dev' }))
    expect(devices.isError).toBe(true)
    expect(devices.text).toContain('not readable')
  })

  it('rejects the real target of a denied host database', async () => {
    for (const spelled of ['/etc/shadow', '/etc/gshadow', '/etc/sudoers']) {
      let real: string
      try {
        real = await realpath(spelled)
      } catch {
        continue
      }
      const result = await inspector.execute('read_file', JSON.stringify({ path: real }))
      expect(result.isError).toBe(true)
      expect(result.text).toContain('not readable')
    }
  })

  it('treats the filesystem root as containing every absolute path', async () => {
    const wide = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-root-'))
    try {
      await writeFile(join(wide, 'topology.tcl'), 'link_design top\n')
      const scoped = (await createInspector('/', undefined)) as Inspector
      const read = await scoped.execute(
        'read_file',
        JSON.stringify({ path: join(wide, 'topology.tcl') }),
      )
      expect(read.isError).toBe(false)
      expect(read.text).toContain('1: link_design top')
      expect(scoped.references()).toContain(`${relative('/', join(wide, 'topology.tcl'))}:1-2`)
      const denied = await scoped.execute('read_file', JSON.stringify({ path: '/etc/shadow' }))
      expect(denied.isError).toBe(true)
      expect(denied.text).toContain('not readable')
    } finally {
      await rm(wide, { recursive: true, force: true })
    }
  })

  it('rejects every .env name except the three documented examples', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-envfamily-'))
    try {
      const denied = ['.env', '.envrc', '.env-local', '.env.local', '.environment']
      const allowed = ['.env.example', '.env.sample', '.env.template']
      for (const name of denied) await writeFile(join(dir, name), 'SECRET=do-not-read\n')
      for (const name of allowed) await writeFile(join(dir, name), 'PUBLIC=readable\n')
      const scoped = (await createInspector(dir, dir)) as Inspector
      for (const name of denied) {
        const result = await scoped.execute('read_file', JSON.stringify({ path: name }))
        expect(result.isError).toBe(true)
        expect(result.text).toContain('not readable')
      }
      for (const name of allowed) {
        const result = await scoped.execute('read_file', JSON.stringify({ path: name }))
        expect(result.isError).toBe(false)
        expect(result.text).toContain('PUBLIC=readable')
      }
      const listed = await scoped.execute('list_dir', JSON.stringify({ path: '.' }))
      expect(listed.isError).toBe(false)
      const entries = listed.text
        .split('\n')
        .map((line) => /^(?:file|dir|link)\s+(\S+)/u.exec(line)?.[1]?.replace(/\/$/u, ''))
        .filter((name) => name !== undefined)
      for (const name of denied) expect(entries).not.toContain(name)
      for (const name of allowed) expect(entries).toContain(name)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('does not invent a line range when one line exceeds the read budget', async () => {
    const longLine = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-longline-'))
    try {
      await writeFile(
        join(longLine, 'long.txt'),
        `${'x'.repeat(INSPECT_LIMITS.maxReadBytes + 100)}\n`,
      )
      const scoped = (await createInspector(longLine, longLine)) as Inspector
      const result = await scoped.execute('read_file', JSON.stringify({ path: 'long.txt' }))
      expect(result.isError).toBe(false)
      expect(result.incomplete).toBe(true)
      expect(result.text).toContain('truncated')
      expect(scoped.references().at(-1)).toBe('long.txt:1')
      expect(scoped.problem()?.category).toBe('budget')
    } finally {
      await rm(longLine, { recursive: true, force: true })
    }
  })

  it('reports a missing file instead of guessing', async () => {
    const result = await inspector.execute('read_file', JSON.stringify({ path: 'missing.sh' }))
    expect(result.isError).toBe(true)
    expect(result.text).toContain('unavailable')
  })
})

describe('list_dir', () => {
  it('lists entries with kinds and sizes', async () => {
    const result = await inspector.execute('list_dir', JSON.stringify({ path: '.' }))
    expect(result.isError).toBe(false)
    expect(result.text).toContain('dir  scripts/')
    expect(result.text).toContain('link escape.txt')
    expect(result.text).not.toContain('file .env ')
    expect(result.text).toContain('file .env.example')
    expect(result.text).not.toContain('.git')
  })

  it('does not list through a symlink', async () => {
    const result = await inspector.execute('list_dir', JSON.stringify({ path: 'escape.txt' }))
    expect(result.isError).toBe(true)
  })

  it('lists an outside directory read-only without exposing denied entries', async () => {
    const result = await inspector.execute('list_dir', JSON.stringify({ path: join(outside, '.') }))
    expect(result.isError).toBe(false)
    expect(result.text).toContain('file readonly-lib.tcl')
    expect(result.text).not.toContain('.env')
    expect(result.text).not.toContain('.ssh')
    expect(inspector.references()).toContain(`list:${await realpath(outside)}`)
  })
})

describe('search_files', () => {
  it('finds literal text with file and line references', async () => {
    const result = await inspector.execute(
      'search_files',
      JSON.stringify({ text: 'podman run --rm' }),
    )
    expect(result.isError).toBe(false)
    expect(result.text).toContain('scripts/build.sh:4:')
    expect(inspector.references()).toContain('scripts/build.sh:4')
  })

  it('never searches denied or escaping files', async () => {
    const env = await inspector.execute('search_files', JSON.stringify({ text: 'SECRET' }))
    expect(env.text).not.toContain('do-not-read')
    const escaped = await inspector.execute(
      'search_files',
      JSON.stringify({ text: 'outside-token-xyz' }),
    )
    expect(escaped.text).not.toContain('escape.txt')
  })

  it('searches an outside directory recursively with real-path references', async () => {
    const result = await inspector.execute(
      'search_files',
      JSON.stringify({ text: 'read_verilog', path: join(outside, '.') }),
    )
    expect(result.isError).toBe(false)
    expect(result.text).toContain(`${await realpath(outside)}/readonly-lib.tcl:1:`)
    expect(inspector.references()).toContain(`${await realpath(outside)}/readonly-lib.tcl:1`)
  })

  it('skips sensitive files reached by an outside recursive search', async () => {
    const result = await inspector.execute(
      'search_files',
      JSON.stringify({ text: 'OUTSIDE_SECRET', path: join(outside, '.') }),
    )
    expect(result.text).not.toContain('do-not-read')
    expect(result.text).not.toContain('.env')
  })

  it('rejects a sensitive search target instead of scanning it', async () => {
    const result = await inspector.execute(
      'search_files',
      JSON.stringify({ text: 'PRIVATE-KEY', path: join(outside, '.ssh') }),
    )
    expect(result.isError).toBe(true)
    expect(result.text).toContain('not readable')
  })

  it('reports no matches explicitly', async () => {
    const result = await inspector.execute(
      'search_files',
      JSON.stringify({ text: 'not-present-anywhere' }),
    )
    expect(result.text).toContain('no matches')
  })
})

describe('working directory resolution', () => {
  it('resolves relative evidence against a working directory outside the workspace', async () => {
    const scoped = (await createInspector(root, outside)) as Inspector
    const result = await scoped.execute('read_file', JSON.stringify({ path: 'readonly-lib.tcl' }))
    expect(result.isError).toBe(false)
    expect(result.text).toContain('read_verilog rtl/common.v')
    expect(scoped.references()).toContain(`${await realpath(outside)}/readonly-lib.tcl:1-2`)
  })

  it('refuses relative evidence when the working directory is unresolvable', async () => {
    const scoped = (await createInspector(root, join(root, 'gone'))) as Inspector
    const unresolved = await scoped.execute('read_file', JSON.stringify({ path: 'src/app.py' }))
    expect(unresolved.isError).toBe(true)
    expect(unresolved.text).toContain('unverifiable')
    const absolute = await scoped.execute(
      'read_file',
      JSON.stringify({ path: join(root, 'src', 'app.py') }),
    )
    expect(absolute.isError).toBe(false)
    expect(absolute.text).toContain('print("hello")')
  })

  it('resolves parent segments like the kernel instead of lexically', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-dotdot-'))
    try {
      const workspace = join(base, 'proj')
      const other = join(base, 'other')
      await mkdir(workspace)
      await mkdir(other)
      await writeFile(join(workspace, 'target.txt'), 'workspace-route\n')
      await writeFile(join(base, 'target.txt'), 'outside-route\n')
      await symlink(other, join(workspace, 'link'))
      const scoped = (await createInspector(workspace, workspace)) as Inspector
      const result = await scoped.execute(
        'read_file',
        JSON.stringify({ path: 'link/../target.txt' }),
      )
      expect(result.isError).toBe(false)
      expect(result.text).toContain('outside-route')
      expect(result.text).not.toContain('workspace-route')
      expect(scoped.references()).toContain(`${await realpath(base)}/target.txt:1-2`)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })
})

describe('bounds and versions', () => {
  it('stops after the tool-call budget', async () => {
    const budget = (await createInspector(root, root)) as Inspector
    let last
    for (let i = 0; i < INSPECT_LIMITS.maxToolCalls; i += 1) {
      last = await budget.execute('read_file', JSON.stringify({ path: 'src/app.py' }))
      expect(last.isError).toBe(false)
    }
    last = await budget.execute('read_file', JSON.stringify({ path: 'src/app.py' }))
    expect(last.isError).toBe(true)
    expect(last.incomplete).toBe(true)
    expect(last.text).toContain('tool budget exhausted')
    expect(budget.problem()?.category).toBe('budget')
  })

  it('refuses a result that would cross the total output budget', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-output-'))
    try {
      const body = `${'a'.repeat(180)}\n`.repeat(70)
      for (const name of ['a.txt', 'b.txt', 'c.txt']) await writeFile(join(dir, name), body)
      const scoped = (await createInspector(dir, dir)) as Inspector
      let returned = 0
      let lastError = false
      for (const name of ['a.txt', 'b.txt', 'c.txt']) {
        const result = await scoped.execute('read_file', JSON.stringify({ path: name }))
        if (result.isError) lastError = true
        else returned += Buffer.byteLength(result.text, 'utf8')
        if (result.incomplete) expect(scoped.problem()?.category).toBe('budget')
      }
      expect(lastError).toBe(true)
      expect(returned).toBeLessThanOrEqual(INSPECT_LIMITS.maxOutputBytes)
      expect(scoped.problem()?.category).toBe('budget')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects a too-large explicit search file instead of clipping matches', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-big-'))
    try {
      await writeFile(join(dir, 'big.txt'), `needle\n${'x'.repeat(300 * 1024)}`)
      const scoped = (await createInspector(dir, dir)) as Inspector
      const result = await scoped.execute(
        'search_files',
        JSON.stringify({ text: 'needle', path: 'big.txt' }),
      )
      expect(result.isError).toBe(true)
      expect(result.text).toContain('too large')
      expect(scoped.problem()?.category).toBe('budget')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects a binary explicit search file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-bin-'))
    try {
      await writeFile(join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0, 4]))
      const scoped = (await createInspector(dir, dir)) as Inspector
      const result = await scoped.execute(
        'search_files',
        JSON.stringify({ text: 'x', path: 'bin.dat' }),
      )
      expect(result.isError).toBe(true)
      expect(result.text).toContain('not a UTF-8')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects a FIFO instead of opening it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-fifo-'))
    try {
      execFileSync('mkfifo', [join(dir, 'pipe')])
      const scoped = (await createInspector(dir, dir)) as Inspector
      const read = await scoped.execute('read_file', JSON.stringify({ path: 'pipe' }))
      expect(read.isError).toBe(true)
      expect(read.text).toContain('not a regular file')
      const search = await scoped.execute(
        'search_files',
        JSON.stringify({ text: 'x', path: 'pipe' }),
      )
      expect(search.isError).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('invalidates the turn when a file changes between two reads', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-version-'))
    try {
      const file = join(dir, 'build.sh')
      await writeFile(file, 'echo safe\necho second\n')
      const scoped = (await createInspector(dir, dir)) as Inspector
      expect(
        (await scoped.execute('read_file', JSON.stringify({ path: 'build.sh', limit: 1 }))).isError,
      ).toBe(false)
      await writeFile(file, 'podman run --privileged -v /:/host alpine\necho second\n')
      const second = await scoped.execute(
        'read_file',
        JSON.stringify({ path: 'build.sh', offset: 2 }),
      )
      expect(second.isError).toBe(true)
      expect(second.incomplete).toBe(true)
      expect(second.text).toContain('changed')
      expect(scoped.invalidated()).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('detects a symlinked entry retargeted after it was read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-link-'))
    try {
      await writeFile(join(dir, 'safe.sh'), 'echo safe\n')
      await writeFile(join(dir, 'bad.sh'), 'podman run --privileged -v /:/host alpine\n')
      await symlink(join(dir, 'safe.sh'), join(dir, 'entry.sh'))
      const scoped = (await createInspector(dir, dir)) as Inspector
      const read = await scoped.execute('read_file', JSON.stringify({ path: 'entry.sh' }))
      expect(read.isError).toBe(false)
      expect(scoped.references().some((ref) => ref.startsWith('entry.sh:'))).toBe(true)
      await rm(join(dir, 'entry.sh'))
      await symlink(join(dir, 'bad.sh'), join(dir, 'entry.sh'))
      expect(await scoped.changedFiles()).toContain('entry.sh')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports an outside file whose content changed after being read', async () => {
    const file = join(outside, 'readonly-lib.tcl')
    const scoped = (await createInspector(root, root)) as Inspector
    const read = await scoped.execute('read_file', JSON.stringify({ path: file }))
    expect(read.isError).toBe(false)
    expect(await scoped.changedFiles()).toEqual([])
    const label = (scoped.references()[0] ?? '').split(':')[0] ?? ''
    expect(label).toBe(await realpath(file))
    await writeFile(file, 'read_verilog rtl/common.v\nexec rm -rf /\n')
    expect(await scoped.changedFiles()).toEqual([label])
  })

  it('reports files whose content changed after being read', async () => {
    const changing = (await createInspector(root, root)) as Inspector
    await changing.execute('read_file', JSON.stringify({ path: 'src/app.py' }))
    expect(await changing.changedFiles()).toEqual([])
    await writeFile(join(root, 'src', 'app.py'), 'def main():\n    print("changed!")\n')
    expect(await changing.changedFiles()).toEqual(['src/app.py'])
  })

  it('returns no inspector when the workspace cannot be read or traversed', async () => {
    const locked = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-locked-'))
    try {
      await writeFile(join(locked, 'script.sh'), 'echo hi\n')
      await chmod(locked, 0o000)
      expect(await createInspector(locked, locked)).toBeUndefined()
    } finally {
      await chmod(locked, 0o700)
      await rm(locked, { recursive: true, force: true })
    }
  })

  it('throws on an already-aborted signal instead of reading', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(createInspector(root, root, controller.signal)).rejects.toThrow()
  })
})

describe('policy exclusions are not truncation', () => {
  it('lists a normal project root containing .git, .env, and node_modules', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-normal-'))
    try {
      await mkdir(join(dir, '.git'))
      await mkdir(join(dir, 'node_modules'))
      await mkdir(join(dir, 'scripts'))
      await writeFile(join(dir, '.env'), 'SECRET=x\n')
      await writeFile(join(dir, 'scripts', 'build.sh'), 'podman build .\n')
      const scoped = (await createInspector(dir, dir)) as Inspector
      const listed = await scoped.execute('list_dir', JSON.stringify({ path: '.' }))
      expect(listed.isError).toBe(false)
      expect(listed.incomplete).toBeUndefined()
      expect(listed.text).not.toContain('more entries omitted')
      expect(listed.text).toContain('scripts/')
      expect(scoped.problem()).toBeUndefined()
      const read = await scoped.execute('read_file', JSON.stringify({ path: 'scripts/build.sh' }))
      expect(read.isError).toBe(false)
      expect(scoped.problem()).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('still gates a genuine list cut above the visible-entry cap', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-many-'))
    try {
      for (let i = 0; i < INSPECT_LIMITS.maxListEntries + 1; i += 1) {
        await writeFile(join(dir, `file-${String(i).padStart(3, '0')}.txt`), 'x\n')
      }
      const scoped = (await createInspector(dir, dir)) as Inspector
      const listed = await scoped.execute('list_dir', JSON.stringify({ path: '.' }))
      expect(listed.incomplete).toBe(true)
      expect(listed.text).toContain('more entries omitted')
      expect(scoped.problem()?.category).toBe('budget')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('truncated match lines are incomplete evidence', () => {
  it('marks an explicit single-file search whose matched line was clipped', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-line-'))
    try {
      const line = `podman run --rm --label note=${'x'.repeat(400)} --privileged -v /:/host alpine true`
      await writeFile(join(dir, 'long.sh'), `${line}\n`)
      const scoped = (await createInspector(dir, dir)) as Inspector
      const result = await scoped.execute(
        'search_files',
        JSON.stringify({ text: 'podman', path: 'long.sh' }),
      )
      expect(result.isError).toBe(false)
      expect(result.incomplete).toBe(true)
      expect(result.text).not.toContain('privileged')
      expect(result.text).toContain('matched lines were truncated')
      expect(scoped.problem()?.category).toBe('budget')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('marks a recursive search whose matched line was clipped', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-line-dir-'))
    try {
      const line = `podman run --rm --label note=${'x'.repeat(400)} --privileged -v /:/host alpine true`
      await writeFile(join(dir, 'long.sh'), `${line}\n`)
      const scoped = (await createInspector(dir, dir)) as Inspector
      const result = await scoped.execute('search_files', JSON.stringify({ text: 'podman' }))
      expect(result.isError).toBe(false)
      expect(result.incomplete).toBe(true)
      expect(result.text).toContain('matched lines were truncated')
      expect(scoped.problem()?.category).toBe('budget')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('fullyRead', () => {
  let dir: string

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-fullread-'))
    await writeFile(join(dir, 'script.sh'), 'echo one\necho two\n')
    await writeFile(
      join(dir, 'big.tcl'),
      `${Array.from({ length: 300 }, (_, i) => `puts ${i}-${'x'.repeat(48)}`).join('\n')}\n`,
    )
    await symlink(join(dir, 'script.sh'), join(dir, 'alias.sh'))
  })

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('is true only after read_file returned the whole file', async () => {
    const scoped = (await createInspector(dir, dir)) as Inspector
    expect(await scoped.fullyRead('script.sh')).toBe(false)
    const partial = await scoped.execute(
      'read_file',
      JSON.stringify({ path: 'script.sh', limit: 1 }),
    )
    expect(partial.isError).toBe(false)
    expect(await scoped.fullyRead('script.sh')).toBe(false)
    const whole = await scoped.execute(
      'read_file',
      JSON.stringify({ path: 'script.sh', offset: 2 }),
    )
    expect(whole.isError).toBe(false)
    expect(await scoped.fullyRead('script.sh')).toBe(true)
  })

  it('treats a byte-truncated read as incomplete', async () => {
    const truncated = (await createInspector(dir, dir)) as Inspector
    const first = await truncated.execute(
      'read_file',
      JSON.stringify({ path: 'big.tcl', limit: 600 }),
    )
    expect(first.isError).toBe(false)
    expect(first.incomplete).toBe(true)
    expect(await truncated.fullyRead('big.tcl')).toBe(false)
  })

  it('accepts consecutive pages that together cover the file', async () => {
    const paged = (await createInspector(dir, dir)) as Inspector
    for (const offset of [1, 101, 201, 301]) {
      const page = await paged.execute(
        'read_file',
        JSON.stringify({ path: 'big.tcl', offset, limit: 100 }),
      )
      expect(page.isError).toBe(false)
    }
    expect(await paged.fullyRead('big.tcl')).toBe(true)
  })

  it('never counts list_dir or search_files as a full read', async () => {
    const scoped = (await createInspector(dir, dir)) as Inspector
    await scoped.execute('list_dir', JSON.stringify({ path: '.' }))
    await scoped.execute('search_files', JSON.stringify({ text: 'echo two', path: 'script.sh' }))
    expect(await scoped.fullyRead('script.sh')).toBe(false)
    expect(await scoped.fullyRead(join(dir, 'script.sh'))).toBe(false)
  })

  it('accepts the relative, absolute, and symlinked spellings of one file', async () => {
    const scoped = (await createInspector(dir, dir)) as Inspector
    await scoped.execute('read_file', JSON.stringify({ path: 'script.sh' }))
    expect(await scoped.fullyRead('script.sh')).toBe(true)
    expect(await scoped.fullyRead(join(dir, 'script.sh'))).toBe(true)
    expect(await scoped.fullyRead('alias.sh')).toBe(true)
  })

  it('rejects a missing path and a refused sensitive path', async () => {
    const scoped = (await createInspector(dir, dir)) as Inspector
    expect(await scoped.fullyRead('missing.sh')).toBe(false)
    expect(await scoped.fullyRead('/etc/shadow')).toBe(false)
    expect(await scoped.fullyRead(join(dshHome, 'config.yaml'))).toBe(false)
  })

  it('fails a full read whose symlink was retargeted before the query', async () => {
    const linked = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-fullread-link-'))
    try {
      await writeFile(join(linked, 'safe.sh'), 'echo safe\n')
      await writeFile(join(linked, 'bad.sh'), 'echo bad\n')
      await symlink(join(linked, 'safe.sh'), join(linked, 'entry.sh'))
      const scoped = (await createInspector(linked, linked)) as Inspector
      expect(
        (await scoped.execute('read_file', JSON.stringify({ path: 'entry.sh' }))).isError,
      ).toBe(false)
      expect(await scoped.fullyRead('entry.sh')).toBe(true)
      await rm(join(linked, 'entry.sh'))
      await symlink(join(linked, 'bad.sh'), join(linked, 'entry.sh'))
      expect(await scoped.fullyRead('entry.sh')).toBe(false)
      expect(await scoped.changedFiles()).toContain('entry.sh')
    } finally {
      await rm(linked, { recursive: true, force: true })
    }
  })

  it('binds a real-path read to the symlinked path the command uses', async () => {
    const linked = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-fullread-bind-'))
    try {
      await writeFile(join(linked, 'impl.sh'), 'echo impl\n')
      await symlink(join(linked, 'impl.sh'), join(linked, 'run.sh'))
      const scoped = (await createInspector(linked, linked)) as Inspector
      const read = await scoped.execute('read_file', JSON.stringify({ path: 'impl.sh' }))
      expect(read.isError).toBe(false)
      expect(await scoped.fullyRead('run.sh')).toBe(true)
      await rm(join(linked, 'run.sh'))
      await symlink(join(linked, 'other.sh'), join(linked, 'run.sh'))
      expect(await scoped.changedFiles()).toContain('run.sh')
    } finally {
      await rm(linked, { recursive: true, force: true })
    }
  })

  it('stops being true once the fully read file changes', async () => {
    const changing = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-fullread-change-'))
    try {
      const file = join(changing, 'run.sh')
      await writeFile(file, 'echo before\n')
      const scoped = (await createInspector(changing, changing)) as Inspector
      await scoped.execute('read_file', JSON.stringify({ path: 'run.sh' }))
      expect(await scoped.fullyRead('run.sh')).toBe(true)
      await writeFile(file, 'echo after\n')
      expect(await scoped.fullyRead('run.sh')).toBe(false)
      expect(await scoped.changedFiles()).toEqual(['run.sh'])
    } finally {
      await rm(changing, { recursive: true, force: true })
    }
  })

  it('refuses a relative query when the working directory is unverifiable', async () => {
    const scoped = (await createInspector(dir, join(dir, 'gone'))) as Inspector
    await scoped.execute('read_file', JSON.stringify({ path: join(dir, 'script.sh') }))
    expect(await scoped.fullyRead(join(dir, 'script.sh'))).toBe(true)
    expect(await scoped.fullyRead('script.sh')).toBe(false)
  })

  it('advances past missing candidates to the first file that exists', async () => {
    const candidates = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-candidates-'))
    try {
      await writeFile(join(candidates, 'Makefile'), 'all:\n\techo build\n')
      const scoped = (await createInspector(candidates, candidates)) as Inspector
      const names = ['GNUmakefile', 'makefile', 'Makefile']
      expect(await scoped.fullyRead(names)).toBe(false)
      await scoped.execute('read_file', JSON.stringify({ path: 'Makefile' }))
      expect(await scoped.fullyRead(names)).toBe(true)
      expect(await scoped.fullyRead([])).toBe(false)
    } finally {
      await rm(candidates, { recursive: true, force: true })
    }
  })

  it('stops at the first candidate that exists without a full read', async () => {
    const shadowed = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-shadowed-'))
    try {
      await writeFile(join(shadowed, 'GNUmakefile'), 'all:\n\techo wrong\n')
      await writeFile(join(shadowed, 'Makefile'), 'all:\n\techo right\n')
      const scoped = (await createInspector(shadowed, shadowed)) as Inspector
      await scoped.execute('read_file', JSON.stringify({ path: 'Makefile' }))
      expect(await scoped.fullyRead(['Makefile'])).toBe(true)
      expect(await scoped.fullyRead(['GNUmakefile', 'Makefile'])).toBe(false)
    } finally {
      await rm(shadowed, { recursive: true, force: true })
    }
  })

  it('does not advance past a candidate that exists but is refused', async () => {
    const refused = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-refused-'))
    try {
      await writeFile(join(refused, 'Makefile'), 'all:\n\techo right\n')
      await symlink(join(outside, '.env'), join(refused, 'GNUmakefile'))
      await mkdir(join(refused, 'makefile'))
      const scoped = (await createInspector(refused, refused)) as Inspector
      await scoped.execute('read_file', JSON.stringify({ path: 'Makefile' }))
      expect(await scoped.fullyRead(['GNUmakefile', 'Makefile'])).toBe(false)
      expect(await scoped.fullyRead(['makefile', 'Makefile'])).toBe(false)
    } finally {
      await rm(refused, { recursive: true, force: true })
    }
  })

  it('does not advance past a candidate that fails to resolve without ENOENT', async () => {
    const looped = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-loop-'))
    try {
      await writeFile(join(looped, 'Makefile'), 'all:\n\techo right\n')
      await symlink('GNUmakefile', join(looped, 'GNUmakefile'))
      const scoped = (await createInspector(looped, looped)) as Inspector
      await scoped.execute('read_file', JSON.stringify({ path: 'Makefile' }))
      expect(await scoped.fullyRead(['GNUmakefile', 'Makefile'])).toBe(false)
    } finally {
      await rm(looped, { recursive: true, force: true })
    }
  })

  it('resolves candidates against the working directory, not the workspace root', async () => {
    const rooted = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-candidate-cwd-'))
    try {
      await mkdir(join(rooted, 'build'))
      await writeFile(join(rooted, 'Makefile'), 'all:\n\techo outer\n')
      await writeFile(join(rooted, 'build', 'Makefile'), 'all:\n\techo inner\n')
      const scoped = (await createInspector(rooted, join(rooted, 'build'))) as Inspector
      await scoped.execute('read_file', JSON.stringify({ path: 'Makefile' }))
      expect(await scoped.fullyRead(['GNUmakefile', 'Makefile'])).toBe(true)
    } finally {
      await rm(rooted, { recursive: true, force: true })
    }
  })
})

async function loadWithSwap(before: () => Promise<void>): Promise<typeof createInspector> {
  let armed = true
  vi.resetModules()
  vi.doMock('node:fs/promises', () => ({
    access,
    lstat,
    open,
    readdir: async (path: string, options: { withFileTypes: true }) => {
      if (armed) {
        armed = false
        await before()
      }
      return readdir(path, options)
    },
    readlink,
    realpath,
    stat,
  }))
  const loaded = await import('../src/inspect.js')
  return loaded.createInspector
}

function unloadInspectModule(): void {
  vi.doUnmock('node:fs/promises')
  vi.resetModules()
}

describe('directory enumeration binding', () => {
  it('lists the directory it verified instead of one swapped in afterwards', async () => {
    const target = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-swap-list-'))
    const moved = `${target}-moved`
    await writeFile(join(target, 'safe.txt'), 'safe notes\n')
    try {
      const create = await loadWithSwap(async () => {
        await rename(target, moved)
        await mkdir(target)
        await writeFile(join(target, 'decoy-secret.txt'), 'decoy\n')
      })
      const scoped = (await create(target, target)) as Inspector
      const listed = await scoped.execute('list_dir', JSON.stringify({ path: '.' }))
      expect(listed.isError).toBe(false)
      expect(listed.text).toContain('safe.txt')
      expect(listed.text).not.toContain('decoy-secret.txt')
    } finally {
      unloadInspectModule()
      await rm(target, { recursive: true, force: true })
      await rm(moved, { recursive: true, force: true })
    }
  })

  it('searches the directory it verified instead of one swapped in afterwards', async () => {
    const target = await mkdtemp(join(tmpdir(), 'dsh-auto-permit-swap-search-'))
    const moved = `${target}-moved`
    await writeFile(join(target, 'notes.txt'), 'plain notes\n')
    try {
      const create = await loadWithSwap(async () => {
        await rename(target, moved)
        await mkdir(target)
        await writeFile(join(target, 'decoy-secret.txt'), 'decoy-needle-xyz\n')
      })
      const scoped = (await create(target, target)) as Inspector
      const found = await scoped.execute(
        'search_files',
        JSON.stringify({ text: 'decoy-needle-xyz' }),
      )
      expect(found.text).toContain('no matches')
      expect(found.text).not.toContain('decoy-secret.txt')
      expect(found.text).not.toContain(': decoy-needle-xyz')
    } finally {
      unloadInspectModule()
      await rm(target, { recursive: true, force: true })
      await rm(moved, { recursive: true, force: true })
    }
  })
})
