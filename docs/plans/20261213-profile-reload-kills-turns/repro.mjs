#!/usr/bin/env node
/**
 * Reproduce a settings write tearing down an in-flight turn.
 *
 * Boots `dsh headless` in an isolated DSH_HOME with a fake provider that parks the
 * first request. Once the request is in flight, a probe plugin edits a volatile
 * config row from inside the same process (the path the welcome notice uses), then
 * the parked request is released. The script prints the probe lifecycle, the
 * session log and a verdict, so it also serves as evidence when the turn survives.
 *
 * @module dsh-repro/config-reload-kills-turn
 */

import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const RELEASE_TIMEOUT_MS = 60_000
const EDIT_TIMEOUT_MS = 30_000
const EXIT_TIMEOUT_MS = 90_000

const FAKE_SLOW = String.raw`import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const base = process.env.REPRO_BASE ?? '/tmp'
let served = false

function* text(value) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: value }
  yield { type: 'block-end', index: 0, block: { type: 'text', text: value } }
  yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function info(provider, model) {
  return { provider, id: model, name: model, context: { contextWindow: 128_000 } }
}

class SlowAdapter {
  providerInfo(provider) { return { id: provider, name: 'Fake ' + provider } }
  providerRetryPolicy() { return undefined }
  imageRequestPricing() { return undefined }
  imageRequestTarget(_p, _m, image) { return { width: image.width, height: image.height, maxBytes: image.bytes } }
  listModels(provider) { return Promise.resolve([{ id: provider, name: provider, provider }]) }
  resolveModel(provider, model) { return Promise.resolve(info(provider, model)) }
  prepareCall(provider, model) {
    return Promise.resolve({ model: info(provider, model), stream: (options) => this.stream(options) })
  }
  async *stream() {
    if (!served) {
      served = true
      writeFileSync(join(base, 'request.started'), String(Date.now()))
      const deadline = Date.now() + 60000
      while (!existsSync(join(base, 'release')) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
    yield* text('REPRO_TURN_COMPLETED')
  }
}

export const name = 'fake-slow'

export const inject = ['llm']

export function apply(ctx) {
  ctx.llm.registerAdapter(['fake-slow'], new SlowAdapter())
}
`

const PROBE = String.raw`import { appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const base = process.env.REPRO_BASE ?? '/tmp'

function log(line) {
  appendFileSync(join(base, 'probe.log'), line + '\n')
}

export const name = 'reload-probe'

export const inject = ['configEditor']

export function apply(ctx) {
  log('apply ' + Date.now())
  ctx.effect(() => () => log('dispose ' + Date.now()), 'repro probe')
  let timer
  timer = setInterval(() => {
    if (!existsSync(join(base, 'request.started'))) return
    clearInterval(timer)
    const entry = ctx.configEditor.entries().find((row) => row.options.id === 'agent-default-model')
    if (entry === undefined) {
      log('no-entry')
      return
    }
    log('edit-start ' + Date.now())
    ctx.configEditor
      .edit(entry, (current) => ({ ...current, reasoningEffort: 'max' }))
      .then(() => log('edit-done ' + Date.now()))
      .catch((error) => log('edit-failed ' + String(error && error.message)))
  }, 100)
}
`

function tail(text, lines = 15) {
  return text.trimEnd().split('\n').slice(-lines).join('\n')
}

async function walkJsonl(directory) {
  const found = []
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...(await walkJsonl(path)))
    else if (entry.name.endsWith('.jsonl')) found.push(path)
  }
  return found
}

async function readEvents(path) {
  const events = []
  for (const line of (await readFile(path, 'utf8')).split('\n')) {
    if (line.trim() === '') continue
    try {
      events.push(JSON.parse(line))
    } catch {
      events.push({ type: 'unparsable' })
    }
  }
  return events
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await sleep(100)
  }
  return false
}

async function readOrEmpty(path) {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return ''
  }
}

function killTree(child) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

