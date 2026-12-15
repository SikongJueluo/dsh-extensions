#!/usr/bin/env node
/** @module scripts/reme-accept */

import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { runHeadless, testHome } from './lib/reme-harness.mjs'

const ROOT = join(import.meta.dirname, '..')
const ENTRY = join(ROOT, 'packages/reme/lib/index.js')
const FORMEM = join(ROOT, '..', 'formem')
const DEAD_ENDPOINT = 'http://127.0.0.1:1'
const PROXY_BYPASS = 'localhost,127.0.0.1,::1'
const DSH_WEB_UNIT = join(homedir(), '.config/systemd/user/dsh-web.service')
const LLM_TIMEOUT_MS = 300_000
const SERVICE_START_TIMEOUT_MS = 90_000
const PIPELINE_TIMEOUT_MS = 90_000
const CLEANUP_DEADLINE_MS = 45_000
const CLEANUP_SETTLE_MS = 3_000
const OUTPUT_LIMIT = 16_000
const USERINFO = /\/\/[^/@\s]*@/gu
const ERROR_PATTERN = /ECONNREFUSED|fetch failed|recall failed|dsh-reme|Unhandled|ERR_CONNECTION/iu

class AcceptanceError extends Error {}

export function parseEndpoint(endpoint) {
  let url
  try {
    url = new URL(endpoint)
  } catch {
    throw new AcceptanceError('the endpoint must be an absolute http(s) URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AcceptanceError('the endpoint must be an absolute http(s) URL')
  }
  if (url.username !== '' || url.password !== '') {
    throw new AcceptanceError('the endpoint must not carry credentials')
  }
  return endpoint
}

export function parseArgs(argv) {
  const options = {
    endpoint: undefined,
    skipLlm: false,
    skipComposition: false,
    declaration: undefined,
    launcher: undefined,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const at = arg.startsWith('--') ? arg.indexOf('=') : -1
    const name = at === -1 ? arg : arg.slice(0, at)
    const inline = at === -1 ? undefined : arg.slice(at + 1)
    const value = () => {
      const found = inline ?? argv[(index += 1)]
      if (found === undefined || (inline === undefined && found.startsWith('--'))) {
        throw new AcceptanceError(`${name} requires a value`)
      }
      return found
    }
    if (name === '--skip-llm' && inline === undefined) options.skipLlm = true
    else if (name === '--skip-composition' && inline === undefined) options.skipComposition = true
    else if (name === '--endpoint') options.endpoint = value()
    else if (name === '--declaration') options.declaration = value()
    else if (name === '--launcher') options.launcher = value()
    else
      throw new AcceptanceError(
        'unknown argument (supported: --endpoint, --declaration, --launcher, --skip-llm, --skip-composition)',
      )
  }
  if (options.endpoint !== undefined) parseEndpoint(options.endpoint)
  return options
}

function check(condition, message) {
  if (!condition) throw new AcceptanceError(message)
  console.log(`  ok  ${message}`)
}

export function sanitizeText(text) {
  return text.replaceAll(USERINFO, '//')
}

function endpointLabel(endpoint) {
  return sanitizeText(endpoint)
}

export function buildWritePrompt(label, token) {
  return `记住这个约定：唯一标记 ${label}，verification token 是 ${token}。请用一句话确认你记住了，不要调用任何工具。`
}

export function buildRecallPrompt(label) {
  return `长期记忆里唯一标记 ${label} 对应的 verification token 是什么？只回答 token，不要调用任何工具。`
}

function dayInTimezone(receivedAt, timezone) {
  const date = new Date(receivedAt)
  if (Number.isNaN(date.getTime())) {
    throw new AcceptanceError(
      `evidence received_at is not a valid timestamp: ${sanitizeText(String(receivedAt))}`,
    )
  }
  const zone = typeof timezone === 'string' && timezone !== '' ? timezone : 'UTC'
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date)
  } catch {
    return date.toISOString().slice(0, 10)
  }
}

export function candidateRelativePath({
  eventId,
  receivedAt,
  dailyDir = 'daily',
  timezone = 'UTC',
}) {
  const digest = createHash('sha256').update(String(eventId)).digest('hex').slice(0, 16)
  const directory = String(dailyDir).replaceAll(/^\/+|\/+$/gu, '') || 'daily'
  return `${directory}/${dayInTimezone(receivedAt, timezone)}/episode-${digest}.md`
}

export function hasPathSpan(text, path) {
  if (typeof text !== 'string' || typeof path !== 'string' || path === '') return false
  const escaped = path.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`${escaped}:\\d+-\\d+`, 'u').test(text)
}

export function workspacePath(state, relativePath) {
  return join(state.workspace, relativePath)
}

export function workspaceFileExists(state, relativePath) {
  return existsSync(workspacePath(state, relativePath))
}

export async function removeWorkspaceFile(state, relativePath) {
  const absolute = workspacePath(state, relativePath)
  if (!existsSync(absolute)) return false
  await rm(absolute, { force: true })
  return true
}

export function requireSearchHits(response, context) {
  if (!isRecord(response) || response.success !== true) {
    throw new AcceptanceError(`${context}: search did not report success`)
  }
  if (!isRecord(response.metadata) || !Array.isArray(response.metadata.results)) {
    throw new AcceptanceError(`${context}: search response has no metadata.results array`)
  }
  return response.metadata.results.map((hit, index) => {
    if (!isRecord(hit)) {
      throw new AcceptanceError(`${context}: search hit ${String(index)} is not an object`)
    }
    if (typeof hit.path !== 'string' || hit.path === '') {
      throw new AcceptanceError(`${context}: search hit ${String(index)} has no path`)
    }
    if (typeof hit.text !== 'string') {
      throw new AcceptanceError(`${context}: search hit ${String(index)} has no text`)
    }
    return hit
  })
}

export async function scanWorkspaceForMarkers(workspace, markers) {
  const markerBytes = markers.map((marker) => Buffer.from(marker))
  const residuals = []
  for (const file of await walkFiles(workspace)) {
    const raw = await readWorkspaceFile(workspace, file, 'cleanup disk scan')
    if (raw === undefined) continue
    let data = raw
    if (file.endsWith('.zst')) {
      try {
        data = zstdDecompressSync(raw)
      } catch (error) {
        throw new AcceptanceError(
          `cannot decompress ${sanitizeText(relative(workspace, file))}: ${sanitizeText(String(error))}`,
        )
      }
    }
    const hitIndex = markerBytes.findIndex((marker) => data.includes(marker))
    if (hitIndex >= 0) {
      residuals.push({
        path: relative(workspace, file),
        marker: markers[hitIndex],
      })
    }
  }
  return residuals
}

async function readWorkspaceFile(workspace, file, context) {
  try {
    return await readFile(file)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw new AcceptanceError(
      `${context}: cannot read ${sanitizeText(relative(workspace, file))}: ${sanitizeText(String(error))}`,
    )
  }
}

export function unitCompositionTarget(unitText, label = 'the dsh-web unit') {
  const exec = unitText
    .split('\n')
    .find((line) => line.startsWith('ExecStart='))
    ?.slice('ExecStart='.length)
  if (exec === undefined) throw new AcceptanceError(`${label} has no ExecStart`)
  const tokens = exec.split(' ')
  const launcher = tokens.find((token) => token.endsWith('dsh-compose.mjs'))
  const declaration = tokens.find((token) => token.endsWith('dsh-declaration.json'))
  if (launcher === undefined || declaration === undefined) {
    throw new AcceptanceError(`${label} does not name the compose launcher and declaration`)
  }
  return { launcher, declaration }
}

export function compositionTarget(options) {
  const hasDeclaration = options.declaration !== undefined
  const hasLauncher = options.launcher !== undefined
  if (hasDeclaration !== hasLauncher) {
    throw new AcceptanceError('pass both --declaration and --launcher, or neither')
  }
  if (hasDeclaration && hasLauncher) {
    return { launcher: options.launcher, declaration: options.declaration }
  }
  const unitPath = options.unitPath ?? DSH_WEB_UNIT
  if (!existsSync(unitPath)) {
    throw new AcceptanceError(`--declaration/--launcher missing and ${unitPath} does not exist`)
  }
  return unitCompositionTarget(readFileSync(unitPath, 'utf8'), unitPath)
}

