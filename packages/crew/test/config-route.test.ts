import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import type { ConfigStore } from '@dsh-extensions/config'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { commitConfigView, readConfigView, writeConfigView } from '../src/config-route.js'
import { parseCrewPolicy } from '../src/policy.js'
import type { CrewPolicy } from '../src/protocol.js'

const POLICY = `routes:
  execute:
    desc: Runs the task.
    candidates:
      - provider: provider-a
        model: model-a
`

const UPDATED = {
  routes: {
    execute: {
      desc: 'Runs the task with the edited description.',
      candidates: [{ provider: 'provider-b', model: 'model-b' }],
    },
  },
}

const INVALID = {
  routes: { execute: { desc: 'No candidates.', candidates: [] } },
}

let directory: string
let file: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-crew-config-'))
  file = join(directory, 'crew.yaml')
  await writeFile(file, POLICY)
})

afterEach(async () => {
  await rm(directory, { force: true, recursive: true })
})

async function currentRevision(): Promise<string> {
  const view = await readConfigView(file)
  if (view.revision === undefined) throw new Error('the policy file has no revision')
  return view.revision
}

describe('readConfigView', () => {
  it('reports a regular file as writable with its revision and policy', async () => {
    const view = await readConfigView(file)
    expect(view.exists).toBe(true)
    expect(view.writable).toBe(true)
    expect(view.reason).toBeUndefined()
    expect(view.revision).toMatch(/^[0-9a-f]{64}$/u)
    expect(view.policy).toEqual(parseCrewPolicy(parse(POLICY)))
  })

  it('keeps the revision but refuses to write through a symlink', async () => {
    const link = join(directory, 'link.yaml')
    await symlink(file, link)
    const view = await readConfigView(link)
    expect(view.exists).toBe(true)
    expect(view.writable).toBe(false)
    expect(view.reason).toBe('symlink')
    expect(view.revision).toBe(await currentRevision())
    expect(view.policy?.routes.execute?.desc).toBe('Runs the task.')
  })

  it('reports an invalid document without a policy', async () => {
    await writeFile(file, 'routes: {}\n')
    const view = await readConfigView(file)
    expect(view.exists).toBe(true)
    expect(view.revision).toMatch(/^[0-9a-f]{64}$/u)
    expect(view.policy).toBeUndefined()
    expect(view.error).toContain('config.routes')
  })

  it('reports a missing file without touching it', async () => {
    await rm(file)
    const view = await readConfigView(file)
    expect(view).toMatchObject({ exists: false, writable: false })
    expect(view.revision === undefined && view.policy === undefined).toBe(true)
  })
})

describe('writeConfigView', () => {
  it('commits a valid policy as a 0600 canonical file', async () => {
    const before = await currentRevision()
    const outcome = await writeConfigView(file, { revision: before, policy: UPDATED })
    expect(outcome.status).toBe(200)
    if (outcome.status !== 200) return
    expect(outcome.body.policy).toEqual(parseCrewPolicy(UPDATED))
    expect(outcome.body.revision).not.toBe(before)
    const mode = (await lstat(file)).mode & 0o777
    expect(mode).toBe(0o600)
    const text = await readFile(file, 'utf8')
    expect(text.startsWith('#')).toBe(true)
    expect(parseCrewPolicy(parse(text))).toEqual(outcome.body.policy)
    expect(await currentRevision()).toBe(outcome.body.revision)
  })

  it('rejects an invalid policy and leaves the file bytes unchanged', async () => {
    const before = await readFile(file)
    const outcome = await writeConfigView(file, {
      revision: await currentRevision(),
      policy: INVALID,
    })
    expect(outcome.status).toBe(400)
    if (outcome.status !== 400) return
    expect(outcome.body.error).toContain('candidates')
    expect(await readFile(file)).toEqual(before)
  })

  it('rejects an unknown candidate key', async () => {
    const outcome = await writeConfigView(file, {
      revision: await currentRevision(),
      policy: {
        routes: {
          execute: {
            desc: 'Extra key.',
            candidates: [{ provider: 'p', model: 'm', extra: true }],
          },
        },
      },
    })
    expect(outcome.status).toBe(400)
    if (outcome.status !== 400) return
    expect(outcome.body.error).toContain('unknown key')
  })

  it('refuses a stale revision with the current one', async () => {
    const before = await readFile(file)
    const latest = await currentRevision()
    const outcome = await writeConfigView(file, { revision: 'stale', policy: UPDATED })
    expect(outcome.status).toBe(409)
    if (outcome.status !== 409) return
    expect(outcome.body).toMatchObject({ error: 'conflict', revision: latest })
    expect(outcome.body.policy?.routes.execute?.desc).toBe('Runs the task.')
    expect(await readFile(file)).toEqual(before)
  })

  it('refuses a symlink without replacing it', async () => {
    const target = await readFile(file, 'utf8')
    const link = join(directory, 'link.yaml')
    await symlink(file, link)
    const outcome = await writeConfigView(link, {
      revision: await currentRevision(),
      policy: UPDATED,
    })
    expect(outcome.status).toBe(403)
    if (outcome.status !== 403) return
    expect(outcome.body).toEqual({ error: 'read-only', reason: 'symlink' })
    expect((await lstat(link)).isSymbolicLink()).toBe(true)
    expect(await readlink(link)).toBe(file)
    expect(await readFile(file, 'utf8')).toBe(target)
  })

  it('refuses a missing file', async () => {
    await rm(file)
    const outcome = await writeConfigView(file, { revision: 'anything', policy: UPDATED })
    expect(outcome.status).toBe(404)
    if (outcome.status !== 404) return
    expect(outcome.body.error).toContain('does not exist')
  })

  it('rejects a request without a revision', async () => {
    const outcome = await writeConfigView(file, { policy: UPDATED })
    expect(outcome.status).toBe(400)
  })
})

