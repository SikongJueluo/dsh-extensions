import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import plugin from '../src/index.js'
import { acpToolCallRecord } from '../src/client/record.ts'
import { makeHost } from './fixtures/host.mjs'

const RECORD = 'plugin:acp-provider/approval-decision'
const allowChoice = { outcome: 'selected', optionId: 'bad' }
const rejectChoice = { outcome: 'selected', optionId: 'do-not-run' }
const SENSITIVE_SEGMENTS = [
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
]
const SENSITIVE_NAMES = [
  '.env',
  '.env.local',
  '.ENV.prod',
  '.netrc',
  '.git-credentials',
  '.npmrc',
  '.pypirc',
  '.gitconfig',
  'id_rsa',
  'id_ed25519',
  'ID_RSA.pub',
  'server.key',
  'cert.pem',
  'client.p12',
  'client.pfx',
  'vault.kdbx',
]
const originalHome = process.env.DSH_HOME

let host
let asked = 0
let serial = 0
const scratch = []

async function makeDir(prefix) {
  const base = realpathSync(tmpdir())
  const dir = await mkdtemp(join(base, prefix))
  scratch.push(dir)
  return dir
}

async function open(options = {}) {
  host = await makeHost(plugin, { approval: true, ...options })
  asked = 0
  host.root.on('approval/request', () => {
    asked += 1
    return 'rejected'
  })
  return host
}

afterEach(async () => {
  await host?.cleanup()
  host = undefined
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalHome
})

function promptFor(toolCall) {
  return `acp-tool-call:${JSON.stringify(toolCall)}`
}

function read(path, extra = {}) {
  serial += 1
  return { toolCallId: `safe-${serial}`, kind: 'read', locations: [{ path }], ...extra }
}

function search(path, extra = {}) {
  serial += 1
  return { toolCallId: `safe-${serial}`, kind: 'search', locations: [{ path }], ...extra }
}

async function ask(sessionId, toolCall) {
  const before = asked
  await host.turn(sessionId, promptFor(toolCall))
  return asked - before
}

async function expectReleased(sessionId, toolCall) {
  assert.equal(await ask(sessionId, toolCall), 0, `prompted for ${JSON.stringify(toolCall)}`)
}

async function expectPrompted(sessionId, toolCall) {
  assert.equal(await ask(sessionId, toolCall), 1, `released ${JSON.stringify(toolCall)}`)
}

function decisions(agent, toolCallId) {
  return agent.session
    .snapshotEvents()
    .filter(({ type, data }) => type === RECORD && data.toolCallId === toolCallId)
}

function lastPermissionReply(rows) {
  return rows.findLast((entry) => entry.result?.outcome)?.result.outcome
}

async function outsideTree() {
  const root = await makeDir('dsh-acp-safe-outside-')
  const files = ['plain.ts', '.env.example', '.env.sample', '.env.template', ...SENSITIVE_NAMES]
  for (const name of files) await writeFile(join(root, name), 'fixture')
  for (const name of SENSITIVE_SEGMENTS) {
    await mkdir(join(root, name), { recursive: true })
    await writeFile(join(root, name, 'secret'), 'fixture')
  }
  await mkdir(join(root, '.config', 'gh'), { recursive: true })
  await writeFile(join(root, '.config', 'gh', 'hosts.yml'), 'fixture')
  await writeFile(join(root, '.config', 'other.toml'), 'fixture')
  await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true })
  await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'fixture')
  return root
}

