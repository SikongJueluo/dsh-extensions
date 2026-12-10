import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { Context } from '@deepseek-ai/cordis'
import * as handoffPlugin from '../lib/index.js'

const COMPLETE = '<!-- handoff:complete -->'
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
async function until(fn, ms, what) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const value = await fn()
    if (value) return value
    await sleep(10)
  }
  throw new Error(`timeout waiting for ${what}`)
}

const PRESET_ROWS = [
  { id: 'preset-a', name: 'Preset A', description: 'origin preset' },
  { id: 'preset-b', name: 'Preset B', description: 'executor preset' },
  {
    id: 'preset-broken',
    name: 'Broken Preset',
    description: 'cannot compose',
    broken: 'missing service',
  },
]

const CATALOG = {
  default: { provider: 'prov', model: 'reasoner', reasoningEffort: 'low' },
  routableProviders: ['prov'],
  groups: [
    {
      id: 'prov',
      name: 'Provider',
      models: [
        {
          id: 'reasoner',
          name: 'Reasoner',
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
            defaultEffort: 'low',
          },
        },
        { id: 'simple', name: 'Simple' },
      ],
    },
  ],
  failures: [],
}

function makePresets({ inherited = 'preset-a', rows = PRESET_ROWS } = {}) {
  const mounts = []
  return {
    mounts,
    composedPreset(agentCtx) {
      return agentCtx && agentCtx.livePreset !== undefined ? agentCtx.livePreset : inherited
    },
    async list() {
      return rows
    },
    async resolve(id) {
      const target = id === undefined ? inherited : id
      const row = rows.find((entry) => entry.id === target)
      if (row === undefined) throw new Error(`agent-preset/not-found: ${target}`)
      return { ...row }
    },
    async mount(agentCtx, id) {
      mounts.push(id)
      const row = rows.find((entry) => entry.id === id)
      if (row === undefined) throw new Error(`agent-preset/not-found: ${id}`)
      if (row.broken !== undefined) throw new Error(`cannot compose ${id}: ${row.broken}`)
      return { ...row }
    },
  }
}

/** Stub host surface (shapes verified against host .d.ts files). */
function makeHost({
  domains,
  presets,
  catalog = CATALOG,
  putFails = false,
  defaultSelection,
  sessions = [],
  promptFails = false,
  worktreeCalls,
} = {}) {
  const state = {
    commandDefs: new Map(),
    createdAgents: [],
    modelSelections: new Map(),
    followups: new Map(),
    routes: [],
    agency: [],
    prompts: [],
    workspaces: [],
    disposed: [],
    bindModel: undefined,
    domains,
  }
  const storageDomain = {
    get(name) {
      const store = domains.get(name)
      if (store === undefined) return undefined
      return domainHandle(store, putFails)
    },
    async open(spec) {
      let store = domains.get(spec.name)
      if (store === undefined) {
        store = { tables: new Map() }
        for (const name of Object.keys(spec.tables)) store.tables.set(name, new Map())
        domains.set(spec.name, store)
      }
      return domainHandle(store, putFails)
    },
  }
  const commands = {
    register(def) {
      state.commandDefs.set(def.name, def)
      return () => state.commandDefs.delete(def.name)
    },
  }
  const agents = {
    async create(options) {
      state.createdAgents.push(options)
      const sid = String(options.sessionId)
      state.followups.set(sid, state.followups.get(sid) ?? [])
      let selection = options.agentOptions
      const setupAgent = {
        id: options.sessionId,
        model: {
          current: () => selection,
          select(next) {
            selection = next
            state.modelSelections.set(sid, next)
          },
        },
      }
      if (typeof options.setup === 'function') await options.setup({ fake: sid }, setupAgent)
      if (typeof state.bindModel === 'function') {
        selection = state.bindModel(options, selection) ?? selection
        state.modelSelections.set(sid, selection)
      }
      return {
        agent: {
          id: options.sessionId,
          options: options.agentOptions ?? {},
          model: setupAgent.model,
          session: { header: { cwd: options.meta.cwd } },
          followup: (message) => state.followups.get(sid).push(message),
        },
        dispose: async () => {
          state.disposed.push(sid)
        },
      }
    },
  }
  const sessionController = {
    async modelCatalog() {
      return catalog
    },
    async list() {
      return { items: sessions }
    },
    async prompt(request) {
      state.prompts.push(request)
      if (promptFails) throw new Error('session is owned by another writer (test)')
      return { accepted: true }
    },
  }
  const agentDefaultModel = {
    currentSelection() {
      return defaultSelection ?? { provider: 'prov', model: 'reasoner', reasoningEffort: 'low' }
    },
  }
  const connection = { requestRejection: () => undefined }
  const webServer = {
    register(route) {
      state.routes.push(route)
      return () => {}
    },
  }
  const worktrees =
    worktreeCalls === undefined
      ? undefined
      : {
          ...(worktreeCalls.noStatus === true
            ? {}
            : {
                async status() {
                  return worktreeCalls.status
                },
              }),
          ...(worktreeCalls.detached === false
            ? {}
            : {
                async createDetached(request) {
                  worktreeCalls.records.push({ kind: 'detached', request })
                  if (worktreeCalls.detachedRejects === true)
                    throw Object.assign(new Error('needs a jj repository'), {
                      code: 'DETACHED_WORKSPACE_NEEDS_JJ',
                    })
                  if (worktreeCalls.failDetached === true) throw new Error('jj workspace failed')
                  return {
                    path: '/repo/.agents/worktrees/new',
                    vcs: 'jj',
                    workspace: request.name ?? 'generated',
                    bookmark: request.name ?? 'generated',
                    baseChange: 'abc123',
                  }
                },
              }),
          async create(agent, request) {
            worktreeCalls.records.push({ kind: 'create', request, session: String(agent.id) })
            if (worktreeCalls.failCreate === true) throw new Error('git worktree failed')
            return { path: '/repo/.agents/worktrees/git', vcs: 'git' }
          },
        }
  return {
    state,
    storages: {
      storageDomain,
      commands,
      agents,
      sessionController,
      agentDefaultModel,
      connection,
      webServer,
      ...(worktrees === undefined ? {} : { worktrees }),
    },
    presets,
    worktreeCalls,
  }
}

function domainHandle(store, putFails = false) {
  return {
    table(name) {
      const map = store.tables.get(name)
      if (map === undefined) throw new Error(`unknown table ${name}`)
      return {
        get: (key) => map.get(key),
        entries: () => map.entries(),
        keys: () => map.keys(),
        get size() {
          return map.size
        },
        async put(key, value) {
          if (putFails) throw new Error('disk full (test)')
          map.set(key, structuredClone(value))
        },
        async delete(key) {
          return map.delete(key)
        },
        async update(key, fn) {
          const next = fn(map.get(key))
          map.set(key, next)
          return next
        },
      }
    },
    async close() {},
  }
}

async function boot({
  confirm = true,
  domains = new Map(),
  presets,
  catalog,
  putFails = false,
  defaultSelection,
  sessions,
  promptFails = false,
  worktreeCalls,
  withChannel = true,
  withSessionController = true,
  userQuestions,
  llm,
  agency,
  pickTimeoutMs = 120000,
} = {}) {
  const host = makeHost({
    domains,
    presets,
    catalog,
    putFails,
    defaultSelection,
    sessions,
    promptFails,
    worktreeCalls,
  })
  const root = new Context()
  for (const [name, value] of Object.entries(host.storages)) {
    if (!withChannel && (name === 'connection' || name === 'webServer')) continue
    if (!withSessionController && name === 'sessionController') continue
    root.provide(name, value)
  }
  if (presets !== undefined) root.provide('agentPresets', presets)
  if (userQuestions !== undefined) root.provide('userQuestions', userQuestions)
  if (agency !== undefined) {
    root.provide('agentTeams', {
      async setEnabled(agent, enabled) {
        host.state.agency.push({
          kind: 'team',
          agent,
          enabled,
          followups: host.state.followups.get(String(agent.id))?.length ?? 0,
        })
        if (agency === 'reject-team') throw new Error('team unavailable (test)')
      },
    })
    root.provide('goals', {
      create(agent, request) {
        host.state.agency.push({
          kind: 'goal',
          agent,
          request,
          followups: host.state.followups.get(String(agent.id))?.length ?? 0,
        })
        return { ref: { id: 'goal-1', revision: 1 } }
      },
    })
  }
  if (llm !== undefined) root.provide('llm', llm)
  const config = {
    ...handoffPlugin.Config({}),
    confirm,
    pollMs: 100,
    timeoutMs: 8000,
    pickTimeoutMs,
  }
  await root.plugin(handoffPlugin, config)
  return { root, host: { ...host, state: host.state } }
}

/** A scripted `ctx.userQuestions` answerer: answers are queued before the ask. */
function makeQuestions() {
  const seen = []
  const answers = []
  return {
    seen,
    answers,
    ask(request) {
      seen.push(request)
      const next = answers.shift()
      if (next === undefined) return Promise.reject(new Error('no scripted answer'))
      return Promise.resolve(next)
    },
  }
}