describe('writeConfigView target checks', () => {
  it('refuses a symlink planted while the write lock is held', async () => {
    const target = await readFile(file, 'utf8')
    const copy = join(directory, 'copy.yaml')
    await writeFile(copy, target)
    let pending: ReturnType<typeof writeConfigView> | undefined
    await withFileLock(file, async () => {
      pending = writeConfigView(file, { revision: await currentRevision(), policy: UPDATED })
      await new Promise<void>((settle) => {
        setTimeout(settle, 50)
      })
      await rm(file)
      await symlink(copy, file)
    })
    const outcome = await pending
    expect(outcome?.status).toBe(403)
    if (outcome?.status !== 403) return
    expect(outcome.body).toEqual({ error: 'read-only', reason: 'symlink' })
    expect((await lstat(file)).isSymbolicLink()).toBe(true)
    expect(await readlink(file)).toBe(copy)
    expect(await readFile(copy, 'utf8')).toBe(target)
  })

  it('refuses a directory standing in for the policy file', async () => {
    const nested = join(directory, 'nested')
    await mkdir(nested)
    const outcome = await writeConfigView(nested, { revision: 'anything', policy: UPDATED })
    expect(outcome.status).toBe(403)
    if (outcome.status !== 403) return
    expect(outcome.body).toEqual({ error: 'read-only', reason: 'permissions' })
  })
})

const EXTERNAL_YAML = `routes:
  execute:
    desc: Changed outside the settings page.
    candidates:
      - provider: external
        model: external-model
`

const delay = (ms: number) =>
  new Promise<void>((settle) => {
    setTimeout(settle, ms)
  })

interface FakeStoreOptions {
  value: CrewPolicy | undefined
  error?: string
}

function fakeStore(target: string, options: FakeStoreOptions): ConfigStore<CrewPolicy> {
  const state = {
    file: target,
    loaded: true,
    revision: 2,
    value: options.value,
    error: options.error,
  }
  return {
    file: target,
    ready: Promise.resolve(state),
    state: () => state,
    reload: async () => state,
    get: () => options.value,
    subscribe: () => () => {},
    reportFailure: () => {},
    dispose: async () => {},
  }
}

describe('commitConfigView', () => {
  it('returns the written view when the reloaded store agrees', async () => {
    const written = { revision: await currentRevision(), policy: parseCrewPolicy(UPDATED) }
    const outcome = await commitConfigView(fakeStore(file, { value: written.policy }), written)
    expect(outcome).toEqual({ status: 200, body: written })
  })

  it('reports a conflict when the store reloaded a different policy', async () => {
    await writeFile(file, EXTERNAL_YAML)
    const written = { revision: 'stale', policy: parseCrewPolicy(UPDATED) }
    const outcome = await commitConfigView(
      fakeStore(file, { value: parseCrewPolicy(parse(EXTERNAL_YAML)) }),
      written,
    )
    expect(outcome.status).toBe(409)
    if (outcome.status !== 409) return
    expect(outcome.body).toEqual({
      error: 'conflict',
      revision: await currentRevision(),
      policy: parseCrewPolicy(parse(EXTERNAL_YAML)),
    })
  })

  it('reports a store that cannot load the written policy', async () => {
    const written = { revision: 'stale', policy: parseCrewPolicy(UPDATED) }
    const outcome = await commitConfigView(
      fakeStore(file, { value: undefined, error: 'config.routes: invalid' }),
      written,
    )
    expect(outcome).toEqual({
      status: 500,
      body: { error: 'the written policy did not load: config.routes: invalid' },
    })
  })
})

describe('writeConfigView file identity', () => {
  it('reports a conflict when another regular file replaces the target under the lock', async () => {
    const replacement = join(directory, 'replacement.yaml')
    await writeFile(replacement, EXTERNAL_YAML)
    let pending: ReturnType<typeof writeConfigView> | undefined
    await withFileLock(file, async () => {
      pending = writeConfigView(file, { revision: await currentRevision(), policy: UPDATED })
      await delay(50)
      await rename(replacement, file)
    })
    const outcome = await pending
    expect(outcome?.status).toBe(409)
    if (outcome?.status !== 409) return
    expect(outcome.body.error).toBe('conflict')
    expect(outcome.body.revision).toBe(await currentRevision())
    expect(outcome.body.policy).toEqual(parseCrewPolicy(parse(EXTERNAL_YAML)))
    expect(await readFile(file, 'utf8')).toBe(EXTERNAL_YAML)
  })
})
