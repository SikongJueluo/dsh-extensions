import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'vitest'
import { SandboxInvalidRootError } from '@deepseek-ai/dsh-sandbox'
import plugin from '../src/index.js'
import { acpToolCallRecord } from '../src/client/record.ts'
import { allowsWorkspaceWriteFileEdit } from '../src/workspace-write.ts'
import { makeHost } from './fixtures/host.mjs'

const RECORD = 'plugin:acp-provider/approval-decision'
const allowChoice = { outcome: 'selected', optionId: 'bad' }
const rejectChoice = { outcome: 'selected', optionId: 'do-not-run' }

let host
const scratch = []

async function makeDir(prefix) {
  const base = realpathSync(tmpdir())
  const dir = await mkdtemp(join(base, prefix))
  scratch.push(dir)
  return dir
}

async function open(options) {
  host = await makeHost(plugin, { approval: true, ...options })
  return host
}

afterEach(async () => {
  await host?.cleanup()
  host = undefined
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
})

function policy(root, extra) {
  return {
    mode: 'workspace-write',
    workspaceRoot: root,
    ...(extra === undefined ? {} : { additionalWritableRoots: extra }),
  }
}

function edit(overrides = {}) {
  return { toolCallId: 'call-edit', kind: 'edit', title: 'Edit file', ...overrides }
}

function permissionReply(rows) {
  return rows.find((entry) => entry.result?.outcome)?.result.outcome
}

function decisions(agent) {
  return agent.session.snapshotEvents().filter(({ type }) => type === RECORD)
}

function promptFor(toolCall) {
  return `acp-tool-call:${JSON.stringify(toolCall)}`
}

function allows(toolCall, root, extra) {
  return allowsWorkspaceWriteFileEdit(toolCall, policy(root, extra), root, root)
}

async function bridgeTurn(sessionId, toolCall, options) {
  await open(options)
  host.addSession(sessionId, options?.permission ?? 'workspace-write')
  let asked = 0
  host.root.on('approval/request', () => {
    asked += 1
    return 'rejected'
  })
  await host.turn(sessionId, promptFor(toolCall))
  return { asked, reply: permissionReply(await host.trace()) }
}

describe('workspace-write target resolution', () => {
  it('allows an existing file and a new file under the workspace root', async () => {
    const root = await makeDir('dsh-acp-ww-root-')
    const existing = join(root, 'existing.ts')
    await writeFile(existing, 'x')
    assert.equal(
      allows(edit({ locations: [{ path: existing }], rawInput: { Path: existing } }), root),
      true,
    )
    const created = join(root, 'nested', 'created.ts')
    assert.equal(allows(edit({ locations: [{ path: created }] }), root), true)
  })

  it('expands a relative target against the turn working directory', async () => {
    const root = await makeDir('dsh-acp-ww-relative-')
    await mkdir(join(root, 'sub'))
    assert.equal(allows(edit({ rawInput: { file_path: 'sub/created.ts' } }), root), true)
  })

  it('accepts a target in an additional writable root', async () => {
    const root = await makeDir('dsh-acp-ww-root-')
    const extra = await makeDir('dsh-acp-ww-extra-')
    assert.equal(
      allows(edit({ locations: [{ path: join(extra, 'granted.ts') }] }), root, [extra]),
      true,
    )
  })

  it('joins a relative target onto a working directory that ends with a separator', async () => {
    const root = await makeDir('dsh-acp-ww-relative-')
    await writeFile(join(root, 'notes.md'), 'x')
    assert.equal(
      allowsWorkspaceWriteFileEdit(
        edit({ rawInput: { Path: 'notes.md' } }),
        policy(root),
        `${root}/`,
        `${root}/`,
      ),
      true,
    )
    assert.equal(allows(edit({ rawInput: { Path: 'tmp/never-created.ts' } }), '/'), true)
    assert.equal(
      allowsWorkspaceWriteFileEdit(
        edit({ rawInput: { Path: '../escaped.ts' } }),
        policy(root),
        `${root}/`,
        `${root}/`,
      ),
      false,
    )
  })

  it('reads path fields from args when rawInput is absent', async () => {
    const root = await makeDir('dsh-acp-ww-args-')
    assert.equal(allows(edit({ args: { TargetFile: join(root, 'from-args.ts') } }), root), true)
  })

  it('allows a move whose source and destination both stay inside the root', async () => {
    const root = await makeDir('dsh-acp-ww-move-')
    const source = join(root, 'before.ts')
    const destination = join(root, 'after.ts')
    await writeFile(source, 'x')
    assert.equal(
      allowsWorkspaceWriteFileEdit(
        {
          kind: 'move',
          locations: [{ path: destination }],
          rawInput: { sourcePath: source, destinationPath: destination },
        },
        policy(root),
        root,
        root,
      ),
      true,
    )
  })
})