async function main() {
  const base = await mkdtemp(join(process.env.DSH_SCRATCH ?? tmpdir(), 'dsh-reload-repro-'))
  const home = join(base, 'home')
  const workspace = join(base, 'workspace')
  const fixtures = join(base, 'fixtures')
  await mkdir(home)
  await mkdir(workspace)
  await mkdir(fixtures)
  await writeFile(join(fixtures, 'fake-slow.mjs'), FAKE_SLOW)
  await writeFile(join(fixtures, 'reload-probe.mjs'), PROBE)

  const patch = join(base, 'repro.patch.yml')
  await writeFile(
    patch,
    [
      '- insert:',
      '    - id: fake-slow',
      `      name: '${join(fixtures, 'fake-slow.mjs')}'`,
      '    - id: reload-probe',
      `      name: '${join(fixtures, 'reload-probe.mjs')}'`,
      '',
      '- id: session-persistence-jsonl',
      '  config:',
      `    root: '${join(home, 'sessions')}'`,
      '    compression: none',
      '',
      '- id: session-title-llm',
      '  disabled: true',
      '',
      '- id: tool-subagent',
      '  disabled: true',
      '',
    ].join('\n'),
  )

  await new Promise((resolve, reject) => {
    const init = spawn('dsh', ['--profile', 'headless', '--dump-config'], {
      cwd: workspace,
      env: { ...process.env, DSH_HOME: home, REPRO_BASE: base },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let initError = ''
    init.stderr.on('data', (chunk) => {
      initError += String(chunk)
    })
    init.on('error', reject)
    init.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error('profile init failed: ' + initError))
    })
  })
  const profileHome = join(home, 'profiles', 'headless')
  await mkdir(profileHome, { recursive: true })
  await writeFile(
    join(profileHome, 'cordis.patch.yml'),
    [
      '- id: agent-default-model',
      '  config:',
      '    provider: fake-slow',
      '    model: fake-slow',
      '',
    ].join('\n'),
  )

  let stdout = ''
  let stderr = ''
  const child = spawn('dsh', ['headless', '--patch', patch, 'reproduce the reload'], {
    cwd: workspace,
    env: { ...process.env, DSH_HOME: home, REPRO_BASE: base, DSH_TELEMETRY_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk)
  })
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
  })

  const started = await waitFor(
    async () => (await readOrEmpty(join(base, 'probe.log'))).includes('apply'),
    30_000,
  )
  const request = await waitFor(
    async () => (await readOrEmpty(join(base, 'request.started'))) !== '',
    RELEASE_TIMEOUT_MS,
  )
  const edited = await waitFor(
    async () =>
      (await readOrEmpty(join(base, 'probe.log'))).includes('edit-done') ||
      (await readOrEmpty(join(base, 'probe.log'))).includes('edit-failed'),
    EDIT_TIMEOUT_MS,
  )
  await sleep(2_000)
  await writeFile(join(base, 'release'), '1')

  const exited = await Promise.race([
    new Promise((resolve) => child.on('close', () => resolve(true))),
    sleep(EXIT_TIMEOUT_MS).then(() => false),
  ])
  if (!exited) killTree(child)

  const probeLog = await readOrEmpty(join(base, 'probe.log'))
  const files = await walkJsonl(join(home, 'sessions'))
  const sessions = []
  for (const file of files) sessions.push({ file, events: await readEvents(file) })
  const turns = sessions.flatMap(({ events }) =>
    events.filter((event) => event.type === 'turn/end').map((event) => event.data?.reason?.kind),
  )
  const applied = probeLog.split('\n').filter((line) => line.startsWith('apply ')).length
  const disposed = probeLog.split('\n').filter((line) => line.startsWith('dispose ')).length
  const completed = turns.includes('completed')

  console.log('=== environment ===')
  console.log('DSH_HOME  ', home)
  console.log('payload   ', patch)
  console.log('booted    ', started, ' request.in-flight ', request, ' edit.ran ', edited)
  console.log('exit      ', exited ? `code ${String(child.exitCode)}` : 'killed after timeout')
  console.log('\n=== probe lifecycle ===')
  console.log(probeLog.trimEnd() || '(no probe output)')
  console.log('\n=== session turns ===')
  console.log(turns.length === 0 ? '(no turn/end recorded)' : turns.join(', '))
  console.log('\n=== stdout ===')
  console.log(tail(stdout, 4) || '(empty)')
  console.log('\n=== stderr ===')
  console.log(tail(stderr, 6) || '(empty)')

  console.log('\n=== verdict ===')
  if (!request) {
    console.log('INCONCLUSIVE: the fake provider never received a request')
    process.exitCode = 2
    return
  }
  if (completed) {
    console.log('NOT REPRODUCED: the turn completed after the config edit')
    console.log(`probe applies: ${applied}, disposals: ${disposed}`)
    return
  }
  console.log('REPRODUCED: the turn never completed after the config edit')
  console.log(`probe applies: ${applied}, disposals: ${disposed}`)
  process.exitCode = 1
}

try {
  await main()
} catch (error) {
  console.error(error)
  process.exitCode = 2
}