describe('safe-read releases', () => {
  it('releases plain file reads in both confined modes', async () => {
    const outside = await outsideTree()
    await open()
    host.addSession('safe-reads')
    host.addSession('safe-reads-ro', 'read-only')
    await mkdir(join(host.directory, '.git'), { recursive: true })
    await writeFile(join(host.directory, '.git', 'HEAD'), 'ref: refs/heads/main')
    const targets = [
      join(outside, 'plain.ts'),
      join(outside, 'node_modules', 'pkg', 'index.js'),
      join(outside, '.config', 'other.toml'),
      join(outside, '.env.example'),
      join(outside, '.env.sample'),
      join(outside, '.env.template'),
      join(host.directory, '.git', 'HEAD'),
      '/etc/hosts',
      realpathSync.native(process.execPath),
    ]
    for (const target of targets) {
      await expectReleased('safe-reads', read(target))
      await expectReleased('safe-reads-ro', read(target))
    }
    await expectReleased('safe-reads', { kind: 'read', rawInput: { AbsolutePath: targets[0] } })
    await expectReleased('safe-reads', { kind: 'read', rawInput: { filePath: targets[0] } })
    assert.equal(asked, 0)
  })

  it('releases directory reads and searches inside the safe roots', async () => {
    const extra = await makeDir('dsh-acp-safe-granted-')
    await open({ additionalWritableRoots: [extra] })
    host.addSession('safe-dirs')
    host.addSession('safe-dirs-ro', 'read-only')
    const nested = join(host.directory, 'sub')
    await mkdir(nested)
    await writeFile(join(nested, 'notes.md'), 'note')
    const vendored = join(host.directory, 'node_modules', 'pkg')
    await mkdir(vendored, { recursive: true })
    await writeFile(join(vendored, 'index.js'), 'fixture')
    await mkdir(join(host.directory, '.git'), { recursive: true })
    await writeFile(join(host.directory, '.git', 'HEAD'), 'ref: refs/heads/main')
    for (const target of [
      host.directory,
      nested,
      `${nested}/`,
      vendored,
      join(host.directory, '.git'),
    ]) {
      await expectReleased('safe-dirs', search(target))
      await expectReleased('safe-dirs', read(target))
      await expectReleased('safe-dirs-ro', search(target))
      await expectReleased('safe-dirs-ro', read(target))
    }
    await expectReleased('safe-dirs', search(extra))
    await expectReleased('safe-dirs', read(extra))
    await expectPrompted('safe-dirs-ro', search(extra))
    await expectPrompted('safe-dirs-ro', read(extra))
    for (const target of ['/usr', '/usr/bin']) {
      await expectReleased('safe-dirs', search(target))
      await expectReleased('safe-dirs-ro', search(target))
    }
    if (existsSync('/nix/store')) {
      await expectReleased('safe-dirs', search('/nix/store'))
      await expectReleased('safe-dirs-ro', search('/nix/store'))
    }
    for (const field of ['SearchPath', 'SearchDirectory', 'dir', 'directory', 'searchPath']) {
      await expectReleased('safe-dirs', { kind: 'search', rawInput: { [field]: nested } })
    }
    await expectReleased('safe-dirs', { kind: 'read', rawInput: { DirectoryPath: nested } })
    assert.equal(asked, 2)
  })
})

