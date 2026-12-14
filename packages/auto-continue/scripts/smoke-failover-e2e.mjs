#!/usr/bin/env node
/**
 * End-to-end acceptance for the crew quota failover: a real headless boot in an
 * isolated DSH_HOME delegates to a fake provider that fails with QUOTA, switches
 * to the next crew candidate, and the delegated run still completes.
 *
 * @module auto-continue/scripts/smoke-failover-e2e
 */

import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { FAKE_B_TEXT, FAKE_ROOT_FALLBACK_TEXT } from '../test/fixtures/fake-providers.mjs'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const BOOT_TIMEOUT_MS = 120_000
const OUTPUT_LIMIT = 64_000
const TASK = 'delegate the fake end-to-end task'
const CREW_LIB = join(ROOT, 'packages/crew/lib/index.js')
const AUTO_CONTINUE_LIB = join(ROOT, 'packages/auto-continue/lib/index.js')
const FIXTURE = join(ROOT, 'packages/auto-continue/test/fixtures/fake-providers.mjs')

class SmokeFailure extends Error {}

function appendTail(current, chunk) {
  return (current + String(chunk)).slice(-OUTPUT_LIMIT)
}

/** Fail with the assertion's own name, which is what the operator reads. */
function assert(name, condition, detail) {
  if (condition) return
  throw new SmokeFailure(detail === undefined ? name : `${name}\n  ${detail}`)
}

/** One boot's observable outcome; stdout is the headless answer plus a newline. */
async function bootHeadless({ home, workspace, patch }) {
  const child = spawn('dsh', ['headless', '--patch', patch, TASK], {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_HOME: home,
      DSH_TELEMETRY_DISABLED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  let stdout = ''
  let stderr = ''
  let timedOut = false
  child.stdout.on('data', (chunk) => {
    stdout = appendTail(stdout, chunk)
  })
  child.stderr.on('data', (chunk) => {
    stderr = appendTail(stderr, chunk)
  })
  const timer = setTimeout(() => {
    timedOut = true
    killTree(child)
  }, BOOT_TIMEOUT_MS)
  const exit = await new Promise((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }))
    child.on('error', (error) => resolve({ code: 1, signal: null, error }))
  })
  clearTimeout(timer)
  killTree(child)
  return { ...exit, stdout, stderr, timedOut }
}

/** Dump the same overlay's config so the guard sees the plugin set the boot will load. */
async function dumpConfig({ home, patch }) {
  const child = spawn('dsh', ['--profile', 'headless', '--patch', patch, '--dump-config'], {
    env: { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout = appendTail(stdout, chunk)
  })
  child.stderr.on('data', (chunk) => {
    stderr = appendTail(stderr, chunk)
  })
  const code = await new Promise((resolve) => {
    child.on('close', (exit) => resolve(exit))
    child.on('error', () => resolve(1))
  })
  return { code, stdout, stderr }
}

/** Kill the whole detached process group; false when the boot already exited. */
function killTree(child) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return false
  try {
    if (process.platform === 'win32') child.kill('SIGKILL')
    else process.kill(-child.pid, 'SIGKILL')
    return true
  } catch {
    return false
  }
}

async function walkFiles(directory, suffix) {
  const found = []
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return found
    throw error
  }
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...(await walkFiles(path, suffix)))
    else if (entry.name.endsWith(suffix)) found.push(path)
  }
  return found
}

/** Parse one persisted JSONL session log into its ordered events. */
async function readSessionLog(path) {
  const text = await readFile(path, 'utf8')
  const events = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      events.push(JSON.parse(line))
    } catch (error) {
      throw new SmokeFailure(`session log ${path} is not valid JSONL: ${error.message}`)
    }
  }
  return events
}

function headerProvider(event) {
  return event.type === 'request/header' ? event.data?.header?.config?.provider : undefined
}

function logProviders(events) {
  return [
    ...new Set(
      events.map((event) => headerProvider(event)).filter((provider) => provider !== undefined),
    ),
  ]
}

/** Compact ordered event list used as failure evidence. */
function describeLog(events) {
  const lines = []
  for (const event of events) {
    const data = event.data ?? {}
    let detail = ''
    if (event.type === 'request/header')
      detail = ` ${headerProvider(event)}/${data.header?.config?.model}`
    else if (event.type === 'model/selection') detail = ` ${data.provider}/${data.model}`
    else if (event.type === 'turn/end') detail = ` ${data.reason?.kind}`
    else if (event.type === 'tool/call') detail = ` ${data.name}`
    else if (event.type === 'tool/result')
      detail = ` ${data.message?.toolCallId} isError=${data.message?.isError}`
    lines.push(`    ${event.seq} ${event.type}${detail}`)
  }
  return lines.join('\n')
}