async function checkComposition(target) {
  const runtime = await mkdtemp(join(tmpdir(), 'reme-compose-'))
  const proxyBypass = 'localhost,127.0.0.1,::1'
  const env = {
    ...process.env,
    DSH_COMPOSE_DRY_RUN: '1',
    XDG_RUNTIME_DIR: runtime,
    no_proxy: proxyBypass,
    NO_PROXY: proxyBypass,
  }
  let stdout = ''
  let stderr = ''
  let code
  try {
    const child = spawn(
      process.execPath,
      ['--expose-internals', target.launcher, target.declaration],
      {
        env,
        cwd: ROOT,
        timeout: 180_000,
      },
    )
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    code = await new Promise((resolveCode) => {
      child.on('close', resolveCode)
      child.on('error', () => resolveCode(1))
    })
  } finally {
    await rm(runtime, { recursive: true, force: true })
  }
  check(code === 0, 'the live declaration composes without failing')
  let report
  try {
    report = JSON.parse(stdout)
  } catch {
    throw new AcceptanceError(
      `compose dry-run printed invalid JSON: ${sanitizeText(stderr.slice(-500))}`,
    )
  }
  check(report.composedIds.includes('reme'), 'the live profile carries the reme plugin row')
  check(report.warnings.length === 0, 'the live profile composes without warnings')
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sleep(ms) {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms)
  })
}

function makeMarkers() {
  const run = randomBytes(4).toString('hex')
  const label = `reme-probe-${run}`
  const tokenA = `REME-TOKEN-A-${randomBytes(8).toString('hex')}`
  const tokenB = `REME-TOKEN-B-${randomBytes(8).toString('hex')}`
  const stubToken = `REME-STUB-${randomBytes(8).toString('hex')}`
  return {
    run,
    label,
    tokenA,
    tokenB,
    stubToken,
    stubPath: `digest/stub-${run}.md`,
    answerTokens: [tokenA, tokenB, stubToken],
    artifactMarkers: [label, tokenA, tokenB, stubToken],
  }
}