describe('safe-read fail-closed blacklist', () => {
  it('keeps the prompt for sensitive directory segments and combination paths', async () => {
    const outside = await outsideTree()
    await open()
    host.addSession('safe-blacklist')
    for (const name of SENSITIVE_SEGMENTS) {
      await expectPrompted('safe-blacklist', read(join(outside, name, 'secret')))
    }
    await expectPrompted('safe-blacklist', read(join(outside, '.ssh')))
    await expectPrompted('safe-blacklist', read(join(outside, '.config', 'gh', 'hosts.yml')))
    await mkdir(join(host.directory, '.git'), { recursive: true })
    await writeFile(join(host.directory, '.git', 'config'), '[remote]\n\turl = https://x@y')
    await expectPrompted('safe-blacklist', read(join(host.directory, '.git', 'config')))
    await mkdir(join(host.directory, '.ssh'), { recursive: true })
    await writeFile(join(host.directory, '.ssh', 'id_rsa'), 'key')
    await writeFile(join(host.directory, 'plain.ts'), 'note')
    await expectPrompted('safe-blacklist', search(join(host.directory, '.ssh')))
    await expectPrompted('safe-blacklist', search(join(host.directory, '.git', 'config')))
    await expectPrompted('safe-blacklist', read(`${join(host.directory, '.ssh')}/../plain.ts`))
    assert.equal(asked, SENSITIVE_SEGMENTS.length + 6)
  })

  it('keeps the prompt for sensitive file names and their case variants', async () => {
    const outside = await outsideTree()
    await open()
    host.addSession('safe-names')
    for (const name of SENSITIVE_NAMES) {
      await expectPrompted('safe-names', read(join(outside, name)))
    }
    assert.equal(asked, SENSITIVE_NAMES.length)
  })

  it('keeps the prompt when a no-op segment splits a sensitive pair', async () => {
    const outside = await outsideTree()
    const metadata = join(outside, 'plain-metadata')
    await mkdir(join(metadata, 'meta'), { recursive: true })
    await writeFile(join(metadata, 'config'), '[remote]\n\turl = https://x@y')
    const home = join(outside, 'fake-home')
    await mkdir(join(home, 'plain', 'gh'), { recursive: true })
    await mkdir(join(home, 'plain', 'meta'), { recursive: true })
    await writeFile(join(home, 'plain', 'gh', 'hosts.yml'), 'token')
    await symlink(join(home, 'plain'), join(home, '.config'))
    await open()
    host.addSession('safe-spelling')
    const gitLink = join(host.directory, '.git')
    await symlink(metadata, gitLink)
    const configLink = join(home, '.config')
    for (const target of [
      `${gitLink}/./config`,
      `${gitLink}/meta/../config`,
      `${configLink}/./gh/hosts.yml`,
      `${configLink}/meta/../gh/hosts.yml`,
    ]) {
      await expectPrompted('safe-spelling', read(target))
    }
    assert.equal(asked, 4)
  })

  it('keeps the prompt for the configured harness home, spelled or resolved', async () => {
    const outside = await outsideTree()
    const harness = join(outside, 'harness')
    await mkdir(harness)
    await writeFile(join(harness, 'profile.json'), '{}')
    await writeFile(join(harness, '.env.example'), 'KEY=')
    const link = join(outside, 'harness-link')
    await symlink(harness, link)
    process.env.DSH_HOME = `${link}/`
    await open()
    host.addSession('safe-home')
    await expectPrompted('safe-home', read(join(harness, 'profile.json')))
    await expectPrompted('safe-home', read(join(link, 'profile.json')))
    await expectPrompted('safe-home', read(join(harness, '.env.example')))
    await expectPrompted('safe-home', search(harness))
    await expectReleased('safe-home', read(join(outside, 'plain.ts')))
    assert.equal(asked, 4)
  })

  it('keeps the prompt when the configured harness home cannot be resolved', async () => {
    const outside = await outsideTree()
    const loop = join(outside, 'harness-loop')
    await symlink(loop, loop)
    process.env.DSH_HOME = loop
    await open()
    host.addSession('safe-home-loop')
    await expectPrompted('safe-home-loop', read(join(outside, 'plain.ts')))
    await expectPrompted('safe-home-loop', search(host.directory))
    assert.equal(asked, 2)
  })

  it('keeps the prompt when the configured harness home is missing', async () => {
    const outside = await outsideTree()
    process.env.DSH_HOME = join(outside, 'missing-home')
    await open()
    host.addSession('safe-home-missing')
    await expectPrompted('safe-home-missing', read('/etc/hosts'))
    await expectPrompted('safe-home-missing', search(host.directory))
    assert.equal(asked, 2)
  })

  it('keeps the prompt for host system paths', async () => {
    await open()
    host.addSession('safe-system')
    const present = ['/proc/self/status', '/sys/kernel', '/dev/null', '/etc/shadow', '/etc/sudoers']
    const absent = ['/etc/gshadow', '/etc/sudoers.d', '/run/secrets']
    for (const target of present) {
      assert.ok(existsSync(target), `${target} must exist to prove the blacklist`)
      await expectPrompted('safe-system', read(target))
    }
    for (const target of absent) await expectPrompted('safe-system', read(target))
    for (const target of ['/proc', '/sys', '/dev', '/etc']) {
      await expectPrompted('safe-system', search(target))
    }
    assert.equal(asked, present.length + absent.length + 4)
  })
})

