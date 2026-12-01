import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mock } from 'node:test'
import { Session, SessionId, appendPluginRecord } from '@deepseek-ai/dsh-session'

const forgeRecord = 'plugin:client-ui-forge/worktree'

function jj(repo, args) {
  return execFileSync('jj', ['--no-pager', '--ignore-working-copy', ...args], {
    cwd: repo,
    encoding: 'utf8',
  }).trim()
}

function names(repo, command) {
  return jj(repo, [command, 'list', '-T', 'name ++ "\\n"']).split('\n')
}

export async function checkForgeStartup({
  repo,
  service,
  mountService,
  workingDirectory,
  toolDefinition,
}) {
  for (const from of [null, 'base-bm']) {
    const label = from === null ? 'default' : 'bookmark'
    const session = Session.create(SessionId(`session-forge-${label}`))
    const agent = { session }
    await workingDirectory.set(agent, repo)
    const initialWorkspaces = names(repo, 'workspace')
    const initialBookmarks = names(repo, 'bookmark')
    const base = jj(repo, ['log', '-r', from ?? '@', '--no-graph', '-T', 'change_id'])
    if (from !== null) appendPluginRecord(session, forgeRecord, { action: 'request', from: null })
    const requestSeq = appendPluginRecord(session, forgeRecord, { action: 'request', from })
    const request = from === null ? {} : { from }
    const inboxName = `inbox-${label}`
    const preStepName = `pre-step-${label}`
    const switches = mock.method(workingDirectory, 'set')
    if (from !== null) {
      switches.mock.mockImplementationOnce(() => {
        throw new Error('directory switch failed')
      })
      await assert.rejects(
        service.create(agent, { name: inboxName, from }),
        /directory switch failed/u,
      )
    }
    const inbox = await service.create(agent, {
      name: from === null ? inboxName : `retry-${label}`,
      ...request,
    })
    assert.equal(inbox.baseChange, base)
    session.append('turn/start', { turn: 1 })
    const reloaded = await mountService()
    const preStep = await reloaded.create(agent, { name: preStepName, ...request })
    const switchCount = switches.mock.callCount()
    switches.mock.restore()
    assert.deepEqual(
      names(repo, 'workspace').filter((name) => !initialWorkspaces.includes(name)),
      [inboxName],
      `one workspace per ${label} request`,
    )
    assert.deepEqual(
      names(repo, 'bookmark').filter((name) => !initialBookmarks.includes(name)),
      [inboxName],
      `one bookmark per ${label} request`,
    )
    assert.deepEqual(preStep, inbox)
    assert.equal(workingDirectory.get(session), inbox.path)
    assert.equal(switchCount, from === null ? 1 : 2)
    const tasks = (await reloaded.tasks(repo)).filter((record) => record.sessionId === session.id)
    assert.deepEqual(
      tasks.map((record) => record.workspace),
      [inboxName],
    )
    assert.equal(tasks[0].origin, 'ui')
    assert.equal(tasks[0].forgeRequestSeq, requestSeq)
    const toolTask = await toolDefinition.execute(
      { name: `tool-${label}` },
      { agent, signal: new AbortController().signal },
    )
    assert.equal(toolTask.workspace, `tool-${label}`)
    assert.notEqual(toolTask.path, inbox.path)
    const toolRecord = (await service.tasks(repo)).find(
      (record) => record.workspace === toolTask.workspace,
    )
    assert.equal(toolRecord.origin, 'tool')
    assert.equal(toolRecord.forgeRequestSeq, undefined)
    jj(repo, ['workspace', 'forget', '--', inboxName])
    await assert.rejects(
      reloaded.create(agent, { name: `missing-${label}`, ...request }),
      (error) => error.message.includes(inbox.path),
    )
    assert.equal(names(repo, 'workspace').includes(`missing-${label}`), false)
    console.log(
      `ok - Forge inbox and first step reuse the ${label} workspace across provider reload`,
    )
  }
  await checkReselection(repo, service, workingDirectory)
}

async function checkReselection(repo, service, workingDirectory) {
  const session = Session.create(SessionId('session-forge-reselected'))
  const agent = { session }
  await workingDirectory.set(agent, repo)
  const firstSeq = appendPluginRecord(session, forgeRecord, { action: 'request', from: null })
  const switches = mock.method(workingDirectory, 'set', () => {
    throw new Error('directory switch failed')
  })
  try {
    await assert.rejects(
      service.create(agent, { name: 'withdrawn-request' }),
      /directory switch failed/u,
    )
  } finally {
    switches.mock.restore()
  }
  appendPluginRecord(session, forgeRecord, { action: 'cancel' })
  const nextSeq = appendPluginRecord(session, forgeRecord, { action: 'request', from: null })
  const next = await service.create(agent, { name: 'reselected-request' })
  assert.equal(next.workspace, 'reselected-request')
  const entries = (await service.tasks(repo)).filter((record) => record.sessionId === session.id)
  assert.deepEqual(
    entries.map((record) => [record.workspace, record.forgeRequestSeq]),
    [
      ['withdrawn-request', firstSeq],
      ['reselected-request', nextSeq],
    ],
  )
  session.append('turn/start', { turn: 1 })
  appendPluginRecord(session, forgeRecord, { action: 'cancel' })
  assert.deepEqual(await service.create(agent, { name: 'locked-request' }), next)
  session.append('step/start', { turn: 1, step: 1 })
  const subsequent = await service.create(agent, { name: 'after-startup' })
  assert.equal(subsequent.workspace, 'after-startup')
  const afterStartup = (await service.tasks(repo)).find(
    (record) => record.workspace === subsequent.workspace,
  )
  assert.equal(afterStartup.forgeRequestSeq, undefined)
  console.log('ok - withdrawal, reselection, turn lock and first step delimit the startup request')
}