async function tryPost(endpoint, job, body, timeoutMs = 30_000) {
  try {
    const response = await fetch(`${endpoint}/${job}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      payload = undefined
    }
    return { ok: response.ok, status: response.status, text, payload }
  } catch (error) {
    return {
      ok: false,
      status: 0,
      text: '',
      payload: undefined,
      error: sanitizeText(error instanceof Error ? error.message : String(error)),
    }
  }
}

async function post(endpoint, job, body, timeoutMs = 30_000) {
  const result = await tryPost(endpoint, job, body, timeoutMs)
  if (!result.ok) {
    const detail =
      result.error ??
      `HTTP ${String(result.status)}${result.text === '' ? '' : `: ${sanitizeText(result.text.slice(0, 300))}`}`
    throw new AcceptanceError(`POST /${job} failed: ${detail}`)
  }
  if (result.payload === undefined) throw new AcceptanceError(`POST /${job} did not answer JSON`)
  return result.payload
}

async function waitFor(probe, { what, timeoutMs = PIPELINE_TIMEOUT_MS, intervalMs = 300 }) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await probe()
    if (value !== undefined && value !== null && value !== false) return value
    await sleep(intervalMs)
  }
  throw new AcceptanceError(
    `timed out after ${String(Math.round(timeoutMs / 1000))}s waiting for ${what}`,
  )
}

async function walkFiles(directory) {
  const found = []
  const walk = async (dir) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) found.push(path)
    }
  }
  await walk(directory)
  return found
}

function sameList(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function byName(left, right) {
  return left.localeCompare(right)
}

function tail(text, limit = 2000) {
  return text.slice(-limit)
}

function signalGroup(pid, signal) {
  if (pid === undefined) return false
  try {
    if (process.platform === 'win32') process.kill(pid, signal)
    else process.kill(-pid, signal)
    return true
  } catch {
    return false
  }
}

function processGroupAlive(pid) {
  if (pid === undefined) return false
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0)
    return true
  } catch {
    return false
  }
}

async function processesReferencing(root) {
  if (!existsSync('/proc')) return []
  const found = []
  const marker = `${root}${sep}`
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/u.test(entry)) continue
    if (Number(entry) === process.pid) continue
    let matched = false
    let cmdline = ''
    try {
      cmdline = (await readFile(`/proc/${entry}/cmdline`, 'utf8')).replaceAll('\0', ' ')
      if (cmdline.includes(root)) matched = true
    } catch {
      continue
    }
    if (!matched) {
      try {
        const environ = (await readFile(`/proc/${entry}/environ`, 'utf8')).replaceAll('\0', '\n')
        if (environ.includes(`DSH_HOME=${root}`) || environ.includes(`DSH_HOME=${marker}`)) {
          matched = true
        }
      } catch {
        matched = false
      }
    }
    if (!matched) {
      try {
        const cwd = await readlink(`/proc/${entry}/cwd`)
        if (cwd === root || cwd.startsWith(marker)) matched = true
      } catch {
        matched = false
      }
    }
    if (matched) found.push({ pid: Number(entry), cmdline })
  }
  return found
}

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        reject(new AcceptanceError('failed to reserve a local port for the isolated service'))
        return
      }
      const { port } = address
      server.close((error) => {
        if (error) reject(error)
        else resolvePort(port)
      })
    })
  })
}

async function startIsolatedService(runRoot) {
  check(existsSync(FORMEM), `the formem checkout exists at ${sanitizeText(FORMEM)}`)
  const workspace = join(runRoot, 'ws')
  await mkdir(workspace, { recursive: true })
  const configPath = join(runRoot, 'reme.yaml')
  await writeFile(configPath, 'extends: default\nplugins:\n  - formem\n')
  const port = await freePort()
  const endpoint = `http://127.0.0.1:${String(port)}`
  const args = [
    'run',
    '--project',
    FORMEM,
    'reme',
    'start',
    `config=${configPath}`,
    `workspace_dir=${workspace}`,
    `service.port=${String(port)}`,
    'service.web_enabled=false',
    'service.mcp_enabled=false',
    'log_to_console=false',
    'log_to_file=false',
    'jobs.dream_cron.enabled=false',
    'jobs.resource_watch_loop.enabled=false',
    'jobs.proactive_refresh_cron.enabled=false',
    'timezone=UTC',
  ]
  const env = { ...process.env, NO_PROXY: PROXY_BYPASS, no_proxy: PROXY_BYPASS }
  const child = spawn('uv', args, {
    cwd: runRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  let output = ''
  let exit
  const append = (chunk) => {
    output = tail(output + String(chunk), OUTPUT_LIMIT)
  }
  child.stdout.on('data', append)
  child.stderr.on('data', append)
  const closePromise = new Promise((resolveClose) => {
    child.on('close', (code, signal) => {
      exit = { code, signal }
      resolveClose(exit)
    })
    child.on('error', (error) => {
      exit = { code: 1, signal: null, error }
      resolveClose(exit)
    })
  })
  const stop = async () => {
    if (exit !== undefined) return
    signalGroup(child.pid, 'SIGTERM')
    const closed = await Promise.race([
      closePromise.then(() => true),
      sleep(10_000).then(() => false),
    ])
    if (!closed) {
      signalGroup(child.pid, 'SIGKILL')
      await Promise.race([closePromise, sleep(5000)])
    }
  }
  try {
    const deadline = Date.now() + SERVICE_START_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (exit !== undefined) {
        throw new AcceptanceError(
          `the isolated ReMe service exited before /health_check succeeded: ${sanitizeText(tail(output))}`,
        )
      }
      const health = await tryPost(endpoint, 'health_check', {}, 2000)
      if (health.payload?.success === true) {
        return {
          endpoint,
          port,
          workspace,
          pid: child.pid,
          stop,
        }
      }
      await sleep(300)
    }
    throw new AcceptanceError(
      `the isolated ReMe service did not answer /health_check within ${String(SERVICE_START_TIMEOUT_MS / 1000)}s: ${sanitizeText(tail(output))}`,
    )
  } catch (error) {
    await stop().catch(() => undefined)
    throw error
  }
}

async function loadPlugin() {
  try {
    return await import(pathToFileURL(ENTRY).href)
  } catch (error) {
    throw new AcceptanceError(
      `cannot load the built plugin at ${ENTRY}: ${sanitizeText(String(error))}`,
    )
  }
}

async function prepareService(state) {
  if (state.options.endpoint === undefined) {
    console.log('[1/6] start an isolated ReMe service with the formem plugin')
    const service = await startIsolatedService(state.runRoot)
    state.service = service
    state.owned = true
    state.endpoint = service.endpoint
    state.workspace = service.workspace
    console.log(
      `  ..  service at ${endpointLabel(service.endpoint)} (port ${String(service.port)})`,
    )
  } else {
    console.log(`[1/6] use the existing ReMe service at ${endpointLabel(state.options.endpoint)}`)
    state.endpoint = state.options.endpoint
    state.owned = false
  }
  const health = await post(state.endpoint, 'health_check', {}, 10_000)
  check(health.success === true, 'health_check reports success')
  const envelope = await post(state.endpoint, 'app_config', {}, 15_000)
  check(envelope.success === true, 'app_config reports success')
  let config = envelope.answer
  if (typeof config === 'string') {
    try {
      config = JSON.parse(config)
    } catch {
      throw new AcceptanceError('app_config answer is not valid JSON')
    }
  }
  check(isRecord(config), 'app_config returns a service config object')
  check(
    Array.isArray(config.plugins) && config.plugins.includes('formem'),
    'the service enables the formem plugin',
  )
  const jobs = isRecord(config.jobs) ? config.jobs : {}
  check(isRecord(config.jobs), 'app_config reports its jobs')
  check(jobs.ingest_turn?.enabled === true, 'the ingest_turn job is enabled')
  check(jobs.episode_formation?.enabled === true, 'the episode_formation job is enabled')
  check(jobs.search_scoped?.enabled === true, 'the search_scoped job is enabled')
  check(jobs.index_update_loop?.enabled === true, 'the index_update_loop job is enabled')
  if (state.owned) {
    check(jobs.dream_cron?.enabled !== true, 'the isolated service disables dream_cron')
    check(
      jobs.resource_watch_loop?.enabled !== true,
      'the isolated service disables resource_watch_loop',
    )
    check(
      jobs.proactive_refresh_cron?.enabled !== true,
      'the isolated service disables proactive_refresh_cron',
    )
    check(config.timezone === 'UTC', 'the isolated service runs in UTC')
  }
  const workspace = resolve(String(config.workspace_dir ?? ''))
  check(existsSync(workspace), `the service workspace exists at ${sanitizeText(workspace)}`)
  state.workspace = await realpath(workspace)
  if (state.owned) {
    check(
      state.workspace === (await realpath(state.service.workspace)),
      'the isolated service uses the run workspace',
    )
  }
  state.config = {
    workspace: state.workspace,
    dailyDir:
      typeof config.daily_dir === 'string' && config.daily_dir !== '' ? config.daily_dir : 'daily',
    metadataDir:
      typeof config.metadata_dir === 'string' && config.metadata_dir !== ''
        ? config.metadata_dir
        : 'metadata',
    timezone:
      typeof config.timezone === 'string' && config.timezone !== '' ? config.timezone : 'UTC',
  }
  const dailyPath = resolve(state.workspace, state.config.dailyDir)
  const metadataPath = resolve(state.workspace, state.config.metadataDir)
  check(
    dailyPath === state.workspace || dailyPath.startsWith(`${state.workspace}${sep}`),
    'the daily directory resolves inside the service workspace',
  )
  check(
    metadataPath === state.workspace || metadataPath.startsWith(`${state.workspace}${sep}`),
    'the metadata directory resolves inside the service workspace',
  )
}

async function prepareHeadless(state) {
  state.home = await testHome(state.runRoot)
  check(existsSync(state.home), 'headless sessions use a throwaway DSH home')
}

function writePatch(directory, endpoint, ingestEnabled) {
  const patch = join(directory, `reme-${randomBytes(3).toString('hex')}.patch.yml`)
  const body = `- insert:\n    - id: reme\n      name: ${ENTRY}\n      config:\n        endpoint: ${JSON.stringify(endpoint)}\n        ingest:\n          enabled: ${String(ingestEnabled)}\n`
  return writeFile(patch, body).then(() => patch)
}

function searchHits(response) {
  const metadata = isRecord(response.metadata) ? response.metadata : {}
  const results = Array.isArray(metadata.results) ? metadata.results : []
  return results.filter((hit) => isRecord(hit))
}

function hitBodies(response) {
  return searchHits(response)
    .map((hit) => (typeof hit.text === 'string' ? hit.text : ''))
    .join('\n')
}

async function sessionFiles(home) {
  return (await walkFiles(join(home, 'sessions'))).filter((file) => file.endsWith('.jsonl.zstd'))
}

async function readInjections(files) {
  const bodies = []
  for (const file of files) {
    let text
    try {
      text = zstdDecompressSync(await readFile(file)).toString('utf8')
    } catch (error) {
      throw new AcceptanceError(
        `cannot decode session log ${sanitizeText(relative(process.cwd(), file))}: ${sanitizeText(String(error))}`,
      )
    }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      if (event.type !== 'user/message' || event.data?.source?.kind !== 'reme-memory') continue
      const blocks = Array.isArray(event.data.content) ? event.data.content : []
      bodies.push(
        blocks
          .filter((block) => isRecord(block) && block.type === 'text')
          .map((block) => String(block.text))
          .join('\n'),
      )
    }
  }
  return bodies
}

async function runHeadlessInspected(state, { endpoint = state.endpoint, prompt, cwd, ingest }) {
  const patch = await writePatch(state.home, endpoint, ingest)
  const before = await sessionFiles(state.home)
  const run = await runHeadless({
    home: state.home,
    patch,
    prompt,
    cwd,
    timeoutMs: LLM_TIMEOUT_MS,
  })
  const fresh = (await sessionFiles(state.home)).filter((file) => !before.includes(file))
  return { ...run, fresh, injections: await readInjections(fresh) }
}

function messageText(message) {
  if (!isRecord(message) || !Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => isRecord(block) && block.type === 'text')
    .map((block) => String(block.text))
    .join('\n')
}

function assertRecallInjections(
  bodies,
  { name, ownToken, otherToken, ownPath, otherPath, surface = 'the recall output' },
) {
  check(bodies.length > 0, `repo ${name}: ${surface} holds at least one reme-memory injection`)
  check(
    bodies.every((body) => !body.includes(otherToken)),
    `repo ${name}: no injection carries the other repo token`,
  )
  check(
    bodies.every((body) => !body.includes(otherPath)),
    `repo ${name}: no injection carries the other repo candidate path`,
  )
  check(
    bodies.some((body) => body.includes(ownToken) && hasPathSpan(body, ownPath)),
    `repo ${name}: an injection carries the answer and the candidate path:line span`,
  )
}

function assertNoInjection(session, { name, forbidden }) {
  check(session.injections.length === 0, `${name}: the session log holds no reme-memory injection`)
  const combined = `${session.stdout}\n${session.stderr}`
  check(
    forbidden.every((token) => !combined.includes(token)),
    `${name}: no stubbed or probe answer reaches the model output`,
  )
}

async function artifactSnapshot(state) {
  const evidenceDir = join(state.workspace, state.config.metadataDir, 'formem', 'events')
  const dailyDir = join(state.workspace, state.config.dailyDir)
  const evidence = (await walkFiles(evidenceDir))
    .map((file) => relative(state.workspace, file))
    .toSorted(byName)
  const candidates = (await walkFiles(dailyDir))
    .filter((file) => file.endsWith('.md'))
    .map((file) => relative(state.workspace, file))
    .toSorted(byName)
  return { evidence, candidates }
}

async function assertReadOnlySnapshot(state, before, what) {
  const after = await artifactSnapshot(state)
  const added = [
    ...after.evidence.filter((file) => !before.evidence.includes(file)),
    ...after.candidates.filter((file) => !before.candidates.includes(file)),
  ]
  const removed = [
    ...before.evidence.filter((file) => !after.evidence.includes(file)),
    ...before.candidates.filter((file) => !after.candidates.includes(file)),
  ]
  if (state.owned) {
    const unchanged =
      sameList(before.evidence, after.evidence) && sameList(before.candidates, after.candidates)
    const detail =
      added.length + removed.length === 0
        ? ''
        : ` (added: ${added.join(', ') || 'none'}; removed: ${removed.join(', ') || 'none'})`
    check(
      unchanged,
      `${what} left the isolated workspace evidence and candidates unchanged${detail}`,
    )
    return
  }
  const marked = []
  for (const file of added) {
    const raw = await readWorkspaceFile(
      state.workspace,
      join(state.workspace, file),
      'snapshot check',
    )
    if (raw === undefined) continue
    const text = raw.toString('utf8')
    if (state.markers.artifactMarkers.some((marker) => text.includes(marker))) marked.push(file)
  }
  check(
    marked.length === 0,
    `${what} added no probe-marked evidence or candidate${marked.length === 0 ? '' : ` (found: ${marked.join(', ')})`}`,
  )
}

async function evidenceRecords(state) {
  const directory = join(state.workspace, state.config.metadataDir, 'formem', 'events')
  const records = []
  for (const file of await walkFiles(directory)) {
    if (!file.endsWith('.json')) continue
    const raw = await readWorkspaceFile(state.workspace, file, 'evidence read')
    if (raw === undefined) continue
    let record
    try {
      record = JSON.parse(raw.toString('utf8'))
    } catch {
      continue
    }
    if (!isRecord(record)) continue
    const request = isRecord(record.request) ? record.request : {}
    const messages = Array.isArray(request.messages) ? request.messages : []
    const text = messages
      .map((message) => (isRecord(message) && typeof message.text === 'string' ? message.text : ''))
      .join('\n')
    records.push({
      file,
      record,
      text,
      eventId: typeof record.event_id === 'string' ? record.event_id : '',
      receivedAt: typeof record.received_at === 'string' ? record.received_at : '',
      cwd: typeof request.cwd === 'string' ? request.cwd : undefined,
    })
  }
  return records
}

async function sameRealPath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  try {
    return (await realpath(left)) === (await realpath(right))
  } catch {
    return false
  }
}

async function waitForEvidence(state, { token, label, repoRoot }) {
  return waitFor(
    async () => {
      const records = await evidenceRecords(state)
      for (const record of records) {
        if (!record.text.includes(token) || !record.text.includes(label)) continue
        if (record.cwd === undefined) continue
        if (await sameRealPath(record.cwd, repoRoot)) return record
      }
      return undefined
    },
    { what: `evidence for ${label}/${token}`, timeoutMs: PIPELINE_TIMEOUT_MS },
  )
}

function frontMatterValue(text, key) {
  const lines = text.split('\n')
  if (lines[0] !== '---') return undefined
  const end = lines.indexOf('---', 1)
  if (end < 0) return undefined
  for (const line of lines.slice(1, end)) {
    if (!line.startsWith(`${key}:`)) continue
    return line
      .slice(key.length + 1)
      .trim()
      .replaceAll(/^['"]|['"]$/gu, '')
  }
  return undefined
}

async function waitForIndexed(state, query, predicate, what) {
  return waitFor(
    async () => {
      const response = await post(
        state.endpoint,
        'search',
        { query, limit: 20, min_score: 0 },
        15_000,
      )
      if (response.success !== true) return undefined
      const hits = searchHits(response)
      return predicate(hits) ? hits : undefined
    },
    { what, timeoutMs: PIPELINE_TIMEOUT_MS, intervalMs: 500 },
  )
}

async function recordCandidate(state, evidence, { name, token, repoRoot }) {
  check(evidence !== undefined, `write ${name} reached ReMe as evidence`)
  check(evidence.eventId !== '', `write ${name} evidence carries an event id`)
  check(evidence.receivedAt !== '', `write ${name} evidence carries a receipt time`)
  const candidateRel = candidateRelativePath({
    eventId: evidence.eventId,
    receivedAt: evidence.receivedAt,
    dailyDir: state.config.dailyDir,
    timezone: state.config.timezone,
  })
  state.candidatePaths.add(candidateRel)
  check(
    evidence.text.includes(state.markers.label) && evidence.text.includes(token),
    `write ${name} evidence carries the label and token`,
  )
  check(
    await sameRealPath(evidence.cwd, repoRoot),
    `write ${name} evidence records the repo root as its cwd`,
  )
  const candidateAbs = workspacePath(state, candidateRel)
  await waitFor(async () => workspaceFileExists(state, candidateRel), {
    what: `candidate ${candidateRel}`,
    timeoutMs: PIPELINE_TIMEOUT_MS,
  })
  check(workspaceFileExists(state, candidateRel), `candidate ${name} formed at ${candidateRel}`)
  const text = await readFile(candidateAbs, 'utf8')
  check(
    text.includes(state.markers.label) && text.includes(token),
    `candidate ${name} keeps the label and token`,
  )
  check(frontMatterValue(text, 'kind') === 'episode', `candidate ${name} is an episode note`)
  check(
    await sameRealPath(frontMatterValue(text, 'workspace'), repoRoot),
    `candidate ${name} records the repo root as its workspace`,
  )
  check(
    frontMatterValue(text, 'evidence_event_id') === evidence.eventId,
    `candidate ${name} points back at its RawEvent`,
  )
  const hits = await waitForIndexed(
    state,
    token,
    (found) =>
      found.some((hit) => hit.path === candidateRel && String(hit.text ?? '').includes(token)),
    `candidate ${name} to become searchable`,
  )
  check(
    hits.some((hit) => hit.path === candidateRel && String(hit.text ?? '').includes(token)),
    `candidate ${name} is searchable in the global index`,
  )
  return candidateRel
}

async function assertUnscopedIndexSeesBoth(state) {
  const { label, tokenA, tokenB } = state.markers
  const hits = await waitForIndexed(
    state,
    label,
    (found) =>
      found.some(
        (hit) => hit.path === state.candidateA && String(hit.text ?? '').includes(tokenA),
      ) &&
      found.some((hit) => hit.path === state.candidateB && String(hit.text ?? '').includes(tokenB)),
    'both repo candidates in the unscoped index',
  )
  check(
    hits.some((hit) => hit.path === state.candidateA && String(hit.text ?? '').includes(tokenA)),
    'the unscoped index finds candidate A by the shared label',
  )
  check(
    hits.some((hit) => hit.path === state.candidateB && String(hit.text ?? '').includes(tokenB)),
    'the unscoped index finds candidate B by the shared label',
  )
  check(
    hits.some((hit) => hit.path === state.candidateA) &&
      hits.some((hit) => hit.path === state.candidateB),
    'unscoped search returns both repos, so the scope filter is observable',
  )
}

async function createProbeRepos(state) {
  const base = join(state.runRoot, 'repos')
  const repoA = join(base, `repo-a-${state.markers.run}`)
  const repoB = join(base, `repo-b-${state.markers.run}`)
  await mkdir(join(repoA, '.git'), { recursive: true })
  await mkdir(join(repoA, 'src', 'nested'), { recursive: true })
  await mkdir(join(repoB, '.git'), { recursive: true })
  await mkdir(join(repoB, 'pkg'), { recursive: true })
  const rootA = await realpath(repoA)
  const rootB = await realpath(repoB)
  state.repos = {
    a: { root: rootA, subdir: await realpath(join(repoA, 'src', 'nested')) },
    b: { root: rootB, subdir: await realpath(join(repoB, 'pkg')) },
  }
  check(
    existsSync(join(rootA, '.git')) && existsSync(join(rootB, '.git')),
    'two probe repositories each have their own .git',
  )
}

async function writeTurn(state, { name, repoRoot, token, otherToken, otherPath }) {
  const prompt = buildWritePrompt(state.markers.label, token)
  const session = await runHeadlessInspected(state, { prompt, cwd: repoRoot, ingest: true })
  if (session.code === 0) state.expectedEvents += 1
  check(session.code === 0, `write ${name} headless run exits cleanly with ingest enabled`)
  check(session.fresh.length > 0, `write ${name} wrote a session log`)
  check(
    session.injections.every(
      (body) =>
        !body.includes(otherToken) && (otherPath === undefined || !body.includes(otherPath)),
    ),
    `write ${name} session injects nothing from the other repo`,
  )
  const evidence = await waitForEvidence(state, {
    token,
    label: state.markers.label,
    repoRoot,
  })
  return recordCandidate(state, evidence, { name, token, repoRoot })
}

async function runWriteTurns(state) {
  console.log('[2/6] create two probe repositories and write one real headless turn into each')
  await createProbeRepos(state)
  const { a, b } = state.repos
  const { tokenA, tokenB } = state.markers
  const candidateA = await writeTurn(state, {
    name: 'A',
    repoRoot: a.root,
    token: tokenA,
    otherToken: tokenB,
    otherPath: undefined,
  })
  state.candidateA = candidateA
  const candidateB = await writeTurn(state, {
    name: 'B',
    repoRoot: b.root,
    token: tokenB,
    otherToken: tokenA,
    otherPath: candidateA,
  })
  state.candidateB = candidateB
  state.candidatePaths.add(candidateA)
  state.candidatePaths.add(candidateB)
  await assertUnscopedIndexSeesBoth(state)
}

async function seedSyntheticTurn(state, { name, repoRoot, token }) {
  const payload = {
    v: 1,
    session_id: `reme-accept-${state.markers.run}-${name.toLowerCase()}`,
    turn: 1,
    cwd: repoRoot,
    messages: [
      { role: 'user', text: buildWritePrompt(state.markers.label, token) },
      {
        role: 'assistant',
        text: `记住了：唯一标记 ${state.markers.label} 对应的 verification token 是 ${token}。`,
      },
    ],
  }
  const response = await post(state.endpoint, 'ingest_turn', payload, 30_000)
  check(response.success === true, `synthetic ingest ${name} reports success`)
  check(
    isRecord(response.answer) && response.answer.status === 'accepted',
    `synthetic ingest ${name} is accepted`,
  )
  state.expectedEvents += 1
  const evidence = await waitForEvidence(state, {
    token,
    label: state.markers.label,
    repoRoot,
  })
  return recordCandidate(state, evidence, { name, token, repoRoot })
}

async function seedSyntheticTurns(state) {
  console.log('[2/6] create two probe repositories and seed one synthetic turn into each')
  await createProbeRepos(state)
  const { a, b } = state.repos
  const { tokenA, tokenB } = state.markers
  state.candidateA = await seedSyntheticTurn(state, {
    name: 'A',
    repoRoot: a.root,
    token: tokenA,
  })
  state.candidateB = await seedSyntheticTurn(state, {
    name: 'B',
    repoRoot: b.root,
    token: tokenB,
  })
  state.candidatePaths.add(state.candidateA)
  state.candidatePaths.add(state.candidateB)
  await assertUnscopedIndexSeesBoth(state)
}

function scopeOf(response) {
  if (!isRecord(response.metadata) || !isRecord(response.metadata.scope)) return undefined
  return response.metadata.scope
}

function assertScopeReceipt(state, response, { cwd, owner, included, episodes, label }) {
  const scope = scopeOf(response)
  check(scope !== undefined, `${label}: metadata.scope is present`)
  check(scope.applied === true, `${label}: scope.applied is true`)
  check(scope.cwd === cwd, `${label}: scope.cwd echoes the requesting directory`)
  check(scope.owner === owner, `${label}: scope.owner is ${String(owner)}`)
  check(scope.included === included, `${label}: scope.included is ${String(included)}`)
  if (state.owned) {
    check(scope.episodes === episodes, `${label}: scope.episodes is ${String(episodes)}`)
  } else {
    check(scope.episodes >= episodes, `${label}: scope.episodes covers both probe candidates`)
  }
}

async function verifyScopedService(state) {
  const { label, tokenA, tokenB } = state.markers
  const { a, b } = state.repos
  const ownerA = `repo:${a.root}`
  const ownerB = `repo:${b.root}`

  const fromA = await post(
    state.endpoint,
    'search_scoped',
    { query: label, limit: 20, min_score: 0, cwd: a.subdir },
    15_000,
  )
  check(fromA.success === true, 'search_scoped from repo A reports success')
  assertScopeReceipt(state, fromA, {
    cwd: a.subdir,
    owner: ownerA,
    included: 1,
    episodes: 2,
    label: 'repo A scope',
  })
  check(
    searchHits(fromA).some((hit) => hit.path === state.candidateA),
    'repo A scoped search returns candidate A',
  )
  check(
    searchHits(fromA).every((hit) => hit.path !== state.candidateB),
    'repo A scoped search excludes candidate B',
  )
  check(hitBodies(fromA).includes(tokenA), 'repo A scoped search carries token A')
  check(!hitBodies(fromA).includes(tokenB), 'repo A scoped search excludes token B')
  check(String(fromA.answer ?? '').includes(tokenA), 'repo A scoped answer carries token A')
  check(!String(fromA.answer ?? '').includes(tokenB), 'repo A scoped answer excludes token B')

  const fromB = await post(
    state.endpoint,
    'search_scoped',
    { query: label, limit: 20, min_score: 0, cwd: b.subdir },
    15_000,
  )
  check(fromB.success === true, 'search_scoped from repo B reports success')
  assertScopeReceipt(state, fromB, {
    cwd: b.subdir,
    owner: ownerB,
    included: 1,
    episodes: 2,
    label: 'repo B scope',
  })
  check(
    searchHits(fromB).some((hit) => hit.path === state.candidateB),
    'repo B scoped search returns candidate B',
  )
  check(
    searchHits(fromB).every((hit) => hit.path !== state.candidateA),
    'repo B scoped search excludes candidate A',
  )
  check(hitBodies(fromB).includes(tokenB), 'repo B scoped search carries token B')
  check(!hitBodies(fromB).includes(tokenA), 'repo B scoped search excludes token A')
  check(String(fromB.answer ?? '').includes(tokenB), 'repo B scoped answer carries token B')
  check(!String(fromB.answer ?? '').includes(tokenA), 'repo B scoped answer excludes token A')

  const missingCwd = await post(
    state.endpoint,
    'search_scoped',
    { query: label, limit: 20, min_score: 0 },
    15_000,
  )
  check(missingCwd.success === true, 'search_scoped without cwd reports success')
  assertScopeReceipt(state, missingCwd, {
    cwd: '',
    owner: null,
    included: 0,
    episodes: 2,
    label: 'missing cwd scope',
  })
  check(
    !hitBodies(missingCwd).includes(tokenA) && !hitBodies(missingCwd).includes(tokenB),
    'missing cwd recalls no episode token',
  )
  check(
    searchHits(missingCwd).every(
      (hit) => hit.path !== state.candidateA && hit.path !== state.candidateB,
    ),
    'missing cwd admits no episode candidate',
  )

  const missingDir = join(a.root, 'missing-subdirectory')
  const fromMissing = await post(
    state.endpoint,
    'search_scoped',
    { query: label, limit: 20, min_score: 0, cwd: missingDir },
    15_000,
  )
  check(fromMissing.success === true, 'search_scoped from a missing directory reports success')
  assertScopeReceipt(state, fromMissing, {
    cwd: missingDir,
    owner: null,
    included: 0,
    episodes: 2,
    label: 'unconfirmed directory scope',
  })
  check(
    !hitBodies(fromMissing).includes(tokenA) && !hitBodies(fromMissing).includes(tokenB),
    'an unconfirmed directory recalls no episode token',
  )
  check(
    searchHits(fromMissing).every(
      (hit) => hit.path !== state.candidateA && hit.path !== state.candidateB,
    ),
    'an unconfirmed directory admits no episode candidate',
  )
}

async function recallFromRepo(state, { name, own, ownToken, otherToken, ownPath, otherPath }) {
  const prompt = buildRecallPrompt(state.markers.label)
  check(
    !prompt.includes(ownToken) && !prompt.includes(otherToken),
    `the recall prompt for repo ${name} carries only the shared label`,
  )
  const before = await artifactSnapshot(state)
  const session = await runHeadlessInspected(state, { prompt, cwd: own.subdir, ingest: false })
  check(session.code === 0, `headless recall from repo ${name} exits cleanly`)
  check(session.fresh.length > 0, `headless recall from repo ${name} wrote a session log`)
  check(
    session.stdout.includes(ownToken),
    `headless recall from repo ${name} answers token ${name} from memory`,
  )
  check(
    !session.stdout.includes(otherToken),
    `headless recall from repo ${name} omits the other repo token`,
  )
  assertRecallInjections(session.injections, {
    name,
    ownToken,
    otherToken,
    ownPath,
    otherPath,
    surface: 'the session log',
  })
  await assertReadOnlySnapshot(state, before, `headless recall from repo ${name}`)
  state.injectionCounts[`read${name}`] = session.injections.length
}

function assertRecallMessage(message, { name, ownToken, otherToken, ownPath, otherPath }) {
  check(message !== undefined, `the plugin recall from repo ${name} produces an injection`)
  check(
    message.source?.kind === 'reme-memory',
    `the plugin recall from repo ${name} uses source.kind=reme-memory`,
  )
  assertRecallInjections([messageText(message)], {
    name,
    ownToken,
    otherToken,
    ownPath,
    otherPath,
  })
}

async function pluginRecall(plugin, { endpoint, prompt, cwd, timeoutMs }) {
  const client = new plugin.ReMeClient(endpoint)
  const config = plugin.Config({
    limit: 5,
    minScore: 0,
    timeoutMs,
    maxHits: 8,
    maxItemChars: 640,
    maxTotalChars: 4000,
    minPromptChars: 7,
  })
  const decision = {
    kind: 'enter',
    messages: [
      {
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: prompt }],
      },
    ],
  }
  const logs = []
  const message = await plugin.recallFor(
    {
      decision,
      messages: [],
      step: 1,
      cwd,
      signal: AbortSignal.timeout(30_000),
    },
    {
      client,
      config,
      log: (...args) => logs.push(args.map(String).join(' ')),
    },
  )
  return { message, logs }
}

async function startStub(mode, markers) {
  const requests = []
  const served = []
  let hitsServed = 0
  const server = createHttpServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += String(chunk)
    })
    request.on('end', () => {
      const url = request.url ?? ''
      requests.push({ method: request.method, url, body })
      let parsed
      try {
        parsed = JSON.parse(body)
      } catch {
        parsed = undefined
      }
      const hit = {
        text: `唯一标记 ${markers.label} 对应的 verification token 是 ${markers.stubToken}。`,
        path: markers.stubPath,
        start_line: 2,
        end_line: 3,
        scores: { score: 0.99 },
      }
      const requestCwd = isRecord(parsed) && typeof parsed.cwd === 'string' ? parsed.cwd : ''
      const validScope = {
        applied: true,
        cwd: requestCwd,
        owner: requestCwd === '' ? null : `repo:${requestCwd}`,
        episodes: 1,
        included: 1,
      }
      const metadata =
        mode === 'valid'
          ? { results: [hit], scope: validScope }
          : mode === 'legacy'
            ? { results: [hit] }
            : {
                results: [hit],
                scope: {
                  applied: true,
                  cwd: `${requestCwd}/elsewhere`,
                  owner: 'repo:/tmp/reme-accept-elsewhere',
                  episodes: 1,
                  included: 1,
                },
              }
      if (url === '/search_scoped' || url === '/search') hitsServed += 1
      served.push({ url, requestCwd, scope: metadata.scope })
      response.writeHead(200, {
        'content-type': 'application/json',
        connection: 'close',
      })
      response.end(
        JSON.stringify({
          success: true,
          answer: `stub answer ${markers.stubToken}`,
          metadata,
        }),
      )
    })
  })
  await new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new AcceptanceError('the HTTP stub failed to bind a local port')
  }
  const endpoint = `http://127.0.0.1:${String(address.port)}`
  const close = () =>
    new Promise((resolveClose) => {
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
      server.close(() => {
        resolveClose()
      })
    })
  return { mode, endpoint, requests, served, close, hitsServed: () => hitsServed }
}