/** One channel call exactly as the browser half sends it. */
async function channel(host, endpoint, payload) {
  const route = host.state.routes.find((entry) => entry.path === '/dsh-handoff')
  if (route === undefined) throw new Error('handoff channel route not mounted')
  const body = JSON.stringify({
    type: 'client-request',
    rpcId: `it-${endpoint}`,
    method: endpoint,
    payload,
  })
  const req = {
    method: 'POST',
    url: `/dsh-handoff/${endpoint}`,
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(body, 'utf8')
    },
  }
  let status = 0
  let text = ''
  const res = {
    writeHead(code) {
      status = code
    },
    end(chunk) {
      text = chunk ?? ''
    },
    destroy() {},
  }
  await route.handler(req, res)
  if (status !== 200) throw new Error(`channel ${endpoint} -> HTTP ${status}`)
  return JSON.parse(text).result
}

async function answerPick(host, choice) {
  await channel(host, 'pending', {})
  const pick = await until(
    async () => (await channel(host, 'pending', {})).requests[0],
    3000,
    'pending pick',
  )
  const chosen = await channel(host, 'choose', { requestId: pick.id, choice })
  assert.equal(chosen.ok, true, `choose rejected: ${JSON.stringify(chosen)}`)
  return pick
}

/** An origin agent whose `model` accessor folds like the host's: the durable selection when one exists, otherwise the creation options. `selection` stands in for a recorded `/model` choice. */
function originModel(selection) {
  return {
    current: () => selection ?? { provider: 'origin-provider', model: 'origin-model' },
    select() {},
  }
}

async function originFixture(host, label, livePreset = 'preset-a', selection) {
  const cwd = new URL(`./.smoke-prefs/${label}`, import.meta.url).pathname
  await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  await mkdir(cwd, { recursive: true })
  const id = `origin-${label}`
  host.state.followups.set(id, [])
  return {
    cwd,
    agent: {
      id,
      options: { provider: 'origin-provider', model: 'origin-model' },
      model: originModel(selection),
      session: { header: { cwd } },
      ctx: { livePreset },
      followup: (message) => host.state.followups.get(id).push(message),
    },
  }
}

/** Write the completion-marked brief and await the next spawn. */
async function completeBrief(host, originId) {
  const briefMsg = await until(
    () => host.state.followups.get(originId)?.[0],
    3000,
    'briefing followup',
  )
  const briefPath = briefMsg.content[0].text.match(/\S+handoff\.md/u)?.[0]
  if (briefPath === undefined) throw new Error('brief instruction names no file')
  const before = host.state.createdAgents.length
  await writeFile(briefPath, `# Goal\nintegration\n${COMPLETE}\n`, 'utf8')
  const created = await until(
    () => (host.state.createdAgents.length > before ? host.state.createdAgents.at(-1) : undefined),
    5000,
    'agents.create',
  )
  return { briefPath, created }
}

/** Write a retry sidecar with an already-complete brief (a lost watch). */
/** Write the completion-marked brief and await the delivery prompt instead of a fresh session. */
async function completeDeliveryBrief(host, originId) {
  const briefMsg = await until(
    () => host.state.followups.get(originId)?.[0],
    3000,
    'briefing followup',
  )
  const briefPath = briefMsg.content[0].text.match(/\S+handoff\.md/u)?.[0]
  if (briefPath === undefined) throw new Error('brief instruction names no file')
  const before = host.state.prompts.length
  await writeFile(briefPath, `# Goal\ndelivery\n${COMPLETE}\n`, 'utf8')
  const prompt = await until(
    () => (host.state.prompts.length > before ? host.state.prompts.at(-1) : undefined),
    5000,
    'delivery prompt',
  )
  return { briefPath, prompt }
}