describe('safe-read fail-closed escapes', () => {
  it('keeps the prompt for symlinks, dangling links, FIFOs and devices', async () => {
    const outside = await outsideTree()
    const linked = join(outside, 'looks-safe.ts')
    await symlink(join(outside, '.ssh', 'secret'), linked)
    const dangling = join(outside, 'dangling.ts')
    await symlink(join(outside, 'missing.ts'), dangling)
    const fifo = join(outside, 'pipe.ts')
    execFileSync('mkfifo', [fifo])
    await open()
    host.addSession('safe-escape')
    for (const target of [linked, dangling, fifo, join(outside, 'missing.ts'), '/dev/null']) {
      await expectPrompted('safe-escape', read(target))
    }
    assert.equal(asked, 5)
  })

  it('checks the union of locations and input spellings', async () => {
    const outside = await outsideTree()
    await open()
    host.addSession('safe-union')
    await expectPrompted('safe-union', {
      kind: 'read',
      locations: [{ path: join(outside, 'plain.ts') }],
      rawInput: { Path: join(outside, '.env') },
    })
    await expectPrompted('safe-union', {
      kind: 'read',
      locations: [{ path: join(outside, 'plain.ts') }],
      args: { file_path: join(outside, '.ssh', 'secret') },
    })
    await expectPrompted('safe-union', {
      kind: 'search',
      locations: [{ path: host.directory }],
      rawInput: { SearchDirectory: join(outside, '.aws') },
    })
    await expectReleased('safe-union', {
      kind: 'read',
      locations: [{ path: join(outside, 'plain.ts') }],
      rawInput: { Path: join(outside, 'plain.ts'), StartLine: 1, EndLine: 5 },
    })
    assert.equal(asked, 3)
  })

  it('keeps the prompt for malformed paths and payload shapes', async () => {
    const outside = await outsideTree()
    await open()
    host.addSession('safe-shapes')
    const workspaceFile = join(host.directory, 'notes.md')
    await writeFile(workspaceFile, 'note')
    const payloads = [
      read(`${outside}//plain.ts`),
      read(`${workspaceFile}/`),
      read(`${outside}/plain.ts\0`),
      { kind: 'read', locations: [{ path: '' }] },
      { kind: 'read', locations: [{ path: '   ' }] },
      { kind: 'read', locations: { path: workspaceFile } },
      { kind: 'read', locations: ['x'] },
      { kind: 'read', locations: [{ path: workspaceFile }], rawInput: [] },
      { kind: 'read', locations: [{ path: workspaceFile }], rawInput: { Path: null } },
      { kind: 'read', locations: [{ path: workspaceFile }], rawInput: { Path: 42 } },
      { kind: 'read', locations: [{ line: 1 }] },
      { kind: 'read' },
      { kind: 'delete', locations: [{ path: workspaceFile }] },
      { kind: 'fetch', locations: [{ path: workspaceFile }] },
    ]
    for (const payload of payloads) await expectPrompted('safe-shapes', payload)
    assert.equal(asked, payloads.length)
  })

  it('keeps the prompt for wide searches and same-prefix siblings', async () => {
    const outside = await outsideTree()
    await open()
    host.addSession('safe-wide')
    const sibling = `${host.directory}-evil`
    await mkdir(sibling)
    const targets = [outside, sibling, '/', '/etc']
    if (process.env.HOME !== undefined) targets.push(process.env.HOME)
    for (const target of targets) {
      await expectPrompted('safe-wide', search(target))
      await expectPrompted('safe-wide', read(target))
    }
    assert.equal(asked, targets.length * 2)
  })

  it('keeps the prompt for a relative target when the ACP cwd drifted', async () => {
    const outside = await outsideTree()
    let current
    await open({ workingDirectory: { get: () => current } })
    host.addSession('safe-drift')
    current = host.directory
    await host.turn('safe-drift', 'warm')
    const workspaceFile = join(host.directory, 'rel.md')
    await writeFile(workspaceFile, 'note')
    await writeFile(join(outside, 'rel.md'), 'note')
    current = outside
    await expectPrompted('safe-drift', read('rel.md'))
    await expectReleased('safe-drift', read(workspaceFile))
    assert.equal(asked, 1)
  })
})