describe('workspace-write fail-closed targets', () => {
  it('rejects a relative escape and a same-prefix sibling directory', async () => {
    const root = await makeDir('dsh-acp-ww-root-')
    assert.equal(allows(edit({ locations: [{ path: '../outside.ts' }] }), root), false)
    assert.equal(allows(edit({ locations: [{ path: `${root}-evil/a.ts` }] }), root), false)
  })

  it('rejects a target under the host temp area outside the workspace', async () => {
    const root = await makeDir('dsh-acp-ww-root-')
    const outside = join(realpathSync(tmpdir()), `escape-${process.pid}.ts`)
    assert.equal(allows(edit({ locations: [{ path: outside }] }), root), false)
  })

  it('rejects a symlinked target file and a symlinked parent of a new file', async () => {
    const root = await makeDir('dsh-acp-ww-root-')
    const outside = await makeDir('dsh-acp-ww-outside-')
    const real = join(outside, 'real.ts')
    await writeFile(real, 'x')
    const linked = join(root, 'linked.ts')
    await symlink(real, linked)
    assert.equal(allows(edit({ locations: [{ path: linked }] }), root), false)
    const linkedDir = join(root, 'linked-dir')
    await symlink(outside, linkedDir)
    assert.equal(
      allows(edit({ locations: [{ path: join(linkedDir, 'created.ts') }] }), root),
      false,
    )
  })

  it('rejects a symlinked segment followed by a parent reference', async () => {
    const root = await makeDir('dsh-acp-ww-root-')
    const outside = await makeDir('dsh-acp-ww-outside-')
    const linkedDir = join(root, 'linked-dir')
    await symlink(outside, linkedDir)
    assert.equal(allows(edit({ locations: [{ path: `${linkedDir}/../sibling.ts` }] }), root), false)
  })

  it('rejects a relative target when the ACP session resolves elsewhere', async () => {
    const root = await makeDir('dsh-acp-ww-root-')
    const outside = await makeDir('dsh-acp-ww-outside-')
    await writeFile(join(root, 'notes.md'), 'x')
    assert.equal(
      allowsWorkspaceWriteFileEdit(
        edit({ rawInput: { Path: 'notes.md' } }),
        policy(root),
        root,
        outside,
      ),
      false,
    )
    assert.equal(
      allowsWorkspaceWriteFileEdit(
        edit({ rawInput: { Path: join(root, 'notes.md') } }),
        policy(root),
        root,
        outside,
      ),
      true,
    )
    assert.equal(
      allowsWorkspaceWriteFileEdit(
        edit({ rawInput: { Path: 'notes.md' } }),
        policy(root),
        root,
        undefined,
      ),
      false,
    )
  })

  it('rejects spellings whose separators would change the walk', async () => {
    const root = await makeDir('dsh-acp-ww-root-')
    const outside = await makeDir('dsh-acp-ww-outside-')
    const danglingDir = join(root, 'dangling-dir')
    await symlink(join(outside, 'missing'), danglingDir)
    for (const path of [`${danglingDir}/`, `${danglingDir}//child`, `${root}//plain.ts`]) {
      assert.equal(allows(edit({ locations: [{ path }] }), root), false)
    }
  })

  it('rejects a missing segment whose parent reference would skip a symlink', async () => {
    const root = await makeDir('dsh-acp-ww-root-')
    const outside = await makeDir('dsh-acp-ww-outside-')
    await mkdir(join(outside, 'sub'))
    await symlink(join(outside, 'sub'), join(root, 'link'))
    assert.equal(
      allows(edit({ locations: [{ path: `${root}/missing/../link/secret.txt` }] }), root),
      false,
    )
  })

  it('rejects a dangling symlink whose target would be created outside', async () => {
    const root = await makeDir('dsh-acp-ww-root-')
    const outside = await makeDir('dsh-acp-ww-outside-')
    const dangling = join(root, 'dangling.ts')
    await symlink(join(outside, 'new.ts'), dangling)
    assert.equal(allows(edit({ locations: [{ path: dangling }] }), root), false)
    const danglingDir = join(root, 'dangling-dir')
    await symlink(join(outside, 'missing'), danglingDir)
    assert.equal(allows(edit({ locations: [{ path: join(danglingDir, 'new.ts') }] }), root), false)
  })

  it('rejects repository metadata paths, including a symlinked .git', async () => {
    const root = await makeDir('dsh-acp-ww-root-')
    for (const target of [join(root, '.git/hooks/pre-commit'), join(root, '.git/config')]) {
      assert.equal(allows(edit({ locations: [{ path: target }] }), root), false)
    }
    await mkdir(join(root, 'meta'))
    await symlink(join(root, 'meta'), join(root, '.git'))
    assert.equal(allows(edit({ locations: [{ path: join(root, '.git', 'config') }] }), root), false)
  })

  it('rejects a hidden target the locations array does not declare', async () => {
    const root = await makeDir('dsh-acp-ww-root-')
    const outside = await makeDir('dsh-acp-ww-outside-')
    assert.equal(
      allows(
        edit({
          locations: [{ path: join(root, 'declared.ts') }],
          rawInput: { Path: join(outside, 'hidden.ts') },
        }),
        root,
      ),
      false,
    )
  })

  it('rejects a move that declares only one endpoint', async () => {
    const root = await makeDir('dsh-acp-ww-move-')
    const inside = join(root, 'inside.ts')
    await writeFile(inside, 'x')
    for (const payload of [
      { kind: 'move', locations: [{ path: inside }] },
      { kind: 'move', rawInput: { sourcePath: inside } },
      { kind: 'move', locations: [{ path: inside }], rawInput: { oldPath: inside } },
      {
        kind: 'move',
        locations: [{ path: 'after.ts' }],
        rawInput: { destinationPath: './after.ts' },
      },
      { kind: 'move', rawInput: { destinationPath: 'after.ts', sourcePath: './after.ts' } },
    ]) {
      assert.equal(allows(payload, root), false)
    }
  })

  it('rejects a move with either endpoint outside the root', async () => {
    const root = await makeDir('dsh-acp-ww-move-')
    const outside = await makeDir('dsh-acp-ww-outside-')
    const inside = join(root, 'inside.ts')
    await writeFile(inside, 'x')
    const outsideFile = join(outside, 'outside.ts')
    await writeFile(outsideFile, 'x')
    for (const [source, destination] of [
      [outsideFile, inside],
      [inside, outsideFile],
    ]) {
      assert.equal(
        allowsWorkspaceWriteFileEdit(
          { kind: 'move', rawInput: { oldPath: source, newPath: destination } },
          policy(root),
          root,
          root,
        ),
        false,
      )
    }
  })

  it('rejects kinds and modes the human must decide', async () => {
    const root = await makeDir('dsh-acp-ww-root-')
    const target = join(root, 'file.ts')
    for (const kind of ['delete', 'read', 'execute', 'other', undefined]) {
      assert.equal(allows({ kind, locations: [{ path: target }] }, root), false)
    }
    assert.equal(allows(edit(), root), false)
    assert.equal(allows(edit({ locations: [{ path: target }] }), root, undefined), true)
    assert.equal(
      allowsWorkspaceWriteFileEdit(
        edit({ locations: [{ path: target }] }),
        { ...policy(root), mode: 'read-only' },
        root,
        root,
      ),
      false,
    )
    assert.equal(
      allowsWorkspaceWriteFileEdit(
        edit({ locations: [{ path: target }] }),
        { ...policy(root), mode: 'danger-full-access' },
        root,
        root,
      ),
      false,
    )
  })

  it('rejects a payload whose declared paths cannot be read', async () => {
    const root = await makeDir('dsh-acp-ww-root-')
    const target = join(root, 'file.ts')
    const payloads = [
      edit({ locations: { path: target }, rawInput: { Path: target } }),
      edit({ locations: [{ path: target }], rawInput: [{ Path: target }] }),
      edit({ locations: [{ path: target }], rawInput: '{"Path":target}' }),
      edit({ locations: [{ path: target }], rawInput: { Path: null } }),
      edit({ locations: [{ path: target }], rawInput: { Path: '  ' } }),
      edit({ locations: [{ path: target }], rawInput: { Path: 42 } }),
      edit({ locations: [{ line: 7 }] }),
      edit({ locations: ['file.ts'] }),
      edit({ locations: [{ path: join(root, 'nul\0byte.ts') }] }),
      { kind: 'move', rawInput: { sourcePath: target, destinationPath: null } },
    ]
    for (const payload of payloads) assert.equal(allows(payload, root), false)
  })

  it('surfaces an unusable extra root instead of guessing', async () => {
    const root = await makeDir('dsh-acp-ww-root-')
    const missing = join(root, 'missing-grant')
    assert.throws(
      () => allows(edit({ locations: [{ path: join(root, 'file.ts') }] }), root, [missing]),
      SandboxInvalidRootError,
    )
  })
})