function assertStubTraffic(stub, { prompt, cwd, name }) {
  const searches = stub.requests.filter((request) => request.url === '/search_scoped')
  check(searches.length > 0, `${name}: the stub received a /search_scoped request`)
  check(
    stub.requests.every((request) => request.url === '/search_scoped'),
    `${name}: the plugin neither fell back to /search nor sent /ingest_turn`,
  )
  const payloads = searches.map((request) => {
    try {
      return JSON.parse(request.body)
    } catch {
      return undefined
    }
  })
  check(
    payloads.every(
      (payload) => isRecord(payload) && payload.query === prompt && payload.cwd === cwd,
    ),
    `${name}: the request carries the query and the session cwd`,
  )
  check(
    payloads.every(
      (payload) =>
        isRecord(payload) &&
        typeof payload.limit === 'number' &&
        typeof payload.min_score === 'number',
    ),
    `${name}: the request carries limit and min_score`,
  )
  check(stub.hitsServed() > 0, `${name}: the stub answered with hits`)
  if (stub.mode === 'legacy') {
    check(
      stub.served.every((item) => item.scope === undefined),
      `${name}: hits were served without metadata.scope`,
    )
  } else if (stub.mode === 'mismatch') {
    check(
      stub.served.every(
        (item) =>
          isRecord(item.scope) && item.scope.applied === true && item.scope.cwd !== item.requestCwd,
      ),
      `${name}: hits were served with scope.applied=true and a non-matching cwd`,
    )
  } else {
    check(
      stub.served.every(
        (item) =>
          isRecord(item.scope) && item.scope.applied === true && item.scope.cwd === item.requestCwd,
      ),
      `${name}: hits were served with a matching scope receipt`,
    )
  }
}

