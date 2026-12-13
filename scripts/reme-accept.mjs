#!/usr/bin/env node
/** @module scripts/reme-accept */

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

const ROOT = join(import.meta.dirname, '..')
const ENTRY = join(ROOT, 'packages/reme/lib/index.js')
const DEFAULT_ENDPOINT = 'http://127.0.0.1:2333'
const DEAD_ENDPOINT = 'http://127.0.0.1:1'
const DSH_WEB_UNIT = join(homedir(), '.config/systemd/user/dsh-web.service')
const PROMPT = '你的长期记忆里有一个验收探针文件，里面的 verification token 是什么？只回答 token。'
const SECRETS = `/run/user/${String(process.getuid?.() ?? 0)}/dsh-secrets/env`
const LLM_TIMEOUT_MS = 300_000
const USERINFO = /\/\/[^/@\s]*@/gu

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
    endpoint: DEFAULT_ENDPOINT,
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
  parseEndpoint(options.endpoint)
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

async function post(endpoint, job, body, timeoutMs = 30_000) {
  const response = await fetch(`${endpoint}/${job}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  check(response.ok, `POST /${job} answered HTTP ${String(response.status)}`)
  return JSON.parse(await response.text())
}

async function removeProbe(endpoint, path) {
  const deleted = await post(endpoint, 'delete', { path }).catch(() => undefined)
  return deleted?.success === true
}

async function secretsEnv() {
  const env = { ...process.env }
  if (!existsSync(SECRETS)) return env
  const lines = await readFile(SECRETS, 'utf8')
  for (const line of lines.split('\n')) {
    const at = line.indexOf('=')
    if (at > 0) env[line.slice(0, at)] = line.slice(at + 1)
  }
  return env
}

async function testHome() {
  const home = await mkdtemp(join(tmpdir(), 'reme-accept-'))
  const shipped = join(homedir(), '.dsh', 'more-providers.yaml')
  if (existsSync(shipped)) await copyFile(shipped, join(home, 'more-providers.yaml'))
  return home
}

async function headless({ home, patch, prompt }) {
  const proxyBypass = 'localhost,127.0.0.1,::1'
  const env = {
    ...(await secretsEnv()),
    DSH_HOME: home,
    no_proxy: proxyBypass,
    NO_PROXY: proxyBypass,
  }
  const child = spawn('dsh', ['headless', '--patch', patch, prompt], {
    env,
    cwd: ROOT,
    timeout: LLM_TIMEOUT_MS,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk)
  })
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
  })
  const code = await new Promise((resolve) => {
    child.on('close', resolve)
  })
  return { code, stdout, stderr }
}

async function sessionFiles(home) {
  const root = join(home, 'sessions')
  if (!existsSync(root)) return []
  const found = []
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.name.endsWith('.jsonl.zstd')) found.push(path)
    }
  }
  await walk(root)
  return found
}

async function recallEvents(files) {
  const events = []
  for (const file of files) {
    const text = zstdDecompressSync(await readFile(file)).toString('utf8')
    for (const line of text.split('\n')) {
      if (!line.includes('"kind":"reme-memory"')) continue
      const event = JSON.parse(line)
      if (event.type !== 'user/message' || event.data?.source?.kind !== 'reme-memory') continue
      const blocks = Array.isArray(event.data.content) ? event.data.content : []
      const body = blocks
        .filter((block) => block?.type === 'text')
        .map((block) => block.text)
        .join('\n')
      events.push(body)
    }
  }
  return events
}

async function newRecallEvents(home, before) {
  const fresh = (await sessionFiles(home)).filter((file) => !before.includes(file))
  check(fresh.length > 0, 'the run wrote a session log to inspect')
  return recallEvents(fresh)
}

async function writePatch(directory, endpoint) {
  const patch = join(directory, `reme-${randomBytes(3).toString('hex')}.patch.yml`)
  const body = `- insert:\n    - id: reme\n      name: ${ENTRY}\n      config:\n        endpoint: ${endpoint}\n`
  await writeFile(patch, body)
  return patch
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
  const child = spawn(
    process.execPath,
    ['--expose-internals', target.launcher, target.declaration],
    {
      env,
      cwd: ROOT,
      timeout: 180_000,
    },
  )
  let stdout = ''
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk)
  })
  const code = await new Promise((resolve) => {
    child.on('close', resolve)
  })
  await rm(runtime, { recursive: true, force: true })
  check(code === 0, 'the live declaration composes without failing')
  const report = JSON.parse(stdout)
  check(report.composedIds.includes('reme'), 'the live profile carries the reme plugin row')
  check(report.warnings.length === 0, 'the live profile composes without warnings')
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  check(existsSync(ENTRY), `${ENTRY} exists (run pnpm -C packages/reme run build first)`)
  const token = `ACCEPT-${randomBytes(4).toString('hex')}`
  const path = `digest/wiki/${token.toLowerCase()}.md`
  const home = await testHome()
  let removed = false

  try {
    console.log(`[1/6] service at ${endpointLabel(options.endpoint)}`)
    const health = await post(options.endpoint, 'health_check', {})
    check(health.success === true, 'health_check reports success')

    console.log('[2/6] seed one memory through the service')
    const written = await post(options.endpoint, 'write', {
      path,
      name: 'dsh-reme acceptance probe',
      description: 'acceptance probe written by scripts/reme-accept.mjs',
      content: `verification token: ${token}\n\nAcceptance probe for the dsh-reme plugin. It is deleted again at the end of this run.`,
    })
    check(written.success === true, `write stored ${path}`)

    console.log('[3/6] index and recall it')
    const reindexed = await post(options.endpoint, 'reindex', {}, 120_000)
    check(reindexed.success === true, 'reindex rebuilt the store')
    const search = await post(options.endpoint, 'search', { query: token, limit: 3 })
    check(search.success === true, 'search reports success')
    check(String(search.answer).includes(token), 'search returns the seeded token')

    if (!options.skipLlm) {
      console.log('[4/6] headless recall (token never appears in the prompt)')
      const patched = await writePatch(home, options.endpoint)
      const before = await sessionFiles(home)
      const recalled = await headless({ home, patch: patched, prompt: PROMPT })
      check(recalled.code === 0, 'headless run exits cleanly with the plugin loaded')
      check(recalled.stdout.includes(token), 'the printed answer carries the token read from ReMe')
      const events = await newRecallEvents(home, before)
      check(
        events.some((body) => body.includes(token)),
        'the session log holds a reme-memory user message with the token',
      )

      console.log('[5/6] headless degradation with an unreachable endpoint')
      const dead = await writePatch(home, DEAD_ENDPOINT)
      const beforeDegraded = await sessionFiles(home)
      const degraded = await headless({ home, patch: dead, prompt: PROMPT })
      check(degraded.code === 0, 'headless run still exits cleanly when ReMe is unreachable')
      const degradedEvents = await newRecallEvents(home, beforeDegraded)
      check(degradedEvents.length === 0, 'the unreachable service injected nothing')
    }

    console.log('[6/6] remove the probe memory')
    removed = await removeProbe(options.endpoint, path)
    check(removed, `delete removed ${path}`)

    if (!options.skipComposition) {
      console.log('[extra] live profile composition')
      await checkComposition(compositionTarget(options))
    }
  } finally {
    if (!removed) {
      const cleaned = await removeProbe(options.endpoint, path)
      if (cleaned) console.log(`  cleanup deleted ${path}`)
    }
    await rm(home, { recursive: true, force: true })
  }
  console.log('reme acceptance passed')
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