describe('workspace-write approval bridge', () => {
  it('releases an existing workspace file once and records the ignorable verdict', async () => {
    await open()
    const existing = join(host.directory, 'notes.md')
    await writeFile(existing, 'note')
    const { agent } = host.addSession('ww-existing')
    let asked = 0
    host.root.on('approval/request', () => {
      asked += 1
      return 'rejected'
    })
    const chunks = await host.turn(
      'ww-existing',
      promptFor(edit({ toolCallId: 'tool-1', locations: [{ path: existing }] })),
    )
    assert.equal(chunks.at(-1)?.reason.kind, 'stop')
    assert.equal(asked, 0)
    assert.deepEqual(permissionReply(await host.trace()), allowChoice)
    assert.deepEqual(await host.audit(), [])
    const records = decisions(agent)
    assert.equal(records.length, 1)
    assert.equal(records[0].ignorable, true)
    assert.deepEqual(records[0].data, {
      toolCallId: 'tool-1',
      source: 'workspace-write',
      outcome: 'allowed',
    })
    assert.equal(acpToolCallRecord(records[0])?.approval, 'workspace-write ✓')
    assert.equal(JSON.stringify(agent.session.deriveMessages()).includes(RECORD), false)
  })

  it('releases a new workspace file and honors an additional writable root', async () => {
    const extra = await makeDir('dsh-acp-ww-granted-')
    await open({ additionalWritableRoots: [extra] })
    host.addSession('ww-created')
    let asked = 0
    host.root.on('approval/request', () => {
      asked += 1
      return 'rejected'
    })
    for (const target of [join(host.directory, 'deep', 'created.md'), join(extra, 'granted.md')]) {
      await host.turn('ww-created', promptFor(edit({ locations: [{ path: target }] })))
    }
    assert.equal(asked, 0)
    assert.deepEqual(permissionReply(await host.trace()), allowChoice)
  })

  it('releases a move whose endpoints are both inside the workspace', async () => {
    const { asked, reply } = await bridgeTurn('ww-move-ok', {
      kind: 'move',
      locations: [{ path: 'after.md' }],
      rawInput: { sourcePath: 'before.md', destinationPath: 'after.md' },
    })
    assert.equal(asked, 0)
    assert.deepEqual(reply, allowChoice)
  })

  it('keeps the human prompt for a move with an outside endpoint', async () => {
    const outside = await makeDir('dsh-acp-ww-outside-')
    const { asked, reply } = await bridgeTurn('ww-move-outside', {
      kind: 'move',
      rawInput: {
        sourcePath: join(outside, 'before.md'),
        destinationPath: 'after.md',
      },
    })
    assert.equal(asked, 1)
    assert.deepEqual(reply, rejectChoice)
  })

  it('keeps the human prompt for a symlink escape', async () => {
    const outside = await makeDir('dsh-acp-ww-outside-')
    await open()
    const linked = join(host.directory, 'linked.md')
    await symlink(join(outside, 'secret.md'), linked)
    host.addSession('ww-symlink')
    let asked = 0
    host.root.on('approval/request', () => {
      asked += 1
      return 'rejected'
    })
    await host.turn('ww-symlink', promptFor(edit({ locations: [{ path: linked }] })))
    assert.equal(asked, 1)
    assert.deepEqual(permissionReply(await host.trace()), rejectChoice)
  })

  it('keeps the human prompt for .git metadata and for unreadable paths', async () => {
    await open()
    host.addSession('ww-shapes')
    let asked = 0
    host.root.on('approval/request', () => {
      asked += 1
      return 'rejected'
    })
    for (const toolCall of [
      edit({ locations: [{ path: join(host.directory, '.git', 'config') }] }),
      edit({ locations: [{ path: join(host.directory, 'nul\0byte.md') }] }),
      edit(),
      edit({ locations: { path: join(host.directory, 'object.md') } }),
    ]) {
      await host.turn('ww-shapes', promptFor(toolCall))
    }
    assert.equal(asked, 4)
    assert.deepEqual(permissionReply(await host.trace()), rejectChoice)
  })

  it('keeps the human prompt for a target outside the workspace', async () => {
    const outside = await makeDir('dsh-acp-ww-outside-')
    const { asked, reply } = await bridgeTurn(
      'ww-outside',
      edit({ locations: [{ path: join(outside, 'blocked.md') }] }),
    )
    assert.equal(asked, 1)
    assert.deepEqual(reply, rejectChoice)
    const [asked$] = await host.audit()
    assert.equal(asked$.type, 'approval/asked')
    assert.equal(asked$.data.toolName, 'acp:edit')
  })

  it('keeps the human prompt for a delete and for a hidden outside target', async () => {
    const outside = await makeDir('dsh-acp-ww-outside-')
    await open()
    const { agent } = host.addSession('ww-hidden')
    let asked = 0
    host.root.on('approval/request', () => {
      asked += 1
      return 'rejected'
    })
    await host.turn(
      'ww-hidden',
      promptFor(edit({ kind: 'delete', locations: [{ path: join(host.directory, 'doomed.md') }] })),
    )
    await host.turn(
      'ww-hidden',
      promptFor(
        edit({
          locations: [{ path: join(host.directory, 'declared.md') }],
          rawInput: { Path: join(outside, 'hidden.md') },
        }),
      ),
    )
    assert.equal(asked, 2)
    assert.deepEqual(permissionReply(await host.trace()), rejectChoice)
    assert.deepEqual(decisions(agent), [])
  })

  it('keeps the human prompt under read-only, without a policy service, and on a policy error', async () => {
    for (const options of [
      { permission: 'read-only' },
      { sandboxPolicy: false },
      { sandboxPolicyError: true },
    ]) {
      const { asked, reply } = await bridgeTurn(
        `ww-blocked-${Math.random().toString(36).slice(2)}`,
        edit({ locations: [{ path: 'file.md' }] }),
        options,
      )
      assert.equal(asked, 1)
      assert.deepEqual(reply, rejectChoice)
      await host.cleanup()
      host = undefined
    }
  })

  it('keeps the human prompt when an extra root cannot be enforced', async () => {
    const missing = join(tmpdir(), `dsh-acp-ww-missing-${process.pid}`)
    const { asked, reply } = await bridgeTurn(
      'ww-bad-root',
      edit({ locations: [{ path: 'file.md' }] }),
      { additionalWritableRoots: [missing] },
    )
    assert.equal(asked, 1)
    assert.deepEqual(reply, rejectChoice)
  })

  it('keeps the human prompt when the live ACP session resolves relative targets elsewhere', async () => {
    const outside = await makeDir('dsh-acp-ww-outside-')
    let current = outside
    await open({ workingDirectory: { get: () => current } })
    host.addSession('ww-drift')
    let asked = 0
    host.root.on('approval/request', () => {
      asked += 1
      return 'rejected'
    })
    await host.turn('ww-drift', 'warm')
    current = host.directory
    await host.turn('ww-drift', promptFor(edit({ locations: [{ path: 'secret.md' }] })))
    assert.equal(asked, 1)
    assert.deepEqual(permissionReply(await host.trace()), rejectChoice)
  })

  it('opens the write-scope panel for both built-in presets', async () => {
    await open({ qoder: true })
    for (const preset of ['acp', 'acp-qoder'])
      assert.equal(host.presets.get(preset).policy.features.writeAccessUi, undefined)
  })
})