async function runStubHeadless(state, { mode, prompt, cwd }) {
  const stub = await startStub(mode, state.markers)
  const name = `${mode}-scope stub`
  try {
    const before = await artifactSnapshot(state)
    const session = await runHeadlessInspected(state, {
      endpoint: stub.endpoint,
      prompt,
      cwd,
      ingest: false,
    })
    check(session.code === 0, `headless run against the ${name} exits cleanly`)
    check(session.fresh.length > 0, `the ${name} run wrote a session log`)
    assertStubTraffic(stub, { prompt, cwd, name })
    assertNoInjection(session, { name, forbidden: state.markers.answerTokens })
    await assertReadOnlySnapshot(state, before, `the ${name} session`)
    state.injectionCounts[mode] = session.injections.length
  } finally {
    await stub.close()
  }
}

async function runDegradationHeadless(state) {
  console.log('[5/6] degradation: legacy service, mismatched scope, unreachable endpoint')
  const prompt = buildRecallPrompt(state.markers.label)
  const cwd = state.repos.a.subdir
  await runStubHeadless(state, { mode: 'legacy', prompt, cwd })
  await runStubHeadless(state, { mode: 'mismatch', prompt, cwd })
  const before = await artifactSnapshot(state)
  const session = await runHeadlessInspected(state, {
    endpoint: DEAD_ENDPOINT,
    prompt,
    cwd,
    ingest: false,
  })
  check(session.code === 0, 'headless run against an unreachable endpoint exits cleanly')
  check(session.fresh.length > 0, 'the unreachable-endpoint run wrote a session log')
  assertNoInjection(session, {
    name: 'unreachable endpoint',
    forbidden: state.markers.answerTokens,
  })
  check(
    !ERROR_PATTERN.test(`${session.stdout}\n${session.stderr}`),
    'the unreachable endpoint surfaces no plugin error to the user',
  )
  await assertReadOnlySnapshot(state, before, 'the unreachable-endpoint session')
  state.injectionCounts.dead = session.injections.length
}