async function writeSidecar(
  cwd,
  {
    task = 'retry task',
    originSession = 'origin-sidecar',
    choice = { kind: 'inherit' },
    preset = { kind: 'inherit' },
    team = false,
    goal = false,
    delivery,
    workspaceCreated,
    createWorkspace,
  } = {},
) {
  const dir = `${cwd}/.dsh/handoff`
  await mkdir(dir, { recursive: true })
  const briefPath = `${dir}/20260102-000000-handoff.md`
  const metaPath = `${dir}/20260102-000000-handoff.meta.json`
  await writeFile(briefPath, `# Goal\nsidecar\n${COMPLETE}\n`, 'utf8')
  await writeFile(
    metaPath,
    `${JSON.stringify(
      {
        version: 1,
        task,
        originSession,
        target: { path: cwd, title: 'sidecar' },
        choice,
        preset,
        createdAt: Date.now(),
        ...(team ? { team: true } : {}),
        ...(goal ? { goal: true } : {}),
        ...(delivery === undefined ? {} : { delivery }),
        ...(workspaceCreated === undefined ? {} : { workspaceCreated }),
        ...(createWorkspace === undefined ? {} : { createWorkspace }),
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  return { briefPath, metaPath }
}

const prefRows = (host) => [
  ...(host.state.domains.get('handoff')?.tables.get('preferences')?.values() ?? []),
]
const pref = (host) => prefRows(host)[0]
/** Wait for the post-spawn preference write (it lands just after agents.create). */
const waitPref = (host, predicate, what) =>
  until(
    () => {
      const row = pref(host)
      return row !== undefined && predicate(row) ? row : undefined
    },
    3000,
    what,
  )
const metaFor = async (briefPath) =>
  JSON.parse(await readFile(briefPath.replace(/\.md$/u, '.meta.json'), 'utf8'))

async function handoff(host, agent, rawInput) {
  const command = host.state.commandDefs.get('handoff')
  if (command === undefined) throw new Error('handoff command not registered')
  return command.handler({ rawInput, agent, signal: null })
}

test('a successful handoff remembers its model and the next card starts there', async () => {
  const domains = new Map()
  const presets = makePresets()
  const { host } = await boot({ domains, presets })
  try {
    const first = await originFixture(host, 'first')
    await channel(host, 'pending', {})
    const pendingFirst = handoff(host, first.agent, 'first task')
    const pick = await answerPick(host, {
      kind: 'model',
      provider: 'prov',
      model: 'reasoner',
      reasoningEffort: 'low',
      preset: { kind: 'inherit' },
    })
    assert.equal(pick.preset?.inherited, 'preset-a')
    assert.equal(pick.preset?.default?.kind, 'inherit')
    assert.deepEqual(pick.defaultChoice, { kind: 'inherit' }, 'the first handoff inherits')

    const started = await pendingFirst
    assert.equal(started.kind, 'success', JSON.stringify(started))
    const { briefPath, created } = await completeBrief(host, 'origin-first')
    assert.equal(created.meta.agentPreset, 'preset-a', 'inherit mounts the origin preset')
    const remembered = await waitPref(
      host,
      (row) => row.choice.kind === 'model' && row.choice.model === 'reasoner',
      'remembered model',
    )
    assert.equal(remembered.choice.reasoningEffort, 'low')
    assert.equal((await metaFor(briefPath)).preset.kind, 'inherit')

    const second = await originFixture(host, 'second')
    await channel(host, 'pending', {})
    const pendingSecond = handoff(host, second.agent, 'second task')
    const nextPick = await answerPick(host, { kind: 'default', preset: { kind: 'inherit' } })
    assert.deepEqual(nextPick.defaultChoice, {
      kind: 'model',
      provider: 'prov',
      model: 'reasoner',
      reasoningEffort: 'low',
    })
    assert.equal(nextPick.defaultChoiceIssue, undefined)
    const secondStarted = await pendingSecond
    assert.equal(secondStarted.kind, 'success', JSON.stringify(secondStarted))
    await completeBrief(host, 'origin-second')
    await waitPref(host, (row) => row.choice.kind === 'default', 'accepted default preference')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('--model never overwrites the remembered default; a restart keeps it', async () => {
  const domains = new Map()
  const presets = makePresets()
  {
    const { host } = await boot({ domains, presets })
    const first = await originFixture(host, 'remember')
    await channel(host, 'pending', {})
    const pendingFirst = handoff(host, first.agent, 'remember task')
    await answerPick(host, {
      kind: 'model',
      provider: 'prov',
      model: 'reasoner',
      reasoningEffort: 'low',
      preset: { kind: 'inherit' },
    })
    assert.equal((await pendingFirst).kind, 'success')
    await completeBrief(host, 'origin-remember')
    await waitPref(host, (row) => row.choice.model === 'reasoner', 'remembered model')

    const flagged = await originFixture(host, 'flag-model')
    const pendingFlag = handoff(host, flagged.agent, '--model prov/simple flag task')
    const answer = await pendingFlag
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    assert.ok(answer.text.includes('prov/simple'), answer.text)
    await completeBrief(host, 'origin-flag-model')
    assert.equal(pref(host).choice.model, 'reasoner', 'a --model override writes no preference')
  }
  {
    const { host } = await boot({ confirm: false, domains, presets })
    const origin = await originFixture(host, 'restart')
    const answer = await handoff(host, origin.agent, 'restart task')
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    const { created } = await completeBrief(host, 'origin-restart')
    assert.deepEqual(created.agentOptions, {
      provider: 'prov',
      model: 'reasoner',
      reasoningEffort: 'low',
    })
    assert.equal(created.meta.agentPreset, 'preset-a')
  }
  await rm(new URL('./.smoke-prefs', import.meta.url), {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })
})

test('a stale remembered route is reported and cannot be spawned silently', async () => {
  const domains = new Map()
  const presets = makePresets()
  const withRetired = {
    ...CATALOG,
    groups: [
      {
        id: 'prov',
        name: 'Provider',
        models: [...CATALOG.groups[0].models, { id: 'retired', name: 'Retired' }],
      },
    ],
  }
  {
    const { host } = await boot({ domains, presets, catalog: withRetired })
    const origin = await originFixture(host, 'remember-stale')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'remember stale task')
    await answerPick(host, {
      kind: 'model',
      provider: 'prov',
      model: 'retired',
      reasoningEffort: 'low',
      preset: { kind: 'inherit' },
    })
    assert.equal((await pending).kind, 'success')
    await completeBrief(host, 'origin-remember-stale')
    await waitPref(host, (row) => row.choice.model === 'retired', 'remembered retired model')
  }
  {
    const { host } = await boot({ domains, presets })
    const origin = await originFixture(host, 'stale')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'stale task')
    const pick = await until(
      async () => (await channel(host, 'pending', {})).requests[0],
      3000,
      'pending pick',
    )
    assert.match(pick.defaultChoiceIssue ?? '', /retired/u)
    const chosen = await channel(host, 'choose', {
      requestId: pick.id,
      choice: {
        kind: 'model',
        provider: 'prov',
        model: 'retired',
        reasoningEffort: 'low',
        preset: { kind: 'inherit' },
      },
    })
    assert.equal(chosen.ok, true)
    const answer = await pending
    assert.equal(answer.kind, 'error', JSON.stringify(answer))
    assert.match(answer.text, /不可用/u)
    assert.equal(host.state.followups.get('origin-stale').length, 0, 'no briefing turn was queued')
  }

  const withUltra = {
    ...CATALOG,
    groups: [
      {
        id: 'prov',
        name: 'Provider',
        models: [
          {
            id: 'reasoner',
            name: 'Reasoner',
            reasoning: {
              efforts: [
                { id: 'low', name: 'Low' },
                { id: 'high', name: 'High' },
                { id: 'ultra', name: 'Ultra' },
              ],
              defaultEffort: 'low',
            },
          },
          { id: 'simple', name: 'Simple' },
        ],
      },
    ],
  }
  {
    const { host } = await boot({ domains, presets, catalog: withUltra })
    const origin = await originFixture(host, 'remember-ultra')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'remember ultra task')
    await answerPick(host, {
      kind: 'model',
      provider: 'prov',
      model: 'reasoner',
      reasoningEffort: 'ultra',
      preset: { kind: 'inherit' },
    })
    assert.equal((await pending).kind, 'success')
    await completeBrief(host, 'origin-remember-ultra')
    await waitPref(host, (row) => row.choice.reasoningEffort === 'ultra', 'remembered ultra effort')
  }
  {
    const { host } = await boot({ domains, presets })
    const origin = await originFixture(host, 'stale-effort')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'stale effort task')
    const pick = await until(
      async () => (await channel(host, 'pending', {})).requests[0],
      3000,
      'pending pick',
    )
    assert.match(pick.defaultChoiceIssue ?? '', /思考强度/u)
    await answerPick(host, { kind: 'inherit', preset: { kind: 'inherit' } })
    const answer = await pending
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    const { created } = await completeBrief(host, 'origin-stale-effort')
    assert.deepEqual(created.agentOptions, { provider: 'origin-provider', model: 'origin-model' })
  }
  await rm(new URL('./.smoke-prefs', import.meta.url), {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })
})

test('an inherited route follows the origin durable selection, not its creation options', async () => {
  const presets = makePresets()
  const { host } = await boot({ domains: new Map(), presets })
  try {
    const origin = await originFixture(host, 'durable-selection', 'preset-a', {
      provider: 'switched-provider',
      model: 'switched-model',
      reasoningEffort: 'high',
    })
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'switched model task')
    await answerPick(host, { kind: 'inherit', preset: { kind: 'inherit' } })
    assert.equal((await pending).kind, 'success')
    const { created } = await completeBrief(host, 'origin-durable-selection')
    assert.deepEqual(created.agentOptions, {
      provider: 'switched-provider',
      model: 'switched-model',
      reasoningEffort: 'high',
    })
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('preset and model stay independent: default model keeps the origin preset; an explicit preset mounts', async () => {
  const domains = new Map()
  const presets = makePresets()
  const { host } = await boot({ domains, presets })
  try {
    const globalDefault = await originFixture(host, 'global-default')
    await channel(host, 'pending', {})
    const pendingDefault = handoff(host, globalDefault.agent, 'global default brain')
    await answerPick(host, { kind: 'default', preset: { kind: 'inherit' } })
    assert.equal((await pendingDefault).kind, 'success')
    const first = await completeBrief(host, 'origin-global-default')
    assert.equal(
      first.created.meta.agentPreset,
      'preset-a',
      'a global-default model must not switch the preset',
    )
    assert.equal(first.created.agentOptions.provider, 'prov')
    assert.equal(first.created.agentOptions.model, 'reasoner')

    const explicit = await originFixture(host, 'explicit-preset')
    await channel(host, 'pending', {})
    const pendingExplicit = handoff(host, explicit.agent, 'executor preset task')
    const pick = await answerPick(host, {
      kind: 'model',
      provider: 'prov',
      model: 'simple',
      preset: { kind: 'preset', id: 'preset-b' },
    })
    assert.equal(pick.preset?.default?.kind, 'inherit')
    assert.equal((await pendingExplicit).kind, 'success')
    const second = await completeBrief(host, 'origin-explicit-preset')
    assert.equal(second.created.meta.agentPreset, 'preset-b')
    assert.deepEqual(second.created.agentOptions, { provider: 'prov', model: 'simple' })
    assert.ok(presets.mounts.includes('preset-b'), `mounts: ${JSON.stringify(presets.mounts)}`)
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a broken preset fails visibly instead of composing a preset-less session', async () => {
  const domains = new Map()
  const presets = makePresets()
  {
    const { host } = await boot({ domains, presets })
    const origin = await originFixture(host, 'broken-explicit')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'broken preset task')
    await answerPick(host, { kind: 'inherit', preset: { kind: 'preset', id: 'preset-broken' } })
    const answer = await pending
    assert.equal(answer.kind, 'error', JSON.stringify(answer))
    assert.match(answer.text, /不可用/u)
    assert.equal(host.state.createdAgents.length, 0, 'no session was created')
    assert.equal(host.state.followups.get('origin-broken-explicit').length, 0)
  }
  {
    const { host } = await boot({ domains, presets })
    const origin = await originFixture(host, 'broken-inherited', 'preset-broken')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'inherit broken task')
    const pick = await until(
      async () => (await channel(host, 'pending', {})).requests[0],
      3000,
      'pending pick',
    )
    assert.match(pick.preset?.defaultIssue ?? '', /不可用/u)
    assert.equal(pick.preset?.inherited, 'preset-broken')
    await answerPick(host, { kind: 'inherit', preset: { kind: 'preset', id: 'preset-b' } })
    const answer = await pending
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    const { created } = await completeBrief(host, 'origin-broken-inherited')
    assert.equal(created.meta.agentPreset, 'preset-b')
  }
  {
    const { host } = await boot({ confirm: false, domains, presets })
    const origin = await originFixture(host, 'broken-confirm-false', 'preset-broken')
    const answer = await handoff(host, origin.agent, 'no dialog task')
    assert.equal(answer.kind, 'error', JSON.stringify(answer))
    assert.match(answer.text, /不可用/u)
    assert.equal(host.state.followups.get('origin-broken-confirm-false').length, 0)
  }
  await rm(new URL('./.smoke-prefs', import.meta.url), {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })
})

test('a failed preference write only costs the memory, never the handoff', async () => {
  const domains = new Map()
  const presets = makePresets()
  const { host } = await boot({ domains, presets, putFails: true })
  try {
    const origin = await originFixture(host, 'write-fails')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'write failure task')
    await answerPick(host, {
      kind: 'model',
      provider: 'prov',
      model: 'simple',
      preset: { kind: 'inherit' },
    })
    const answer = await pending
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    const { created } = await completeBrief(host, 'origin-write-fails')
    assert.equal(created.meta.agentPreset, 'preset-a', 'the session itself still exists')
    const notices = await until(
      () => {
        const list = host.state.followups.get('origin-write-fails') ?? []
        return list.some((message) =>
          String(message.content?.[0]?.text ?? '').includes('本次选择未记住'),
        )
          ? list
          : undefined
      },
      3000,
      'visible write-failure notice',
    )
    assert.ok(notices.length >= 2, 'the briefing turn plus the notice')
    assert.equal(prefRows(host).length, 0, 'nothing was persisted')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('without effort metadata the remembered effort is left to the first request, not misjudged', async () => {
  const domains = new Map()
  const presets = makePresets()
  const llm = {
    async listProviders() {
      return [{ id: 'prov', name: 'Provider' }]
    },
    async listModels() {
      return [{ provider: 'prov', id: 'reasoner', name: 'Reasoner' }]
    },
  }
  const { host } = await boot({ domains, presets, withSessionController: false, llm })
  try {
    const first = await originFixture(host, 'llm-only-first')
    await channel(host, 'pending', {})
    const pendingFirst = handoff(host, first.agent, 'llm only task')
    await answerPick(host, {
      kind: 'model',
      provider: 'prov',
      model: 'reasoner',
      reasoningEffort: 'ultra',
      preset: { kind: 'inherit' },
    })
    assert.equal((await pendingFirst).kind, 'success')
    await completeBrief(host, 'origin-llm-only-first')
    await waitPref(host, (row) => row.choice.reasoningEffort === 'ultra', 'remembered effort')

    const second = await originFixture(host, 'llm-only-second')
    await channel(host, 'pending', {})
    const pendingSecond = handoff(host, second.agent, 'llm only second')
    const pick = await until(
      async () => (await channel(host, 'pending', {})).requests[0],
      3000,
      'pending pick',
    )
    assert.equal(
      pick.defaultChoiceIssue,
      undefined,
      'no adapter metadata means the effort is unknown, not unsupported',
    )
    await answerPick(host, { kind: 'inherit', preset: { kind: 'inherit' } })
    assert.equal((await pendingSecond).kind, 'success')
    await completeBrief(host, 'origin-llm-only-second')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('the question-card fallback starts from the remembered model and asks for a preset reselect', async () => {
  const domains = new Map()
  const presets = makePresets()
  {
    const questions = makeQuestions()
    const { host } = await boot({ domains, presets, withChannel: false, userQuestions: questions })
    const first = await originFixture(host, 'card-first')
    questions.answers.push({ answers: [{ id: 'model', selected: ['Reasoner'] }] })
    const pending = handoff(host, first.agent, 'card task')
    assert.equal((await pending).kind, 'success')
    await completeBrief(host, 'origin-card-first')
    await waitPref(host, (row) => row.choice.model === 'reasoner', 'remembered card model')

    const second = await originFixture(host, 'card-second')
    questions.answers.push({ answers: [{ id: 'model', selected: ['上次使用的模型'] }] })
    const pendingSecond = handoff(host, second.agent, 'card second task')
    const answer = await pendingSecond
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    const { created } = await completeBrief(host, 'origin-card-second')
    assert.deepEqual(created.agentOptions, { provider: 'prov', model: 'reasoner' })
    const lastCard = questions.seen.at(-1)
    assert.equal(lastCard.questions[0].options[0].label, '上次使用的模型')
  }
  {
    const questions = makeQuestions()
    const { host } = await boot({
      domains,
      presets,
      withChannel: false,
      userQuestions: questions,
      catalog: {
        ...CATALOG,
        groups: [{ id: 'prov', name: 'Provider', models: [{ id: 'simple', name: 'Simple' }] }],
      },
    })
    const origin = await originFixture(host, 'card-stale')
    questions.answers.push({ answers: [{ id: 'model', selected: ['继承当前会话'] }] })
    const pending = handoff(host, origin.agent, 'card stale task')
    assert.equal((await pending).kind, 'success')
    const card = questions.seen[0].questions[0]
    assert.match(card.detail ?? '', /reasoner/u)
    assert.ok(!card.options.some((option) => option.label === '上次使用的模型'))
    await completeBrief(host, 'origin-card-stale')
  }
  {
    const questions = makeQuestions()
    const { host } = await boot({ domains, presets, withChannel: false, userQuestions: questions })
    const origin = await originFixture(host, 'card-preset', 'preset-broken')
    questions.answers.push(
      { answers: [{ id: 'model', selected: ['上次使用的模型'] }] },
      { answers: [{ id: 'preset', selected: ['Preset B'] }] },
    )
    const pending = handoff(host, origin.agent, 'card preset task')
    const answer = await pending
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    assert.match(questions.seen[1].questions[0].detail ?? '', /不可用/u)
    const { created } = await completeBrief(host, 'origin-card-preset')
    assert.equal(created.meta.agentPreset, 'preset-b')
  }
  await rm(new URL('./.smoke-prefs', import.meta.url), {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })
})

test('a browser card timeout uses the retry default but never remembers it', async () => {
  const domains = new Map()
  const presets = makePresets()
  {
    const { host } = await boot({ domains, presets })
    const origin = await originFixture(host, 'timeout-seed')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'seed preference')
    await answerPick(host, {
      kind: 'model',
      provider: 'prov',
      model: 'reasoner',
      reasoningEffort: 'low',
      preset: { kind: 'inherit' },
    })
    assert.equal((await pending).kind, 'success')
    await completeBrief(host, 'origin-timeout-seed')
    await waitPref(host, (row) => row.choice.model === 'reasoner', 'seeded preference')
  }
  {
    const realSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms >= 5000 ? 100 : ms, ...args)
    try {
      const { host } = await boot({ domains, presets, pickTimeoutMs: 5000 })
      const origin = await originFixture(host, 'timeout-retry')
      const { metaPath } = await writeSidecar(origin.cwd, {
        task: 'timeout retry',
        originSession: 'origin-timeout-retry',
        choice: { kind: 'model', provider: 'prov', model: 'simple' },
      })
      await channel(host, 'pending', {})
      const answer = await handoff(host, origin.agent, '')
      assert.equal(answer.kind, 'success', JSON.stringify(answer))
      const created = await until(
        () => host.state.createdAgents.at(-1),
        3000,
        'timeout fallback spawn',
      )
      assert.equal(created.agentOptions.model, 'simple', 'the retry default still runs')
      await until(
        async () => JSON.parse(await readFile(metaPath, 'utf8')).spawnedAt !== undefined,
        3000,
        'spawned meta',
      )
      assert.equal(
        pref(host).choice.model,
        'reasoner',
        'an unanswered card must not overwrite the preference',
      )
      assert.equal(pref(host).choice.reasoningEffort, 'low')
    } finally {
      globalThis.setTimeout = realSetTimeout
    }
  }
  await rm(new URL('./.smoke-prefs', import.meta.url), {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })
})

test('an unanswered question card uses its default but never remembers it', async () => {
  const domains = new Map()
  const presets = makePresets()
  {
    const { host } = await boot({ domains, presets })
    const origin = await originFixture(host, 'card-timeout-seed')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'seed card preference')
    await answerPick(host, {
      kind: 'model',
      provider: 'prov',
      model: 'reasoner',
      reasoningEffort: 'low',
      preset: { kind: 'inherit' },
    })
    assert.equal((await pending).kind, 'success')
    await completeBrief(host, 'origin-card-timeout-seed')
    await waitPref(host, (row) => row.choice.model === 'reasoner', 'seeded card preference')
  }
  {
    const realSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = (fn, ms, ...args) =>
      realSetTimeout(fn, ms >= 60_000 ? 100 : ms, ...args)
    try {
      const never = { ask: () => new Promise(() => {}) }
      const { host } = await boot({ domains, presets, withChannel: false, userQuestions: never })
      const origin = await originFixture(host, 'card-timeout')
      const { metaPath } = await writeSidecar(origin.cwd, {
        task: 'card timeout',
        originSession: 'origin-card-timeout',
        choice: { kind: 'model', provider: 'prov', model: 'simple' },
      })
      const answer = await handoff(host, origin.agent, '')
      assert.equal(answer.kind, 'success', JSON.stringify(answer))
      const created = await until(() => host.state.createdAgents.at(-1), 3000, 'card timeout spawn')
      assert.equal(created.agentOptions.model, 'simple', 'the retry default still runs')
      await until(
        async () => JSON.parse(await readFile(metaPath, 'utf8')).spawnedAt !== undefined,
        3000,
        'spawned meta',
      )
      assert.equal(
        pref(host).choice.model,
        'reasoner',
        'an unanswered card must not overwrite the preference',
      )
    } finally {
      globalThis.setTimeout = realSetTimeout
    }
  }
  await rm(new URL('./.smoke-prefs', import.meta.url), {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })
})

test('a restricted target preset takes the disallowed default over and binds its own model', async () => {
  const domains = new Map()
  const presets = makePresets()
  const { root, host } = await boot({ domains, presets })
  root.provide('presetKit', {
    policyFor(id) {
      if (id === 'preset-a') return { features: { handoffDefaultPreset: 'preset-b' } }
      if (id === 'preset-b') return { models: { allowProviders: ['allowed-provider'] } }
      return undefined
    },
    checkModel(id, route) {
      return id === 'preset-b' && route.provider === 'allowed-provider'
        ? { allowed: true }
        : { allowed: false, reason: `Preset ${id} disallows ${route.provider}` }
    },
  })
  host.state.bindModel = () => ({ provider: 'allowed-provider', model: 'target-model' })
  try {
    const origin = await originFixture(host, 'preset-policy-default')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'preset policy default')
    const pick = await until(
      async () => (await channel(host, 'pending', {})).requests[0],
      3000,
      'preset policy pick',
    )
    assert.deepEqual(pick.preset.default, { kind: 'preset', id: 'preset-b' })
    assert.deepEqual(pick.defaultChoice, { kind: 'preset' }, 'the restricted preset decides')
    assert.equal(pick.defaultChoiceIssue, undefined)
    await answerPick(host, {
      kind: 'preset',
      preset: { kind: 'preset', id: 'preset-b' },
    })
    assert.equal((await pending).kind, 'success')
    const { created } = await completeBrief(host, 'origin-preset-policy-default')
    assert.equal(created.meta.agentPreset, 'preset-b')
    assert.equal(created.agentOptions, undefined, 'the preset owns the route, not the handoff')
    assert.deepEqual(host.state.modelSelections.get(String(created.sessionId)), {
      provider: 'allowed-provider',
      model: 'target-model',
    })
    assert.deepEqual(host.state.disposed, [], 'a bound route keeps the session')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }

  const denied = await boot({ domains: new Map(), presets })
  denied.root.provide('presetKit', {
    policyFor: () => ({ models: { allowProviders: ['allowed-provider'] } }),
    checkModel: (id, route) => ({
      allowed: route.provider === 'allowed-provider',
      reason: `Preset ${id} disallows ${route.provider}`,
    }),
  })
  const origin = await originFixture(denied.host, 'preset-policy-denied')
  const answer = await handoff(denied.host, origin.agent, '--model prov/reasoner deny task')
  assert.equal(answer.kind, 'error', JSON.stringify(answer))
  assert.match(answer.text, /disallows prov/u)
  assert.equal(
    denied.host.state.createdAgents.length,
    0,
    'an explicit --model route still fails before Agent creation',
  )
  await rm(new URL('./.smoke-prefs', import.meta.url), {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })
})

test('a remembered exclusive route is chained away instead of blocking the target', async () => {
  const domains = new Map()
  const presets = makePresets({ rows: [...PRESET_ROWS, { id: 'acp' }, { id: 'personal' }] })
  const presetKit = {
    policyFor: () => undefined,
    snapshot: () => ({ exclusiveProviders: { 'acp-antigravity': ['acp'] } }),
    checkModel: (id, route) =>
      route.provider === 'acp-antigravity' && id !== 'acp'
        ? { allowed: false, reason: 'Provider "acp-antigravity" is exclusive to presets: acp' }
        : { allowed: true },
  }
  {
    const { root, host } = await boot({ domains, presets })
    root.provide('presetKit', presetKit)
    const seed = await originFixture(host, 'exclusive-remember')
    await channel(host, 'pending', {})
    const seedPending = handoff(host, seed.agent, 'seed exclusive route')
    await answerPick(host, {
      kind: 'model',
      provider: 'acp-antigravity',
      model: 'gemini-4-neon',
      preset: { kind: 'preset', id: 'acp' },
    })
    assert.equal((await seedPending).kind, 'success')
    await completeBrief(host, 'origin-exclusive-remember')
    await waitPref(
      host,
      (row) => row.choice.provider === 'acp-antigravity',
      'remembered exclusive route',
    )
  }
  {
    const { root, host } = await boot({ confirm: false, domains, presets })
    root.provide('presetKit', presetKit)
    const next = await originFixture(host, 'exclusive-next', 'personal', {
      provider: 'acp-antigravity',
      model: 'gemini-4-neon',
    })
    const answer = await handoff(host, next.agent, 'plain task after exclusive')
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    const { created } = await completeBrief(host, 'origin-exclusive-next')
    assert.equal(created.agentOptions.provider, 'prov', 'the deployment default takes over')
  }
  await rm(new URL('./.smoke-prefs', import.meta.url), {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })
})

test('the chain ends at the first allowed catalog route when no default survives', async () => {
  const presets = makePresets({ rows: [...PRESET_ROWS, { id: 'acp' }, { id: 'personal' }] })
  const { root, host } = await boot({
    confirm: false,
    domains: new Map(),
    presets,
    defaultSelection: { provider: 'acp-antigravity', model: 'gemini-4-neon' },
    catalog: {
      default: { provider: 'acp-antigravity', model: 'gemini-4-neon' },
      routableProviders: ['prov', 'acp-antigravity'],
      groups: [
        {
          id: 'acp-antigravity',
          name: 'Antigravity',
          models: [{ id: 'gemini-4-neon', name: 'Gemini Neon' }],
        },
        { id: 'prov', name: 'Provider', models: [{ id: 'reasoner', name: 'Reasoner' }] },
      ],
      failures: [],
    },
  })
  root.provide('presetKit', {
    policyFor: () => undefined,
    snapshot: () => ({ exclusiveProviders: { 'acp-antigravity': ['acp'] } }),
    checkModel: (id, route) =>
      route.provider === 'acp-antigravity' && id !== 'acp'
        ? { allowed: false, reason: 'Provider "acp-antigravity" is exclusive to presets: acp' }
        : { allowed: true },
  })
  try {
    const origin = await originFixture(host, 'catalog-tail', 'personal', {
      provider: 'acp-antigravity',
      model: 'gemini-4-neon',
    })
    const answer = await handoff(host, origin.agent, 'catalog tail task')
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    const { created } = await completeBrief(host, 'origin-catalog-tail')
    assert.equal(created.agentOptions.provider, 'prov')
    assert.equal(created.agentOptions.model, 'reasoner')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('an explicit sidecar preset fails visibly when the registry is missing or unreadable', async () => {
  const choice = { kind: 'inherit' }
  const preset = { kind: 'preset', id: 'preset-b' }
  for (const label of ['missing', 'unreadable']) {
    const presets =
      label === 'missing'
        ? undefined
        : {
            ...makePresets(),
            async list() {
              throw new Error('roster unavailable (test)')
            },
          }
    const { host } = await boot({ domains: new Map(), presets, withChannel: false })
    const origin = await originFixture(host, `no-registry-${label}`)
    const { metaPath } = await writeSidecar(origin.cwd, {
      task: `no registry ${label}`,
      originSession: `origin-no-registry-${label}`,
      choice,
      preset,
    })
    const answer = await handoff(host, origin.agent, '')
    assert.equal(answer.kind, 'error', JSON.stringify(answer))
    assert.match(answer.text, /preset-b/u)
    assert.match(answer.text, /预设注册表/u)
    assert.equal(host.state.createdAgents.length, 0, 'no preset-less session was created')
    assert.equal(
      host.state.followups.get(`origin-no-registry-${label}`).length,
      0,
      'no briefing turn was queued',
    )
    const meta = JSON.parse(await readFile(metaPath, 'utf8'))
    assert.equal(meta.spawnedAt, undefined, 'the record stays retryable')
    assert.deepEqual(meta.preset, preset, 'the explicit preset intent is preserved')
  }
  await rm(new URL('./.smoke-prefs', import.meta.url), {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })
})

test('an omitted preset field keeps the retry sidecar intent', async () => {
  const domains = new Map()
  const presets = makePresets()
  const { host } = await boot({ domains, presets })
  try {
    const origin = await originFixture(host, 'wire-preset')
    const { metaPath } = await writeSidecar(origin.cwd, {
      task: 'wire preset',
      originSession: 'origin-wire-preset',
      choice: { kind: 'inherit' },
      preset: { kind: 'preset', id: 'preset-b' },
    })
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, '')
    const pick = await until(
      async () => (await channel(host, 'pending', {})).requests[0],
      3000,
      'pending pick',
    )
    assert.deepEqual(pick.preset?.default, { kind: 'preset', id: 'preset-b' })
    const chosen = await channel(host, 'choose', {
      requestId: pick.id,
      choice: { kind: 'inherit' },
    })
    assert.equal(chosen.ok, true)
    const answer = await pending
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    const created = await until(() => host.state.createdAgents.at(-1), 3000, 'spawn')
    assert.equal(created.meta.agentPreset, 'preset-b')
    const meta = JSON.parse(await readFile(metaPath, 'utf8'))
    assert.deepEqual(
      meta.preset,
      { kind: 'preset', id: 'preset-b' },
      'the record keeps the explicit intent',
    )
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a sidecar written before presets existed still retries and inherits the origin preset', async () => {
  const domains = new Map()
  const presets = makePresets()
  const { host } = await boot({ domains, presets })
  try {
    const origin = await originFixture(host, 'legacy', 'preset-a')
    const dir = `${origin.cwd}/.dsh/handoff`
    await mkdir(dir, { recursive: true })
    const briefPath = `${dir}/20260101-000000-handoff.md`
    await writeFile(briefPath, `# Goal\nlegacy\n${COMPLETE}\n`, 'utf8')
    await writeFile(
      `${dir}/20260101-000000-handoff.meta.json`,
      `${JSON.stringify(
        {
          version: 1,
          task: 'legacy task',
          originSession: 'origin-legacy',
          target: { path: origin.cwd, title: 'legacy' },
          choice: { kind: 'inherit' },
          createdAt: Date.now(),
        },
        null,
        2,
      )}\n`,
      'utf8',
    )

    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, '')
    const pick = await until(
      async () => (await channel(host, 'pending', {})).requests[0],
      3000,
      'pending pick',
    )
    assert.equal(pick.preset?.default?.kind, 'inherit', 'an old sidecar has no preset intent')
    await answerPick(host, { kind: 'inherit', preset: { kind: 'inherit' } })
    const answer = await pending
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    const created = await until(() => host.state.createdAgents.at(-1), 3000, 'resumed spawn')
    assert.equal(created.meta.agentPreset, 'preset-a')
    const meta = await until(
      async () => {
        try {
          return await metaFor(briefPath)
        } catch {
          return undefined
        }
      },
      3000,
      'rewritten meta',
    )
    assert.deepEqual(meta.preset, { kind: 'inherit' })
    assert.equal(typeof meta.spawnedAt, 'number')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('the card opens agent team and a goal before the first prompt', async () => {
  const domains = new Map()
  const presets = makePresets()
  const { host } = await boot({ domains, presets, agency: 'ok' })
  try {
    const origin = await originFixture(host, 'agency-on')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'team task')
    const pick = await answerPick(host, {
      kind: 'model',
      provider: 'prov',
      model: 'reasoner',
      reasoningEffort: 'low',
      preset: { kind: 'inherit' },
      team: true,
      goal: true,
    })
    assert.deepEqual(pick.agency, { team: true, goal: true })
    const started = await pending
    assert.equal(started.kind, 'success', JSON.stringify(started))
    assert.ok(started.text.includes('Agent team'), started.text)
    assert.ok(started.text.includes('Goal'), started.text)

    const { created } = await completeBrief(host, 'origin-agency-on')
    const sessionId = String(created.sessionId)
    const calls = await until(
      () => (host.state.agency.length >= 2 ? host.state.agency : undefined),
      3000,
      'agency calls',
    )
    const teamCall = calls.find((call) => call.kind === 'team')
    const goalCall = calls.find((call) => call.kind === 'goal')
    assert.equal(teamCall.enabled, true)
    assert.equal(String(teamCall.agent.id), sessionId)
    assert.equal(teamCall.followups, 0, 'team switches on before the first prompt')
    assert.deepEqual(goalCall.request, { objective: 'team task' })
    assert.equal(String(goalCall.agent.id), sessionId)
    assert.equal(goalCall.followups, 0, 'the goal exists before the first prompt')
    assert.equal(host.state.followups.get(sessionId).length, 1, 'exactly the bootstrap prompt')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('agency flags on a composition without the services keep the handoff and say so', async () => {
  const presets = makePresets()
  const { host } = await boot({ domains: new Map(), presets })
  try {
    const origin = await originFixture(host, 'agency-missing')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'plain task')
    const pick = await answerPick(host, {
      kind: 'inherit',
      preset: { kind: 'inherit' },
      team: true,
      goal: true,
    })
    assert.equal(pick.agency, undefined, 'no services, no rows advertised')
    const started = await pending
    assert.equal(started.kind, 'success', JSON.stringify(started))
    const { created } = await completeBrief(host, 'origin-agency-missing')
    const text = await until(
      () => {
        const notices = host.state.followups.get('origin-agency-missing') ?? []
        const joined = notices.map((message) => message.content[0].text).join('\n')
        return joined.includes('Agent team') ? joined : undefined
      },
      3000,
      'agency degradation notices',
    )
    assert.ok(text.includes('Agent team'), text)
    assert.ok(text.includes('Goal'), text)
    assert.equal(host.state.agency.length, 0)
    assert.equal(host.state.followups.get(String(created.sessionId)).length, 1)
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a rejected team switch costs a notice, not the handoff', async () => {
  const presets = makePresets()
  const { host } = await boot({ domains: new Map(), presets, agency: 'reject-team' })
  try {
    const origin = await originFixture(host, 'agency-reject')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'reject task')
    await answerPick(host, { kind: 'inherit', preset: { kind: 'inherit' }, team: true })
    const started = await pending
    assert.equal(started.kind, 'success', JSON.stringify(started))
    await completeBrief(host, 'origin-agency-reject')
    const text = await until(
      () => {
        const notices = host.state.followups.get('origin-agency-reject') ?? []
        const joined = notices.map((message) => message.content[0].text).join('\n')
        return joined.includes('交接继续') ? joined : undefined
      },
      3000,
      'rejected team notice',
    )
    assert.ok(text.includes('Agent team'), text)
    assert.ok(text.includes('交接继续'), text)
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

function provideBoundPresetKit(root) {
  root.provide('presetKit', {
    policyFor: (id) =>
      id === 'preset-b' ? { models: { allowProviders: ['allowed-provider'] } } : undefined,
    checkModel: (id, route) =>
      route.provider === 'allowed-provider'
        ? { allowed: true }
        : { allowed: false, reason: `Preset ${id} disallows ${route.provider}` },
  })
}

test('a restricted preset that binds no usable model rolls the session back', async () => {
  const presets = makePresets()

  {
    const { root, host } = await boot({ confirm: false, domains: new Map(), presets })
    provideBoundPresetKit(root)
    const origin = await originFixture(host, 'bind-missing')
    const { metaPath } = await writeSidecar(origin.cwd, {
      task: 'bind missing',
      originSession: 'origin-bind-missing',
      choice: { kind: 'inherit' },
      preset: { kind: 'preset', id: 'preset-b' },
    })
    const answer = await handoff(host, origin.agent, '')
    assert.equal(answer.kind, 'error', JSON.stringify(answer))
    assert.match(answer.text, /没有为会话绑定模型/u)
    const sessionId = String(host.state.createdAgents.at(-1).sessionId)
    assert.deepEqual(host.state.disposed, [sessionId], 'the half-made session is rolled back')
    assert.equal(host.state.followups.get(sessionId).length, 0, 'no prompt reached the session')
    assert.equal(JSON.parse(await readFile(metaPath, 'utf8')).spawnedAt, undefined)
  }

  {
    const { root, host } = await boot({ confirm: false, domains: new Map(), presets })
    provideBoundPresetKit(root)
    host.state.bindModel = () => ({ provider: 'other-provider', model: 'wrong-model' })
    const origin = await originFixture(host, 'bind-wrong')
    await writeSidecar(origin.cwd, {
      task: 'bind wrong',
      originSession: 'origin-bind-wrong',
      choice: { kind: 'inherit' },
      preset: { kind: 'preset', id: 'preset-b' },
    })
    const answer = await handoff(host, origin.agent, '')
    assert.equal(answer.kind, 'error', JSON.stringify(answer))
    assert.match(answer.text, /不被策略允许/u)
    assert.deepEqual(host.state.disposed, [String(host.state.createdAgents.at(-1).sessionId)])
  }
  await rm(new URL('./.smoke-prefs', import.meta.url), {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })
})

test('a retried handoff keeps the execution shapes the card asked for', async () => {
  const presets = makePresets()
  const { host } = await boot({ domains: new Map(), presets, agency: 'ok' })
  try {
    const origin = await originFixture(host, 'agency-retry')
    await writeSidecar(origin.cwd, {
      task: 'retry agency',
      originSession: 'origin-agency-retry',
      choice: { kind: 'inherit' },
      preset: { kind: 'inherit' },
      team: true,
      goal: true,
    })
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, '')
    const pick = await until(
      async () => (await channel(host, 'pending', {})).requests[0],
      3000,
      'retry card',
    )
    assert.deepEqual(pick.agencyOn, { team: true, goal: true }, 'the card starts from the sidecar')
    await answerPick(host, { kind: 'inherit', preset: { kind: 'inherit' }, team: true, goal: true })
    const answer = await pending
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    const created = await until(() => host.state.createdAgents.at(-1), 3000, 'retry spawn')
    const calls = await until(
      () => (host.state.agency.length >= 2 ? host.state.agency : undefined),
      3000,
      'agency calls',
    )
    const teamCall = calls.find((call) => call.kind === 'team')
    const goalCall = calls.find((call) => call.kind === 'goal')
    assert.equal(teamCall.enabled, true)
    assert.equal(String(teamCall.agent.id), String(created.sessionId))
    assert.equal(String(goalCall.agent.id), String(created.sessionId))
    assert.equal(goalCall.followups, 0)
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

const SESSIONS = [
  {
    sessionId: 'target-live',
    updatedAt: 3,
    running: false,
    agentAvailable: true,
    blank: false,
    cwd: '/repo/target',
    projections: { values: { title: 'Target live session' } },
  },
  {
    sessionId: 'target-cold',
    updatedAt: 2,
    running: true,
    agentAvailable: false,
    blank: false,
    cwd: '/repo/cold',
    projections: { values: { title: 'Cold but running session' } },
  },
  {
    sessionId: 'target-child',
    updatedAt: 1,
    running: false,
    agentAvailable: true,
    blank: false,
    origin: 'subagent',
    cwd: '/repo/child',
    projections: { values: { title: 'A subagent child' } },
  },
]

test('--to hands the brief to an existing session instead of spawning one', async () => {
  const presets = makePresets()
  const { host } = await boot({ domains: new Map(), presets, sessions: SESSIONS, agency: 'ok' })
  try {
    const origin = await originFixture(host, 'deliver-live')
    const pending = handoff(host, origin.agent, '--to target-live deliver this')
    const answer = await pending
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    assert.match(answer.text, /Target live session/u)

    const { briefPath, prompt } = await completeDeliveryBrief(host, 'origin-deliver-live')
    const calls = host.state.prompts
    assert.equal(calls.length, 1)
    assert.equal(String(prompt.sessionId), 'target-live')
    assert.equal(prompt.mode, 'queue')
    assert.equal(prompt.requestId, `handoff:${briefPath.split('/').at(-1)}`)
    const text = prompt.content[0].text
    assert.ok(text.includes('[handoff] This session received a handoff brief'), text)
    assert.ok(text.includes('origin-deliver-live'), text)
    assert.ok(text.includes('# Goal'), text)
    assert.equal(host.state.createdAgents.length, 0, 'no fresh session was created')
    assert.equal(host.state.agency.length, 0, 'delivery mode touches no execution shape')
    const meta = await metaFor(briefPath)
    assert.equal(meta.delivery.sessionId, 'target-live')
    assert.equal(meta.delivery.requestId, prompt.requestId)
    const marked = await until(
      async () => {
        const current = await metaFor(briefPath)
        return current.spawnedAt === undefined ? undefined : current
      },
      3000,
      'delivery meta marked',
    )
    assert.equal(marked.delivery.sessionId, 'target-live')
    const receipt = await until(
      () => host.state.followups.get('origin-deliver-live')?.at(-1),
      3000,
      'delivery receipt',
    )
    assert.ok(receipt.content[0].text.includes('已交接给'), receipt.content[0].text)
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a stale or subagent delivery target never reaches the prompt', async () => {
  const presets = makePresets()
  const { host } = await boot({ domains: new Map(), presets, sessions: SESSIONS })
  try {
    for (const [label, sessionId] of [
      ['deleted', 'target-gone'],
      ['subagent', 'target-child'],
    ]) {
      const origin = await originFixture(host, `deliver-stale-${label}`)
      await writeSidecar(origin.cwd, {
        task: `stale ${label}`,
        originSession: `origin-deliver-stale-${label}`,
        choice: { kind: 'inherit' },
        preset: { kind: 'inherit' },
        delivery: { sessionId, requestId: 'handoff:20260102-000000-handoff.md' },
      })
      const answer = await handoff(host, origin.agent, '')
      assert.equal(answer.kind, 'error', JSON.stringify(answer))
      assert.match(answer.text, /已不在可投递列表/u)
    }
    assert.equal(host.state.prompts.length, 0, 'no prompt reached a stale target')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a retried delivery reuses the sidecar request id', async () => {
  const presets = makePresets()
  const { host } = await boot({ domains: new Map(), presets, sessions: SESSIONS })
  try {
    const origin = await originFixture(host, 'deliver-retry')
    await writeSidecar(origin.cwd, {
      task: 'deliver retry',
      originSession: 'origin-deliver-retry',
      choice: { kind: 'inherit' },
      preset: { kind: 'inherit' },
      delivery: { sessionId: 'target-live', requestId: 'handoff:stored-key' },
    })
    const answer = await handoff(host, origin.agent, '')
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    const calls = await until(
      () => (host.state.prompts.length > 0 ? host.state.prompts : undefined),
      3000,
      'retried delivery',
    )
    assert.equal(calls[0].requestId, 'handoff:stored-key', 'the sidecar key is reused')
    assert.equal(String(calls[0].sessionId), 'target-live')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('--to refuses subagent sessions and unknown targets', async () => {
  const presets = makePresets()
  const { host } = await boot({ domains: new Map(), presets, sessions: SESSIONS })
  try {
    const origin = await originFixture(host, 'deliver-refuse')
    const child = await handoff(host, origin.agent, '--to target-child no')
    assert.equal(child.kind, 'error', JSON.stringify(child))
    assert.match(child.text, /找不到可投递的会话/u)
    const missing = await handoff(host, origin.agent, '--to nope no')
    assert.equal(missing.kind, 'error', JSON.stringify(missing))
    assert.equal(host.state.prompts.length, 0)
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a delivery failure stays visible and keeps the record retryable', async () => {
  const presets = makePresets()
  const { host } = await boot({
    domains: new Map(),
    presets,
    sessions: SESSIONS,
    promptFails: true,
  })
  try {
    const origin = await originFixture(host, 'deliver-fail')
    await writeSidecar(origin.cwd, {
      task: 'deliver fail',
      originSession: 'origin-deliver-fail',
      choice: { kind: 'inherit' },
      preset: { kind: 'inherit' },
      delivery: { sessionId: 'target-live', requestId: 'handoff:20260102-000000-handoff.md' },
    })
    const answer = await handoff(host, origin.agent, '')
    assert.equal(answer.kind, 'error', JSON.stringify(answer))
    assert.match(answer.text, /投递失败/u)
    const meta = await metaFor(`${origin.cwd}/.dsh/handoff/20260102-000000-handoff.md`)
    assert.equal(meta.spawnedAt, undefined)
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('the card offers the sessions and the delivery choice skips the model rows', async () => {
  const presets = makePresets()
  const { host } = await boot({ domains: new Map(), presets, sessions: SESSIONS })
  try {
    const origin = await originFixture(host, 'deliver-card')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'deliver via card')
    const pick = await until(
      async () => (await channel(host, 'pending', {})).requests[0],
      3000,
      'delivery pick',
    )
    assert.deepEqual(
      pick.delivery.sessions.map((row) => row.id),
      ['target-live', 'target-cold'],
      'subagent sessions stay out of the roster',
    )
    assert.deepEqual(
      pick.delivery.sessions.map((row) => row.title),
      ['Target live session', 'Cold but running session'],
      'the title projection reaches the card as a plain string',
    )
    await answerPick(host, { mode: 'session', sessionId: 'target-cold' })
    const answer = await pending
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    await completeDeliveryBrief(host, 'origin-deliver-card')
    assert.equal(String(host.state.prompts[0].sessionId), 'target-cold')
    assert.equal(host.state.createdAgents.length, 0)
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('--to resolves a delivery target by a title fragment', async () => {
  const presets = makePresets()
  const { host } = await boot({ domains: new Map(), presets, sessions: SESSIONS })
  try {
    const origin = await originFixture(host, 'deliver-by-title')
    const answer = await handoff(host, origin.agent, '--to Cold deliver by title')
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    assert.match(answer.text, /Cold but running session/u)
    await completeDeliveryBrief(host, 'origin-deliver-by-title')
    assert.equal(String(host.state.prompts[0].sessionId), 'target-cold')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

const JJ_BOOKMARKS = ['main', 'dev']

test('the card offers workspace creation with the repository baselines', async () => {
  const presets = makePresets()
  const worktreeCalls = { status: { kind: 'jj', bookmarks: JJ_BOOKMARKS }, records: [] }
  const { host } = await boot({ domains: new Map(), presets, worktreeCalls })
  try {
    const origin = await originFixture(host, 'create-card')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'create through the card')
    const pick = await until(
      async () => (await channel(host, 'pending', {})).requests[0],
      3000,
      'creation pick',
    )
    assert.deepEqual(
      pick.workspaceCreate.baselines.map((row) => row.from),
      ['@-', '@', 'main', 'dev'],
      'committed and working baselines lead, then every bookmark',
    )
    await answerPick(host, {
      kind: 'inherit',
      preset: { kind: 'inherit' },
      createWorkspace: { name: 'ws-1', from: 'main' },
    })
    assert.equal((await pending).kind, 'success')
    await completeBrief(host, 'origin-create-card')
    const detached = worktreeCalls.records.find((row) => row.kind === 'detached')
    assert.equal(detached.request.name, 'ws-1')
    assert.equal(detached.request.from, 'main')
    assert.equal(String(detached.request.sessionId), 'origin-create-card')
    assert.equal(
      worktreeCalls.records.some((row) => row.kind === 'create'),
      false,
      'the clean order never falls back',
    )
    const created = host.state.createdAgents.at(-1)
    assert.equal(created.meta.cwd, '/repo/.agents/worktrees/new')
    const bootstrap = await until(
      () => host.state.followups.get(String(created.sessionId))?.at(-1),
      3000,
      'bootstrap prompt',
    )
    assert.ok(
      bootstrap.content[0].text.includes('another workspace'),
      'the successor knows it is elsewhere',
    )
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a stock Git host falls back to creating the workspace from the fresh session', async () => {
  const presets = makePresets()
  const worktreeCalls = {
    status: { kind: 'git' },
    detached: false,
    records: [],
  }
  const { host } = await boot({ domains: new Map(), presets, worktreeCalls })
  try {
    const origin = await originFixture(host, 'create-git')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'create on git')
    const pick = await until(
      async () => (await channel(host, 'pending', {})).requests[0],
      3000,
      'git creation pick',
    )
    assert.deepEqual(
      pick.workspaceCreate.baselines.map((row) => row.from),
      [undefined],
      'a git host only promises HEAD',
    )
    await answerPick(host, {
      kind: 'inherit',
      preset: { kind: 'inherit' },
      createWorkspace: {},
    })
    assert.equal((await pending).kind, 'success')
    const { briefPath } = await completeBrief(host, 'origin-create-git')
    const created = host.state.createdAgents.at(-1)
    const call = worktreeCalls.records.find((row) => row.kind === 'create')
    assert.equal(call.session, String(created.sessionId), 'the fresh session creates it')
    assert.equal(created.meta.cwd, origin.cwd, 'the session starts in the origin workspace')
    const recorded = await until(
      async () => {
        let row
        try {
          row = await metaFor(briefPath)
        } catch (error) {
          if (error instanceof SyntaxError) return undefined
          throw error
        }
        return row.workspaceCreated === undefined ? undefined : row
      },
      3000,
      'workspace record',
    )
    assert.equal(recorded.workspaceCreated.path, '/repo/.agents/worktrees/git')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a failed detached creation leaves no session and keeps the record retryable', async () => {
  const presets = makePresets()
  const worktreeCalls = {
    status: { kind: 'jj', bookmarks: JJ_BOOKMARKS },
    records: [],
    failDetached: true,
  }
  const { host } = await boot({ domains: new Map(), presets, worktreeCalls })
  try {
    const origin = await originFixture(host, 'create-fail')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'create that fails')
    await answerPick(host, {
      kind: 'inherit',
      preset: { kind: 'inherit' },
      createWorkspace: {},
    })
    assert.equal((await pending).kind, 'success')
    const briefMsg = await until(
      () => host.state.followups.get('origin-create-fail')?.[0],
      3000,
      'briefing followup',
    )
    const briefPath = briefMsg.content[0].text.match(/\S+handoff\.md/u)?.[0]
    await writeFile(briefPath, `# Goal\nfail\n${COMPLETE}\n`, 'utf8')
    const notice = await until(
      () => {
        const messages = host.state.followups.get('origin-create-fail') ?? []
        const joined = messages.map((message) => message.content[0].text).join('\n')
        return joined.includes('新建工作区失败') ? joined : undefined
      },
      3000,
      'creation failure notice',
    )
    assert.ok(notice.length > 0)
    assert.equal(host.state.createdAgents.length, 0, 'no session was made')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a retried creation reuses the workspace a previous attempt recorded', async () => {
  const presets = makePresets()
  const worktreeCalls = { status: { kind: 'jj', bookmarks: JJ_BOOKMARKS }, records: [] }
  const { host } = await boot({ domains: new Map(), presets, worktreeCalls })
  try {
    const origin = await originFixture(host, 'create-retry')
    await writeSidecar(origin.cwd, {
      task: 'reuse the workspace',
      originSession: 'origin-create-retry',
      choice: { kind: 'inherit' },
      preset: { kind: 'inherit' },
      workspaceCreated: { path: '/repo/.agents/worktrees/old', name: 'old', vcs: 'jj' },
    })
    const answer = await handoff(host, origin.agent, '')
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    const created = await until(() => host.state.createdAgents.at(-1), 3000, 'reused spawn')
    assert.equal(created.meta.cwd, '/repo/.agents/worktrees/old')
    assert.equal(worktreeCalls.records.length, 0, 'nothing was created twice')
    const meta = await metaFor(`${origin.cwd}/.dsh/handoff/20260102-000000-handoff.meta.json`)
    assert.equal(meta.workspaceCreated.path, '/repo/.agents/worktrees/old')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('--workspace new carries the requested name and baseline', async () => {
  const presets = makePresets()
  const worktreeCalls = { status: { kind: 'jj', bookmarks: JJ_BOOKMARKS }, records: [] }
  const { host } = await boot({ domains: new Map(), presets, worktreeCalls })
  try {
    const origin = await originFixture(host, 'create-cli')
    const answer = await handoff(
      host,
      origin.agent,
      '--workspace new --new-name ws-cli --base @ cli creation',
    )
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    await completeBrief(host, 'origin-create-cli')
    const detached = worktreeCalls.records.find((row) => row.kind === 'detached')
    assert.equal(detached.request.name, 'ws-cli')
    assert.equal(detached.request.from, '@')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('an unknown baseline fails fast and names the choices', async () => {
  const presets = makePresets()
  const worktreeCalls = { status: { kind: 'jj', bookmarks: JJ_BOOKMARKS }, records: [] }
  const { host } = await boot({ domains: new Map(), presets, worktreeCalls })
  try {
    const origin = await originFixture(host, 'create-base-bad')
    const answer = await handoff(host, origin.agent, '--workspace new --base nope task')
    assert.equal(answer.kind, 'error', JSON.stringify(answer))
    assert.match(answer.text, /不在可选基线里/u)
    assert.match(answer.text, /main/u)
    assert.equal(host.state.createdAgents.length, 0)
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a creation without an explicit baseline starts from the committed layer', async () => {
  const presets = makePresets()
  const worktreeCalls = { status: { kind: 'jj', bookmarks: JJ_BOOKMARKS }, records: [] }
  const { host } = await boot({ domains: new Map(), presets, worktreeCalls })
  try {
    const origin = await originFixture(host, 'create-default-base')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'default baseline')
    await answerPick(host, {
      kind: 'inherit',
      preset: { kind: 'inherit' },
      createWorkspace: {},
    })
    assert.equal((await pending).kind, 'success')
    await completeBrief(host, 'origin-create-default-base')
    const detached = worktreeCalls.records.find((row) => row.kind === 'detached')
    assert.equal(detached.request.from, '@-', 'the default baseline is the last committed layer')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a worktree service without a status call only promises HEAD', async () => {
  const presets = makePresets()
  const worktreeCalls = { noStatus: true, records: [] }
  const { host } = await boot({ domains: new Map(), presets, worktreeCalls })
  try {
    const origin = await originFixture(host, 'create-no-status')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'no status')
    const pick = await until(
      async () => (await channel(host, 'pending', {})).requests[0],
      3000,
      'head-only pick',
    )
    assert.deepEqual(
      pick.workspaceCreate.baselines.map((row) => row.from),
      [undefined],
      'an unknown provider can only promise HEAD',
    )
    assert.equal(pick.workspaceCreate.git, true, 'it is the stock Git runtime')
    await answerPick(host, { kind: 'inherit', preset: { kind: 'inherit' }, createWorkspace: {} })
    assert.equal((await pending).kind, 'success')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a creation that failed once retries as a creation', async () => {
  const presets = makePresets()
  const worktreeCalls = { status: { kind: 'jj', bookmarks: JJ_BOOKMARKS }, records: [] }
  const { host } = await boot({ domains: new Map(), presets, worktreeCalls })
  try {
    const origin = await originFixture(host, 'create-resume')
    await writeSidecar(origin.cwd, {
      task: 'creation retry',
      originSession: 'origin-create-resume',
      choice: { kind: 'inherit' },
      preset: { kind: 'inherit' },
      createWorkspace: { name: 'ws-retry', from: 'main' },
    })
    const answer = await handoff(host, origin.agent, '')
    assert.equal(answer.kind, 'success', JSON.stringify(answer))
    const detached = worktreeCalls.records.find((row) => row.kind === 'detached')
    assert.equal(detached.request.name, 'ws-retry')
    assert.equal(detached.request.from, 'main')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a card baseline outside the offer fails fast with the choices', async () => {
  const presets = makePresets()
  const worktreeCalls = { status: { kind: 'jj', bookmarks: JJ_BOOKMARKS }, records: [] }
  const { host } = await boot({ domains: new Map(), presets, worktreeCalls })
  try {
    const origin = await originFixture(host, 'create-card-bad-base')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'bad card baseline')
    await channel(host, 'pending', {})
    const pick = await until(
      async () => (await channel(host, 'pending', {})).requests[0],
      3000,
      'bad baseline pick',
    )
    await channel(host, 'choose', {
      requestId: pick.id,
      choice: { kind: 'inherit', preset: { kind: 'inherit' }, createWorkspace: { from: 'nope' } },
    })
    const answer = await pending
    assert.equal(answer.kind, 'error', JSON.stringify(answer))
    assert.match(answer.text, /不在可选基线里/u)
    assert.match(answer.text, /main/u)
    assert.equal(worktreeCalls.records.length, 0)
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a detached entry that refuses a git repository falls back to the session order', async () => {
  const presets = makePresets()
  const worktreeCalls = {
    status: { kind: 'git' },
    records: [],
    detachedRejects: true,
  }
  const { host } = await boot({ domains: new Map(), presets, worktreeCalls })
  try {
    const origin = await originFixture(host, 'create-fallback')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'fall back on git')
    await answerPick(host, { kind: 'inherit', preset: { kind: 'inherit' }, createWorkspace: {} })
    assert.equal((await pending).kind, 'success')
    await completeBrief(host, 'origin-create-fallback')
    const kinds = worktreeCalls.records.map((row) => row.kind)
    assert.deepEqual(
      kinds,
      ['detached', 'create'],
      'the unsupported attempt is followed by the fallback',
    )
    const created = host.state.createdAgents.at(-1)
    const call = worktreeCalls.records.find((row) => row.kind === 'create')
    assert.equal(call.session, String(created.sessionId))
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a failing fallback creation disposes its session exactly once', async () => {
  const presets = makePresets()
  const worktreeCalls = {
    status: { kind: 'git' },
    records: [],
    detached: false,
    failCreate: true,
  }
  const { host } = await boot({ domains: new Map(), presets, worktreeCalls })
  try {
    const origin = await originFixture(host, 'create-fallback-fail')
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, 'fallback fails')
    await answerPick(host, { kind: 'inherit', preset: { kind: 'inherit' }, createWorkspace: {} })
    assert.equal((await pending).kind, 'success')
    const briefMsg = await until(
      () => host.state.followups.get('origin-create-fallback-fail')?.[0],
      3000,
      'briefing followup',
    )
    const briefPath = briefMsg.content[0].text.match(/\S+handoff\.md/u)?.[0]
    await writeFile(briefPath, `# Goal\nfail\n${COMPLETE}\n`, 'utf8')
    const notice = await until(
      () => {
        const messages = host.state.followups.get('origin-create-fallback-fail') ?? []
        const joined = messages.map((message) => message.content[0].text).join('\n')
        return joined.includes('新建工作区失败') ? joined : undefined
      },
      3000,
      'fallback failure notice',
    )
    assert.ok(notice.includes('已停止'))
    assert.equal(host.state.disposed.length, 1, 'the session is stopped once')
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})

test('a retried creation drops its intent when the card picks another workspace', async () => {
  const presets = makePresets()
  const worktreeCalls = { status: { kind: 'jj', bookmarks: JJ_BOOKMARKS }, records: [] }
  const { host } = await boot({ domains: new Map(), presets, worktreeCalls })
  try {
    const origin = await originFixture(host, 'create-card-override')
    await writeSidecar(origin.cwd, {
      task: 'card override',
      originSession: 'origin-create-card-override',
      choice: { kind: 'inherit' },
      preset: { kind: 'inherit' },
      createWorkspace: { name: 'ws-old' },
    })
    await channel(host, 'pending', {})
    const pending = handoff(host, origin.agent, '')
    const pick = await until(
      async () => (await channel(host, 'pending', {})).requests[0],
      3000,
      'override pick',
    )
    assert.deepEqual(
      pick.createWorkspace,
      undefined,
      'the card offers creation, not the old intent',
    )
    await answerPick(host, { kind: 'inherit', preset: { kind: 'inherit' }, workspace: 'origin' })
    assert.equal((await pending).kind, 'success')
    await until(() => host.state.createdAgents.at(-1), 3000, 'override spawn')
    assert.equal(
      worktreeCalls.records.filter((row) => row.kind === 'detached').length,
      0,
      'no workspace was created after the override',
    )
  } finally {
    await rm(new URL('./.smoke-prefs', import.meta.url), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
  }
})
