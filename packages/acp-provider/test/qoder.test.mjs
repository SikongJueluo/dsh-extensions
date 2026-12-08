import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, it } from 'vitest'
import { configuredBackends } from '../src/config.ts'
import { antigravityDialect, parseCatalog, qoderDialect } from '../src/dialect.ts'
import plugin from '../src/index.js'
import { AcpRuntime } from '../src/runtime.ts'
import { makeCatalogCache, makeHost } from './fixtures/host.mjs'

const RECORD_TYPE = 'plugin:acp-provider/tool-call'
const QODER = 'acp-qoder'
const MODEL = 'smodel'
const FAKE = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))

let host
afterEach(async () => {
  await host?.cleanup()
  host = undefined
})

async function readJournal(path) {
  const contents = await readFile(path, 'utf8')
  return contents
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function textOf(chunks) {
  return chunks
    .filter(({ type }) => type === 'text-delta')
    .map(({ text }) => text)
    .join('')
}

function beforePrompt(rows) {
  return rows.slice(
    0,
    rows.findIndex((row) => row.method === 'session/prompt'),
  )
}

function optionSets(rows, sessionId) {
  return rows
    .filter(
      ({ method, params }) =>
        method === 'session/set_config_option' && params.sessionId === sessionId,
    )
    .map(({ params }) => [params.configId, params.value])
}

function modeSets(rows, sessionId) {
  return rows
    .filter(({ method, params }) => method === 'session/set_mode' && params.sessionId === sessionId)
    .map(({ params }) => params.modeId)
}

const absent = () => false
const present = () => true

describe('builtin backend registry', () => {
  it('registers builtin backends only when their command is executable', () => {
    assert.deepEqual(configuredBackends({ backends: {} }, absent), [])

    const both = configuredBackends({ backends: {} }, present)
    assert.deepEqual(
      both.map(({ id }) => id),
      ['antigravity', 'qoder'],
    )
    assert.equal(both[0].command, 'agy')
    assert.deepEqual(both[0].args, ['acp'])
    assert.equal(both[0].displayName, 'Antigravity')
    assert.equal(both[0].presetId, 'acp')
    assert.equal(both[0].dialect, antigravityDialect)
    assert.equal(both[1].command, 'qodercli')
    assert.deepEqual(both[1].args, ['--acp'])
    assert.equal(both[1].displayName, 'Qoder')
    assert.equal(both[1].presetId, 'acp-qoder')
    assert.equal(both[1].dialect, qoderDialect)

    const onlyQoder = configuredBackends({ backends: {} }, (command) => command === 'qodercli')
    assert.deepEqual(
      onlyQoder.map(({ id }) => id),
      ['qoder'],
    )
  })

  it('finds an executable command on PATH and ignores a plain file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-path-'))
    const original = process.env.PATH
    try {
      await writeFile(join(directory, 'qodercli'), '#!/bin/sh\n')
      process.env.PATH = directory
      assert.deepEqual(configuredBackends({ backends: {} }), [])
      await chmod(join(directory, 'qodercli'), 0o755)
      assert.deepEqual(
        configuredBackends({ backends: {} }).map(({ id }) => id),
        ['qoder'],
      )
    } finally {
      process.env.PATH = original
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('does not treat a searchable directory as an executable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-path-'))
    const original = process.env.PATH
    try {
      await mkdir(join(directory, 'qodercli'), { recursive: true })
      process.env.PATH = directory
      assert.deepEqual(configuredBackends({ backends: {} }), [])
    } finally {
      process.env.PATH = original
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('treats an empty PATH entry as the current directory and an unset PATH as absent', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-path-'))
    const originalPath = process.env.PATH
    const originalCwd = process.cwd()
    try {
      await writeFile(join(directory, 'qodercli'), '#!/bin/sh\n', { mode: 0o755 })
      process.chdir(directory)
      process.env.PATH = ':'
      assert.deepEqual(
        configuredBackends({ backends: {} }).map(({ id }) => id),
        ['qoder'],
      )
      delete process.env.PATH
      assert.deepEqual(configuredBackends({ backends: {} }), [])
    } finally {
      process.chdir(originalCwd)
      process.env.PATH = originalPath
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('registers an explicitly configured backend even when the probe fails', () => {
    const explicit = configuredBackends(
      { backends: { antigravity: { maxActiveSessions: 2 }, qoder: { enabled: true } } },
      absent,
    )
    assert.deepEqual(
      explicit.map(({ id }) => id),
      ['antigravity', 'qoder'],
    )
    assert.equal(explicit[0].maxActiveSessions, 2)
    assert.equal(explicit[0].dialect, antigravityDialect)
    assert.equal(explicit[1].command, 'qodercli')
    assert.equal(explicit[1].dialect, qoderDialect)
  })

  it('honors explicit fields on the qoder builtin', () => {
    const custom = configuredBackends(
      { backends: { qoder: { command: '/opt/qodercli', args: ['--acp', '--verbose'] } } },
      absent,
    ).find(({ id }) => id === 'qoder')
    assert.equal(custom.command, '/opt/qodercli')
    assert.deepEqual(custom.args, ['--acp', '--verbose'])
    assert.equal(custom.dialect, qoderDialect)
  })

  it('leaves a builtin unregistered when it is explicitly disabled even if it is on PATH', () => {
    assert.deepEqual(
      configuredBackends({ backends: { qoder: { enabled: false } } }, present).map(({ id }) => id),
      ['antigravity'],
    )
  })

  it('rejects an unknown backend without an executable', () => {
    assert.throws(
      () => configuredBackends({ backends: { custom: {} } }, absent),
      /Missing executable for ACP backend custom/u,
    )
  })
})

describe('qoder dialect', () => {
  it('maps DSH permissions onto the five advertised qoder modes', () => {
    assert.deepEqual(
      ['read-only', 'workspace-write', 'danger-full-access', 'plan', undefined].map((preset) =>
        qoderDialect.modeFor(preset),
      ),
      ['dontAsk', 'acceptEdits', 'yolo', 'dontAsk', 'dontAsk'],
    )
  })

  it('appends the system prompt to argv only when text is present', () => {
    assert.deepEqual(qoderDialect.spawnArgs(['--acp']), ['--acp'])
    assert.deepEqual(qoderDialect.spawnArgs(['--acp'], ''), ['--acp'])
    assert.deepEqual(qoderDialect.spawnArgs(['--acp'], 'be brief'), [
      '--acp',
      '--append-system-prompt',
      'be brief',
    ])
  })

  it('extracts the tool name from qoder meta only', () => {
    assert.equal(qoderDialect.toolName({ _meta: { qoder: { toolName: 'Bash' } } }), 'Bash')
    assert.equal(qoderDialect.toolName({ _meta: { qoder: { toolName: '' } } }), undefined)
    assert.equal(qoderDialect.toolName({ _meta: {} }), undefined)
    assert.equal(qoderDialect.toolName({}), undefined)
  })

  it('falls back to the first advertised model without inventing efforts', async () => {
    const catalog = await qoderDialect.parseCatalog({
      configOptions: [
        {
          id: 'model',
          type: 'select',
          currentValue: 'auto',
          options: [{ value: 'smodel', name: 'Sonus (default)' }],
        },
      ],
    })
    assert.deepEqual(catalog, {
      models: [{ id: 'smodel', name: 'Sonus (default)' }],
      defaultModel: 'smodel',
    })
  })
})

const effortLevels = (currentValue, options) => ({
  id: 'reasoning_effort',
  type: 'select',
  category: 'thought_level',
  currentValue,
  options: options.map((value) => ({ value, name: value })),
})
const qoderSessionNew = (configOptions) => ({
  configOptions: [
    {
      id: 'model',
      type: 'select',
      currentValue: 'smodel',
      options: [{ value: 'smodel', name: 'Sonus (default)' }],
    },
    ...configOptions,
  ],
})

describe('qoder none thinking level', () => {
  it('hides none from the session controls without reordering the rest', async () => {
    const catalog = await qoderDialect.parseCatalog(
      qoderSessionNew([effortLevels('high', ['none', 'xhigh', 'high', 'low'])]),
    )
    assert.deepEqual(catalog, {
      models: [
        {
          id: 'smodel',
          name: 'Sonus (default)',
          efforts: [
            { id: 'xhigh', name: 'xhigh' },
            { id: 'high', name: 'high' },
            { id: 'low', name: 'low' },
          ],
          defaultEffort: 'high',
        },
      ],
      defaultModel: 'smodel',
      defaultEffort: 'high',
    })
  })

  it('falls back to the first remaining level when none is the default', async () => {
    const catalog = await qoderDialect.parseCatalog(
      qoderSessionNew([effortLevels('none', ['none', 'xhigh', 'low'])]),
    )
    assert.equal(catalog.defaultEffort, 'xhigh')
    assert.equal(catalog.models[0].defaultEffort, 'xhigh')
    assert.deepEqual(
      catalog.models[0].efforts.map(({ id }) => id),
      ['xhigh', 'low'],
    )
  })

  it('omits efforts and the default effort when none is the only level', async () => {
    const catalog = await qoderDialect.parseCatalog(
      qoderSessionNew([effortLevels('none', ['none'])]),
    )
    assert.deepEqual(catalog, {
      models: [{ id: 'smodel', name: 'Sonus (default)' }],
      defaultModel: 'smodel',
    })
    assert.equal('defaultEffort' in catalog, false)
  })

  it('hides none from the ladder a probe discovers for another model', async () => {
    const probed = []
    const catalog = await qoderDialect.parseCatalog(qoderSessionNew([]), {
      async setModel(modelId) {
        probed.push(modelId)
        return qoderSessionNew([effortLevels('none', ['none', 'max', 'medium'])])
      },
    })
    assert.deepEqual(probed, ['smodel'])
    assert.deepEqual(
      catalog.models[0].efforts.map(({ id }) => id),
      ['max', 'medium'],
    )
    assert.equal(catalog.models[0].defaultEffort, 'max')
  })
})

describe('qoder backend over the fake ACP wire', () => {
  it('registers both presets and providers without cross-talk', async () => {
    host = await makeHost(plugin, { qoder: true })
    assert.deepEqual(host.presets.get('acp').policy.models.allowProviders, ['acp-antigravity'])
    assert.deepEqual(host.presets.get('acp-qoder').policy.models.allowProviders, [QODER])
    assert.equal(host.presets.get('acp-qoder').policy.models.exclusive, true)
    assert.ok(host.adapterFor('acp-antigravity'))
    assert.ok(host.adapterFor(QODER))
    const qoderModels = await host.adapterFor(QODER).listModels(QODER)
    assert.deepEqual(
      qoderModels.map(({ id }) => id),
      [MODEL],
    )
    assert.equal((await host.trace('antigravity')).length, 0)
    const antigravityModels = await host.adapterFor('acp-antigravity').listModels('acp-antigravity')
    assert.ok(antigravityModels.some(({ id }) => id === 'gemini-4-neon'))
    assert.equal(
      qoderModels.some(({ id }) => id.startsWith('gemini')),
      false,
    )
    assert.ok((await host.trace('qoder')).some(({ method }) => method === 'session/new'))
  })

  it('probes the default model to discover the qoder effort ladder', async () => {
    host = await makeHost(plugin, { qoder: true })
    const adapter = host.adapterFor(QODER)
    assert.deepEqual(
      (await adapter.listModels(QODER)).map(({ id, name }) => [id, name]),
      [[MODEL, 'Sonus (default)']],
    )
    const info = await adapter.resolveModel(QODER, MODEL)
    assert.deepEqual(
      info.reasoning.efforts.map(({ id }) => id),
      ['xhigh', 'high', 'low', 'max', 'medium'],
    )
    assert.equal(info.reasoning.defaultEffort, 'xhigh')
    const trace = await host.trace('qoder')
    const sets = trace
      .filter(({ method }) => method === 'session/set_config_option')
      .map(({ params }) => [params.configId, params.value])
    assert.deepEqual(sets, [['model', MODEL]])
    assert.ok(trace.some(({ method }) => method === 'session/close'))
  })

  it('lifts the probed default model effort to the catalog default', async () => {
    host = await makeHost(plugin, { qoder: true })
    const journal = join(host.directory, 'wire-catalog.ndjson')
    const runtime = new AcpRuntime(
      {
        id: 'qoder-catalog',
        displayName: 'Qoder catalog',
        command: process.execPath,
        args: [FAKE, journal, 'qoder'],
        dialect: qoderDialect,
      },
      { get: async () => undefined, put: async () => {} },
      host.root,
      new WeakMap(),
      () => undefined,
      makeCatalogCache(),
    )
    try {
      const catalog = await runtime.catalog()
      assert.equal(catalog.defaultModel, MODEL)
      assert.equal(catalog.defaultEffort, 'xhigh')
      assert.deepEqual(
        catalog.models.map(({ id, defaultEffort, efforts }) => [
          id,
          defaultEffort,
          efforts.map(({ id: effort }) => effort),
        ]),
        [[MODEL, 'xhigh', ['xhigh', 'high', 'low', 'max', 'medium']]],
      )
      const trace = await readJournal(journal)
      assert.equal(
        trace.some(({ method }) => method === 'session/close'),
        true,
      )
    } finally {
      await runtime.dispose()
    }
  })

  it('keeps the qoder session controls in sync across adapter turns', async () => {
    host = await makeHost(plugin, { qoder: true })
    host.addSession('direct', 'read-only', 'acp-qoder')
    const chunks = await host.turn('direct', 'hello', {
      provider: QODER,
      model: MODEL,
      reasoningEffort: 'xhigh',
    })
    assert.equal(textOf(chunks), 'reply:hello')
    const trace = await host.trace('qoder')
    const before = beforePrompt(trace)
    const sessionId = trace.find(({ method }) => method === 'session/prompt').params.sessionId
    assert.deepEqual(optionSets(before, sessionId), [['model', MODEL]])
    assert.deepEqual(modeSets(before, sessionId), ['dontAsk'])

    const mark = trace.length
    await host.turn('direct', 'again', {
      provider: QODER,
      model: MODEL,
      reasoningEffort: 'xhigh',
    })
    const followup = (await host.trace('qoder')).slice(mark)
    assert.equal(
      followup.some(({ method }) => method === 'session/set_config_option'),
      false,
    )
    assert.equal(
      followup.some(({ method }) => method === 'session/set_mode'),
      false,
    )
    assert.equal(followup.filter(({ method }) => method === 'session/prompt').length, 1)
  })

  it('probes the first direct openSession through the same controls without drift', async () => {
    host = await makeHost(plugin, { qoder: true })
    const journal = join(host.directory, 'wire-direct.ndjson')
    const session = host.root.sessions.create('runtime-direct', { meta: { cwd: host.directory } })
    const runtime = new AcpRuntime(
      {
        id: 'qoder-direct',
        displayName: 'Qoder direct',
        command: process.execPath,
        args: [FAKE, journal, 'qoder'],
        systemPromptAppend: 'Fixture appendix',
        dialect: qoderDialect,
      },
      { get: async () => undefined, put: async () => {} },
      host.root,
      new WeakMap(),
      () => undefined,
      makeCatalogCache(),
    )
    const signal = new AbortController().signal
    const turn = (text) => ({
      sessionId: 'runtime-direct',
      cwd: host.directory,
      mode: 'dontAsk',
      model: MODEL,
      effort: 'xhigh',
      prompt: [{ type: 'text', text }],
      agent: { session },
      signal,
    })
    try {
      assert.equal((await runtime.prompt(turn('hello'), () => {})).stopReason, 'end_turn')
      const trace = await readJournal(journal)
      const sessionId = trace.find(({ method }) => method === 'session/prompt').params.sessionId
      assert.deepEqual(optionSets(beforePrompt(trace), sessionId), [['model', MODEL]])
      assert.deepEqual(modeSets(beforePrompt(trace), sessionId), ['dontAsk'])
      assert.equal(
        beforePrompt(trace).some(({ method }) => method === 'session/close'),
        false,
      )

      const mark = trace.length
      assert.equal((await runtime.prompt(turn('again'), () => {})).stopReason, 'end_turn')
      const followup = (await readJournal(journal)).slice(mark)
      assert.equal(
        followup.some(({ method }) => method === 'session/set_config_option'),
        false,
      )
      assert.equal(
        followup.some(({ method }) => method === 'session/set_mode'),
        false,
      )
    } finally {
      await runtime.dispose()
    }
  })

  it('maps live DSH permission changes onto the qoder modes', async () => {
    host = await makeHost(plugin, { qoder: true })
    host.addSession('perm', 'read-only', 'acp-qoder')
    await host.turn('perm', 'first', { provider: QODER, model: MODEL, reasoningEffort: 'xhigh' })
    for (const [preset, mode] of [
      ['workspace-write', 'acceptEdits'],
      ['danger-full-access', 'yolo'],
      ['read-only', 'dontAsk'],
    ]) {
      const count = (await host.trace('qoder')).length
      await host.changePermission('perm', preset)
      await host.waitWire(
        (row, index) =>
          index >= count && row.method === 'session/set_mode' && row.params.modeId === mode,
        'qoder',
      )
    }
  })

  it('spawns with --append-system-prompt and keeps antigravity meta out of session/new', async () => {
    host = await makeHost(plugin, { qoder: true })
    host.addSession('argv', 'read-only', 'acp-qoder')
    await host.turn('argv', 'hi', { provider: QODER, model: MODEL, reasoningEffort: 'xhigh' })
    const trace = await host.trace('qoder')
    const start = trace.find(({ event }) => event === 'start')
    assert.deepEqual(start.argv.slice(2), ['--append-system-prompt', 'Fixture appendix'])
    const created = trace.find(({ method }) => method === 'session/new')
    assert.equal('_meta' in created.params, false)
    assert.equal(JSON.stringify(trace).includes('antigravity'), false)
  })

  it('names tool calls from _meta.qoder.toolName when the wire has no name', async () => {
    host = await makeHost(plugin, { qoder: true })
    const { agent } = host.addSession('tools', 'read-only', 'acp-qoder')
    await host.turn('tools', 'qoder-tools', {
      provider: QODER,
      model: MODEL,
      reasoningEffort: 'xhigh',
    })
    const records = agent.session
      .snapshotEvents()
      .filter(({ type }) => type === RECORD_TYPE)
      .map(({ data }) => data)
    assert.deepEqual(
      records.map(({ toolCallId, phase, name }) => [toolCallId, phase, name]),
      [
        ['qoder-call', 'start', 'Bash'],
        ['qoder-call', 'update', 'Bash'],
      ],
    )
    assert.equal(records[0].command, 'ls')
    assert.equal(records[0].description, 'list files')
    assert.equal(records[0].kind, 'execute')
  })
})

describe('generic catalog fallback', () => {
  it('falls back to the first advertised model when the current value is not selectable', () => {
    const catalog = parseCatalog({
      configOptions: [
        {
          id: 'model',
          type: 'select',
          currentValue: 'auto',
          options: [{ value: 'smodel', name: 'Sonus (default)' }],
        },
        {
          id: 'reasoning_effort',
          type: 'select',
          category: 'thought_level',
          currentValue: 'xhigh',
          options: [
            { value: 'xhigh', name: 'Extra High' },
            { value: 'low', name: 'Low' },
          ],
        },
      ],
    })
    assert.equal(catalog.defaultModel, 'smodel')
    assert.equal(catalog.defaultEffort, 'xhigh')
    assert.deepEqual(catalog.models, [
      {
        id: 'smodel',
        name: 'Sonus (default)',
        efforts: [
          { id: 'xhigh', name: 'Extra High' },
          { id: 'low', name: 'Low' },
        ],
        defaultEffort: 'xhigh',
      },
    ])
  })

  it('still rejects an empty advertised model list with INVALID_CATALOG', () => {
    assert.throws(
      () =>
        parseCatalog({
          configOptions: [{ id: 'model', type: 'select', currentValue: 'auto', options: [] }],
        }),
      (error) => error instanceof LlmError && error.code === 'INVALID_CATALOG',
    )
  })
})