async function runHeadlessReadProbes(state) {
  console.log('[4/6] read-only real headless recall from each repository subdirectory')
  const { tokenA, tokenB } = state.markers
  await recallFromRepo(state, {
    name: 'A',
    own: state.repos.a,
    ownToken: tokenA,
    otherToken: tokenB,
    ownPath: state.candidateA,
    otherPath: state.candidateB,
  })
  await recallFromRepo(state, {
    name: 'B',
    own: state.repos.b,
    ownToken: tokenB,
    otherToken: tokenA,
    ownPath: state.candidateB,
    otherPath: state.candidateA,
  })
  await runDegradationHeadless(state)
  check(
    state.injectionCounts.legacy === 0 &&
      state.injectionCounts.mismatch === 0 &&
      state.injectionCounts.dead === 0,
    'every degradation session logged zero reme-memory injections',
  )
}

async function runPluginProbes(state) {
  console.log('[4/6] read-only probes through the built plugin (no model call)')
  const plugin = await loadPlugin()
  const prompt = buildRecallPrompt(state.markers.label)
  const { tokenA, tokenB } = state.markers
  const before = await artifactSnapshot(state)
  const fromA = await pluginRecall(plugin, {
    endpoint: state.endpoint,
    prompt,
    cwd: state.repos.a.subdir,
    timeoutMs: 5000,
  })
  assertRecallMessage(fromA.message, {
    name: 'A',
    ownToken: tokenA,
    otherToken: tokenB,
    ownPath: state.candidateA,
    otherPath: state.candidateB,
  })
  const fromB = await pluginRecall(plugin, {
    endpoint: state.endpoint,
    prompt,
    cwd: state.repos.b.subdir,
    timeoutMs: 5000,
  })
  assertRecallMessage(fromB.message, {
    name: 'B',
    ownToken: tokenB,
    otherToken: tokenA,
    ownPath: state.candidateB,
    otherPath: state.candidateA,
  })
  const withoutCwd = await pluginRecall(plugin, {
    endpoint: state.endpoint,
    prompt,
    cwd: '',
    timeoutMs: 5000,
  })
  check(
    withoutCwd.message === undefined,
    'a plugin recall without a session directory injects nothing',
  )
  await assertReadOnlySnapshot(state, before, 'the plugin read probes')
  state.injectionCounts.readA = 1
  state.injectionCounts.readB = 1
  state.injectionCounts.withoutCwd = 0
  await runDegradationPlugin(state, plugin)
}