describe('safe-read policy gates', () => {
  it('keeps the prompt for danger-full-access, a missing policy and a policy error', async () => {
    await open()
    host.addSession('safe-dfa', 'danger-full-access')
    await expectPrompted('safe-dfa', read('/etc/hosts'))
    await expectPrompted('safe-dfa', search(host.directory))
    await host.cleanup()
    host = undefined
    for (const options of [{ sandboxPolicy: false }, { sandboxPolicyError: true }]) {
      await open(options)
      host.addSession('safe-policy')
      await expectPrompted('safe-policy', read('/etc/hosts'))
      await expectPrompted('safe-policy', search(host.directory))
      await host.cleanup()
      host = undefined
    }
  })

  it('keeps the prompt when an extra root cannot be enforced', async () => {
    const missing = join(realpathSync(tmpdir()), `dsh-acp-safe-missing-${process.pid}`)
    await open({ additionalWritableRoots: [missing] })
    host.addSession('safe-bad-root')
    await expectPrompted('safe-bad-root', read('/etc/hosts'))
    await expectPrompted('safe-bad-root', search(host.directory))
    assert.equal(asked, 2)
  })

  it('keeps the prompt when the workspace root cannot be resolved', async () => {
    const outside = await outsideTree()
    const missing = join(realpathSync(tmpdir()), `dsh-acp-safe-ws-${process.pid}`)
    for (const workspaceRoot of ['', missing, join(outside, 'plain.ts')]) {
      await open({ workspaceRoot })
      host.addSession('safe-bad-ws')
      await expectPrompted('safe-bad-ws', read('/etc/hosts'))
      await expectPrompted('safe-bad-ws', search('/etc'))
      await host.cleanup()
      host = undefined
    }
  })
})

describe('safe-read approval bridge', () => {
  it('releases a store file once and records the ignorable verdict', async () => {
    await open()
    const { agent } = host.addSession('safe-bridge')
    const target = realpathSync.native(process.execPath)
    const chunks = await host.turn(
      'safe-bridge',
      promptFor({
        toolCallId: 'tool-1',
        kind: 'read',
        locations: [{ path: target }],
        rawInput: { Path: target, StartLine: 1, EndLine: 20 },
      }),
    )
    assert.equal(chunks.at(-1)?.reason.kind, 'stop')
    assert.equal(asked, 0)
    assert.deepEqual(lastPermissionReply(await host.trace()), allowChoice)
    assert.deepEqual(await host.audit(), [])
    const records = decisions(agent, 'tool-1')
    assert.equal(records.length, 1)
    assert.equal(records[0].ignorable, true)
    assert.deepEqual(records[0].data, {
      toolCallId: 'tool-1',
      source: 'safe-read',
      outcome: 'allowed',
    })
    assert.equal(acpToolCallRecord(records[0])?.approval, 'safe-read ✓')
    assert.equal(JSON.stringify(agent.session.deriveMessages()).includes(RECORD), false)
  })

  it('keeps the human prompt for a sensitive file through the bridge', async () => {
    const outside = await outsideTree()
    await open()
    const { agent } = host.addSession('safe-bridge-deny')
    const toolCall = read(join(outside, '.ssh', 'secret'))
    await host.turn('safe-bridge-deny', promptFor(toolCall))
    assert.equal(asked, 1)
    assert.deepEqual(lastPermissionReply(await host.trace()), rejectChoice)
    assert.deepEqual(decisions(agent, toolCall.toolCallId), [])
    const [askedEvent] = await host.audit()
    assert.equal(askedEvent.type, 'approval/asked')
    assert.equal(askedEvent.data.toolName, 'acp:read')
  })
})