function firstIndex(events, predicate) {
  return events.findIndex((event, index) => predicate(event, index))
}

/** Create the disposable root under the session scratch directory when available. */
async function makeTempRoot() {
  const failures = []
  for (const parent of [process.env.DSH_SCRATCH, tmpdir()]) {
    if (parent === undefined || parent === '') continue
    try {
      await mkdir(parent, { recursive: true })
      return await mkdtemp(join(parent, 'dsh-failover-e2e-'))
    } catch (error) {
      failures.push(`${parent}: ${error.message}`)
    }
  }
  throw new SmokeFailure(`a disposable temp directory can be created\n  ${failures.join('\n  ')}`)
}

/** Boot preconditions: the CLI, and the plugin libs the patch overlay loads. */
async function preflight() {
  const probe = await new Promise((resolve) => {
    const child = spawn('dsh', ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let version = ''
    child.stdout.on('data', (chunk) => {
      version = (version + String(chunk)).slice(0, 200)
    })
    child.on('error', () => resolve({ ok: false, version }))
    child.on('close', (code) => resolve({ ok: code === 0, version }))
  })
  assert(
    'dsh CLI is on PATH',
    probe.ok,
    'install dsh or put it on PATH; the harness boots a real headless run',
  )
  for (const lib of [CREW_LIB, AUTO_CONTINUE_LIB]) {
    let present = false
    try {
      present = (await stat(lib)).isFile()
    } catch {
      present = false
    }
    assert(`built plugin lib exists: ${relative(ROOT, lib)}`, present, 'run `pnpm build` first')
  }
}

async function writeCrewPolicy(home) {
  const policy = [
    'routes:',
    '  execute:',
    '    desc: Run the fake end-to-end delegation task.',
    '    candidates:',
    '      - provider: fake-a',
    '        model: fake-a',
    '      - provider: fake-b',
    '        model: fake-b',
    '',
  ].join('\n')
  await writeFile(join(home, 'crew.yaml'), policy)
}

/**
 * Compose the overlay the harness boots with: fixture, crew, auto-continue, fake default model, JSONL logs.
 * The profile's own subagent and session-title rows are disabled so only the crew delegation
 * reaches the fake providers.
 */
async function writePatch(base, home) {
  const lines = [
    '- insert:',
    `    - id: fake-providers`,
    `      name: '${FIXTURE}'`,
    '    - id: crew',
    `      name: '${CREW_LIB}'`,
    '    - id: auto-continue',
    `      name: '${AUTO_CONTINUE_LIB}'`,
    '',
    '- id: agent-default-model',
    '  config:',
    '    provider: fake-root',
    '    model: fake-root',
    '',
    '- id: session-persistence-jsonl',
    '  config:',
    `    root: '${join(home, 'sessions')}'`,
    '    compression: none',
    '',
    '- id: tool-subagent',
    '  disabled: true',
    '',
    '- id: tool-subagent-fork',
    '  disabled: true',
    '',
    '- id: tool-subagent-control',
    '  disabled: true',
    '',
    '- id: session-title-llm',
    '  disabled: true',
    '',
  ].join('\n')
  const patch = join(base, 'overlay.patch.yml')
  await writeFile(patch, lines)
  return patch
}

function tail(text, lines = 12) {
  return text.trimEnd().split('\n').slice(-lines).join('\n')
}

function runEvidence(run, logs) {
  const parts = [
    `exit code: ${String(run.code)} (signal ${String(run.signal)}, timed out: ${String(run.timedOut)})`,
    `stdout: ${JSON.stringify(tail(run.stdout, 4))}`,
    `stderr: ${tail(run.stderr)}`,
  ]
  for (const log of logs) parts.push(`session ${log.path}:\n${describeLog(log.events)}`)
  return parts.join('\n  ')
}

async function main() {
  const started = Date.now()
  const base = await makeTempRoot()
  const home = join(base, 'home')
  const workspace = join(base, 'workspace')
  try {
    await mkdir(home)
    await mkdir(workspace)
    await preflight()
    await writeCrewPolicy(home)
    const patch = await writePatch(base, home)
    const config = await dumpConfig({ home, patch })
    assert(
      'the overlay mounts the native retry plugin',
      config.code === 0 && config.stdout.includes('dsh-llm-retry'),
      `a failover without it would not exercise retry precedence\n  ${tail(config.stdout, 20)}\n  ${tail(config.stderr, 20)}`,
    )
    const run = await bootHeadless({ home, workspace, patch })
    const logFiles = await walkFiles(join(home, 'sessions'), '.jsonl')
    const logs = []
    for (const path of logFiles) logs.push({ path, events: await readSessionLog(path) })
    const evidence = () => runEvidence(run, logs)

    assert(
      `dsh headless exits before ${BOOT_TIMEOUT_MS} ms`,
      !run.timedOut,
      `the boot hung; the failover branch never let the delegated run finish\n  ${evidence()}`,
    )
    assert('dsh headless exits with code 0', run.code === 0, evidence())
    assert(
      `stdout is the fake-b result ${FAKE_B_TEXT}`,
      run.stdout.trim() === FAKE_B_TEXT,
      `got ${JSON.stringify(run.stdout.trim())}${run.stdout.trim() === FAKE_ROOT_FALLBACK_TEXT ? ' (the delegation returned no usable result)' : ''}\n  ${evidence()}`,
    )

    const roots = logs.filter((log) => logProviders(log.events).includes('fake-root'))
    const children = logs.filter((log) => logProviders(log.events).includes('fake-a'))
    assert('exactly one root session log is persisted', roots.length === 1, evidence())
    assert(
      'exactly one delegated child session log is persisted',
      children.length === 1,
      evidence(),
    )
    const [root] = roots
    const [child] = children

    const callIndex = firstIndex(
      root.events,
      (event) => event.type === 'tool/call' && event.data?.name === 'subagent',
    )
    assert(
      'root agent called the crew subagent tool',
      callIndex !== -1,
      `root session:\n${describeLog(root.events)}`,
    )
    const callId = root.events[callIndex].data.callId
    const resultIndex = firstIndex(
      root.events,
      (event, index) =>
        index > callIndex &&
        event.type === 'tool/result' &&
        event.data?.message?.toolCallId === callId,
    )
    assert(
      'the subagent tool result is recorded',
      resultIndex !== -1,
      `callId ${callId} has no tool/result\n  ${describeLog(root.events)}`,
    )
    const toolResult = root.events[resultIndex].data.message
    assert(
      'the subagent tool result is not an error',
      toolResult.isError !== true,
      `content: ${JSON.stringify(toolResult.content)}`,
    )

    const errorIndex = firstIndex(
      child.events,
      (event) => event.type === 'turn/end' && event.data?.reason?.kind === 'error',
    )
    assert(
      'the delegated turn ends with an error after the quota failure',
      errorIndex !== -1,
      describeLog(child.events),
    )
    const failure = child.events[errorIndex].data.reason.error
    assert(
      'the failed delegated turn reports the QUOTA failure code',
      failure?.code === 'QUOTA',
      `reason: ${JSON.stringify(child.events[errorIndex].data.reason)}`,
    )
    const nextRequestIndex = firstIndex(
      child.events,
      (event, index) => index > errorIndex && event.type === 'request/header',
    )
    assert(
      'a model request follows the failed turn',
      nextRequestIndex !== -1,
      `no request follows the error turn\n  ${describeLog(child.events)}`,
    )
    const nextProvider = headerProvider(child.events[nextRequestIndex])
    assert(
      'the first request after the failed turn uses the fake-b header',
      nextProvider === 'fake-b',
      `the next request used ${String(nextProvider)}\n  ${describeLog(child.events)}`,
    )
    const completedIndex = firstIndex(
      child.events,
      (event, index) => index > nextRequestIndex && event.type === 'turn/end',
    )
    assert(
      'the turn served by that fake-b request completes',
      completedIndex !== -1 && child.events[completedIndex].data?.reason?.kind === 'completed',
      `the turn after the fake-b request did not complete\n  ${describeLog(child.events)}`,
    )
    const retry = child.events.find(
      (event) => event.type === 'llm/retry' || event.type === 'llm/retry-started',
    )
    assert(
      'the delegated session records no llm/retry event',
      retry === undefined,
      `found ${retry?.type} at seq ${retry?.seq}\n  ${describeLog(child.events)}`,
    )

    console.log(
      `ok smoke-failover-e2e: failover completed the delegated run on ${FAKE_B_TEXT} in ${Date.now() - started} ms`,
    )
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

try {
  await main()
} catch (error) {
  if (error instanceof SmokeFailure) {
    console.error(`smoke-failover-e2e: assertion failed: ${error.message}`)
    process.exitCode = 1
  } else {
    throw error
  }
}