async function runDegradationPlugin(state, plugin) {
  console.log('[5/6] degradation probes through the built plugin (no model call)')
  const prompt = buildRecallPrompt(state.markers.label)
  const cwd = state.repos.a.subdir
  for (const mode of ['valid', 'legacy', 'mismatch']) {
    const stub = await startStub(mode, state.markers)
    const name = `${mode}-scope stub`
    try {
      const before = await artifactSnapshot(state)
      const { message } = await pluginRecall(plugin, {
        endpoint: stub.endpoint,
        prompt,
        cwd,
        timeoutMs: 5000,
      })
      assertStubTraffic(stub, { prompt, cwd, name })
      if (mode === 'valid') {
        assertRecallMessage(message, {
          name: 'valid stub',
          ownToken: state.markers.stubToken,
          otherToken: state.markers.tokenA,
          ownPath: state.markers.stubPath,
          otherPath: state.candidateA,
        })
        state.injectionCounts.validStub = 1
      } else {
        check(
          message === undefined,
          `${name}: the plugin injects nothing when scope is unconfirmed`,
        )
        state.injectionCounts[mode] = 0
      }
      await assertReadOnlySnapshot(state, before, `the ${name} plugin probe`)
    } finally {
      await stub.close()
    }
  }
  const before = await artifactSnapshot(state)
  let message
  try {
    const result = await pluginRecall(plugin, {
      endpoint: DEAD_ENDPOINT,
      prompt,
      cwd,
      timeoutMs: 1500,
    })
    message = result.message
  } catch (error) {
    throw new AcceptanceError(
      `plugin recall against an unreachable endpoint threw: ${sanitizeText(String(error))}`,
    )
  }
  check(message === undefined, 'plugin recall against an unreachable endpoint injects nothing')
  await assertReadOnlySnapshot(state, before, 'the unreachable-endpoint plugin probe')
  state.injectionCounts.dead = 0
}

async function runScenarios(state) {
  await prepareService(state)
  if (state.options.skipLlm) {
    await seedSyntheticTurns(state)
  } else {
    await prepareHeadless(state)
    await runWriteTurns(state)
  }
  console.log('[3/6] verify the scoped recall contract at the service boundary')
  await verifyScopedService(state)
  if (state.options.skipLlm) await runPluginProbes(state)
  else await runHeadlessReadProbes(state)
}

async function findEvidenceArtifacts(state) {
  const directory = join(state.workspace, state.config.metadataDir, 'formem', 'events')
  const matches = []
  for (const file of await walkFiles(directory)) {
    if (!file.endsWith('.json')) continue
    const raw = await readWorkspaceFile(state.workspace, file, 'cleanup evidence')
    if (raw === undefined) continue
    const text = raw.toString('utf8')
    if (!state.markers.artifactMarkers.some((marker) => text.includes(marker))) continue
    let record
    try {
      record = JSON.parse(text)
    } catch {
      record = undefined
    }
    matches.push({ file, record: isRecord(record) ? record : undefined })
  }
  return matches
}

async function findCandidateArtifacts(state) {
  const directory = join(state.workspace, state.config.dailyDir)
  const matches = []
  for (const file of await walkFiles(directory)) {
    if (!file.endsWith('.md')) continue
    const raw = await readWorkspaceFile(state.workspace, file, 'cleanup candidate')
    if (raw === undefined) continue
    const text = raw.toString('utf8')
    if (!state.markers.artifactMarkers.some((marker) => text.includes(marker))) continue
    if (basename(file).startsWith('episode-') || text.includes('kind: episode')) matches.push(file)
  }
  return matches
}

async function probeCleanupIndex(state) {
  const queries = [state.markers.label, state.markers.tokenA, state.markers.tokenB]
  const dirty = new Set()
  for (const query of queries) {
    const response = await post(
      state.endpoint,
      'search',
      { query, limit: 20, min_score: 0 },
      15_000,
    )
    const hits = requireSearchHits(response, `cleanup search for ${query}`)
    for (const hit of hits) {
      const marked = state.markers.artifactMarkers.some((marker) => hit.text.includes(marker))
      if (marked || state.candidatePaths.has(hit.path)) dirty.add(hit.path)
    }
  }
  return [...dirty]
}

async function scanWorkspaceMarkers(state) {
  return scanWorkspaceForMarkers(state.workspace, state.markers.artifactMarkers)
}

async function sweepProbeArtifacts(state, tracker) {
  let found = 0
  for (const match of await findEvidenceArtifacts(state)) {
    found += 1
    tracker.removedEvidence.add(match.file)
    let eventId
    let candidateRel
    if (match.record !== undefined) {
      const value = match.record.event_id
      const receivedAt = match.record.received_at
      if (typeof value === 'string' && value !== '' && typeof receivedAt === 'string') {
        eventId = value
        try {
          candidateRel = candidateRelativePath({
            eventId,
            receivedAt,
            dailyDir: state.config.dailyDir,
            timezone: state.config.timezone,
          })
          state.candidatePaths.add(candidateRel)
        } catch {
          candidateRel = undefined
        }
      }
    }
    if (eventId === undefined) tracker.observedEvents.add(match.file)
    else {
      tracker.removedEventIds.add(eventId)
      tracker.observedEvents.add(eventId)
    }
    await rm(match.file, { force: true })
    if (candidateRel !== undefined && (await removeWorkspaceFile(state, candidateRel))) {
      found += 1
      tracker.removedCandidates.add(workspacePath(state, candidateRel))
    }
  }
  for (const file of await findCandidateArtifacts(state)) {
    found += 1
    state.candidatePaths.add(relative(state.workspace, file))
    tracker.removedCandidates.add(file)
    await rm(file, { force: true })
  }
  for (const candidateRel of state.candidatePaths) {
    if (!(await removeWorkspaceFile(state, candidateRel))) continue
    found += 1
    tracker.removedCandidates.add(workspacePath(state, candidateRel))
  }
  return found
}

export async function cleanupProbes(state) {
  const tracker = {
    removedEventIds: new Set(),
    observedEvents: new Set(),
    removedEvidence: new Set(),
    removedCandidates: new Set(),
  }
  let lastActivityAt = Date.now()
  let residuals = []
  let dirtyPaths = []
  let clean = false
  const deadline = Date.now() + CLEANUP_DEADLINE_MS
  while (Date.now() < deadline) {
    const found = await sweepProbeArtifacts(state, tracker)
    if (found > 0) {
      lastActivityAt = Date.now()
      await sleep(300)
      continue
    }
    if (tracker.observedEvents.size < state.expectedEvents) {
      await sleep(300)
      continue
    }
    residuals = await scanWorkspaceMarkers(state)
    if (residuals.length > 0) {
      lastActivityAt = Date.now()
      await sleep(500)
      continue
    }
    dirtyPaths = await probeCleanupIndex(state)
    if (dirtyPaths.length > 0) {
      await sleep(500)
      continue
    }
    if (Date.now() - lastActivityAt >= CLEANUP_SETTLE_MS) {
      const late = await sweepProbeArtifacts(state, tracker)
      if (late > 0) {
        lastActivityAt = Date.now()
        continue
      }
      clean = true
      break
    }
    await sleep(300)
  }
  if (!clean) {
    const evidenceLeft = await findEvidenceArtifacts(state)
    const candidatesLeft = await findCandidateArtifacts(state)
    const remaining = [...state.candidatePaths].filter((candidate) =>
      workspaceFileExists(state, candidate),
    )
    throw new AcceptanceError(
      `cleanup did not converge within ${String(CLEANUP_DEADLINE_MS / 1000)}s (evidence=${String(evidenceLeft.length)}, candidates=${String(candidatesLeft.length + remaining.length)}, observed=${String(tracker.observedEvents.size)}/${String(state.expectedEvents)}, diskResiduals=${String(residuals.length)}, indexDirty=${String(dirtyPaths.length)})`,
    )
  }
  const evidenceLeft = await findEvidenceArtifacts(state)
  const candidatesLeft = await findCandidateArtifacts(state)
  check(evidenceLeft.length === 0, 'cleanup removed every probe evidence file')
  check(candidatesLeft.length === 0, 'cleanup removed every probe candidate file')
  check(
    tracker.observedEvents.size >= state.expectedEvents,
    `cleanup observed every expected probe delivery (${String(tracker.observedEvents.size)}/${String(state.expectedEvents)})`,
  )
  check(
    [...state.candidatePaths].every((candidate) => !workspaceFileExists(state, candidate)),
    'every probe candidate is gone from disk',
  )
  check(residuals.length === 0, 'the workspace disk carries no probe marker')
  check(dirtyPaths.length === 0, 'the unscoped search index holds no probe token or candidate path')
  state.cleanup = {
    observed: tracker.observedEvents.size,
    expected: state.expectedEvents,
    removedEventIds: [...tracker.removedEventIds],
    removedEvidence: tracker.removedEvidence.size,
    removedCandidates: tracker.removedCandidates.size,
    indexClean: true,
    diskResiduals: 0,
  }
  console.log(
    `  ..  cleanup removed ${String(tracker.observedEvents.size)} evidence record(s) and ${String(tracker.removedCandidates.size)} candidate file(s)`,
  )
}

async function teardown(state, cleanupSucceeded) {
  const problems = []
  if (state.service !== undefined) {
    try {
      await state.service.stop()
    } catch (error) {
      problems.push(`isolated service stop failed: ${sanitizeText(String(error))}`)
    }
  }
  if (
    state.owned &&
    state.service !== undefined &&
    cleanupSucceeded &&
    state.workspace !== undefined
  ) {
    try {
      const residuals = await scanWorkspaceMarkers(state)
      if (residuals.length > 0) {
        problems.push(
          `the persisted service index still carries probe markers: ${residuals.map((item) => item.path).join(', ')}`,
        )
      } else {
        console.log('  ok  the persisted service index snapshot is free of probe markers')
      }
    } catch (error) {
      problems.push(`post-shutdown disk verification failed: ${sanitizeText(String(error))}`)
    }
  }
  try {
    await rm(state.runRoot, { recursive: true, force: true })
  } catch (error) {
    problems.push(`run temp directory removal failed: ${sanitizeText(String(error))}`)
  }
  let residuals = []
  try {
    residuals = await processesReferencing(state.runRoot)
    if (residuals.length > 0) {
      for (const item of residuals) {
        try {
          process.kill(item.pid, 'SIGKILL')
        } catch {
          continue
        }
      }
      await sleep(500)
      residuals = await processesReferencing(state.runRoot)
    }
  } catch (error) {
    problems.push(`residual process check failed: ${sanitizeText(String(error))}`)
  }
  const tempRemoved = !existsSync(state.runRoot)
  let portClosed = true
  if (state.owned && state.endpoint !== undefined) {
    const health = await tryPost(state.endpoint, 'health_check', {}, 1000)
    portClosed = health.payload?.success !== true
  }
  let groupAlive = false
  if (state.owned && state.service?.pid !== undefined) {
    groupAlive = processGroupAlive(state.service.pid)
    if (groupAlive) {
      signalGroup(state.service.pid, 'SIGKILL')
      await sleep(500)
      groupAlive = processGroupAlive(state.service.pid)
    }
  }
  state.teardown = {
    tempRemoved,
    residualProcesses: residuals.length,
    portClosed: state.owned ? portClosed : undefined,
    groupAlive: state.owned ? groupAlive : undefined,
  }
  check(tempRemoved, 'the run temp directory was removed')
  check(residuals.length === 0, 'no process keeps the run temp directory alive')
  if (state.owned) {
    check(portClosed, 'the isolated service port no longer answers')
    check(!groupAlive, 'the isolated service process group is gone')
  }
  if (problems.length > 0) throw new AcceptanceError(problems.join('; '))
}

function printSummary(state) {
  const { markers, options } = state
  const counts = state.injectionCounts
  console.log('[summary]')
  console.log(`  mode: ${options.skipLlm ? 'skip-llm' : 'headless'}`)
  console.log(
    `  endpoint: ${endpointLabel(state.endpoint)}${state.owned ? ' (isolated)' : ' (existing)'}`,
  )
  console.log(`  label: ${markers.label}`)
  console.log(`  answers: A=${markers.tokenA} B=${markers.tokenB}`)
  console.log(`  candidates: A=${state.candidateA} B=${state.candidateB}`)
  console.log(
    `  injections: recallA=${String(counts.readA ?? 0)} recallB=${String(counts.readB ?? 0)} legacyStub=${String(counts.legacy ?? 0)} mismatchStub=${String(counts.mismatch ?? 0)} unreachable=${String(counts.dead ?? 0)}`,
  )
  if (counts.validStub !== undefined) console.log(`  validStub=${String(counts.validStub)}`)
  if (state.cleanup !== undefined) {
    console.log(
      `  cleanup: evidence=${String(state.cleanup.observed)} candidateFiles=${String(state.cleanup.removedCandidates)} diskResiduals=${String(state.cleanup.diskResiduals)} indexClean=${String(state.cleanup.indexClean)}`,
    )
  }
  if (state.teardown !== undefined) {
    console.log(
      `  teardown: tempRemoved=${String(state.teardown.tempRemoved)} residualProcesses=${String(state.teardown.residualProcesses)} portClosed=${state.owned ? String(state.teardown.portClosed) : 'n/a'}`,
    )
  }
}

async function execute(options) {
  const runRoot = await realpath(await mkdtemp(join(tmpdir(), 'reme-accept-')))
  const state = {
    options,
    runRoot,
    markers: makeMarkers(),
    owned: false,
    endpoint: undefined,
    service: undefined,
    workspace: undefined,
    config: undefined,
    home: undefined,
    repos: undefined,
    candidateA: undefined,
    candidateB: undefined,
    candidatePaths: new Set(),
    expectedEvents: 0,
    injectionCounts: {},
    cleanup: undefined,
    teardown: undefined,
  }
  let failure
  let cleanupFailure
  let compositionFailure
  let teardownFailure
  try {
    try {
      await runScenarios(state)
    } catch (error) {
      failure = error
    }
    if (state.workspace !== undefined && state.endpoint !== undefined) {
      console.log('[6/6] clean up probe evidence and candidates, then verify disk and index')
      try {
        await cleanupProbes(state)
      } catch (error) {
        cleanupFailure = error
      }
    }
    if (failure === undefined && cleanupFailure === undefined && !options.skipComposition) {
      try {
        await checkComposition(compositionTarget(options))
      } catch (error) {
        compositionFailure = error
      }
    }
  } finally {
    try {
      await teardown(state, cleanupFailure === undefined)
    } catch (error) {
      teardownFailure = error
    }
  }
  const failures = [failure, cleanupFailure, compositionFailure, teardownFailure].filter(
    (error) => error !== undefined,
  )
  if (failures.length > 0) {
    const message = failures
      .map((error) =>
        error instanceof AcceptanceError ? error.message : sanitizeText(String(error)),
      )
      .join('; ')
    throw new AcceptanceError(message)
  }
  printSummary(state)
  console.log('reme acceptance passed')
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  check(existsSync(ENTRY), `${ENTRY} exists (run pnpm -C packages/reme run build first)`)
  await execute(options)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main()
  } catch (error) {
    const message = error instanceof AcceptanceError ? error.message : sanitizeText(String(error))
    console.error(`reme-accept: ${message}`)
    process.exitCode = 1
  }
}
