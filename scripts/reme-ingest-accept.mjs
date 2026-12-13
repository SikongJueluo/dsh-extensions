#!/usr/bin/env node
/** @module scripts/reme-ingest-accept */

import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { testHome, runHeadless } from './lib/reme-harness.mjs'

const ROOT = join(import.meta.dirname, '..')
const ENTRY = join(ROOT, 'packages/reme/lib/index.js')
const DEAD_ENDPOINT = 'http://127.0.0.1:1'
const INGEST_PATH = '/ingest_turn'
const PROMPT = '记住这个约定：dsh 的记忆工作区在 ~/.reme。请用一句话确认你记住了。'
const LLM_TIMEOUT_MS = 300_000

class AcceptanceError extends Error {}

function check(condition, message) {
  if (!condition) throw new AcceptanceError(message)
  console.log(`  ok  ${message}`)
}

function parseArgs(argv) {
  const options = { skipDegrade: false }
  for (const arg of argv) {
    if (arg === '--skip-degrade') options.skipDegrade = true
    else throw new AcceptanceError(`unknown argument: ${arg}`)
  }
  return options
}

async function stub() {
  const requests = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += String(chunk)
    })
    request.on('end', () => {
      requests.push({
        method: request.method,
        url: request.url,
        body,
        contentType: request.headers['content-type'],
      })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"ok":true}')
    })
  })
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string')
    throw new AcceptanceError('stub failed to bind')
  return {
    endpoint: `http://127.0.0.1:${String(address.port)}`,
    requests,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error)
          else resolve()
        })
      }),
  }
}

async function writePatch(directory, endpoint, enabled = true) {
  const patch = join(directory, `ingest-${randomBytes(3).toString('hex')}.patch.yml`)
  const body = `- insert:\n    - id: reme\n      name: ${ENTRY}\n      config:\n        endpoint: ${endpoint}\n        ingest:\n          enabled: ${String(enabled)}\n          path: ${INGEST_PATH}\n`
  await writeFile(patch, body)
  return patch
}

function ingestRequests(requests) {
  return requests.filter((request) => request.url === INGEST_PATH)
}

function assertPosted(delivered) {
  check(
    delivered.every((request) => request.method === 'POST'),
    'every delivery is a POST',
  )
}

function describePayload(entry) {
  const payload = JSON.parse(entry.body)
  check(payload.v === 1, 'the payload is version 1')
  check(
    typeof payload.session_id === 'string' && payload.session_id !== '',
    'the payload names its session',
  )
  check(typeof payload.turn === 'number', 'the payload carries the turn number')
  check(
    Array.isArray(payload.messages) && payload.messages.length > 0,
    'the payload carries messages',
  )
  const messages = payload.messages
  const user = messages.filter((message) => message.role === 'user')
  const assistant = messages.filter((message) => message.role === 'assistant')
  check(user.length === 1, 'exactly one real user message travelled')
  check(user[0]?.text === PROMPT, 'the user message is the prompt verbatim')
  check(assistant.length === 1, 'exactly one assistant message travelled')
  check(
    typeof assistant[0]?.text === 'string' && String(assistant[0].text).trim() !== '',
    'the assistant text is non-empty',
  )
  const joined = messages.map((message) => String(message.text)).join('\n')
  check(!joined.includes('[ReMe]'), 'no recall block travelled as memory')
  check(!joined.includes('reasoning'), 'no reasoning block travelled as text')
}

function describeStubLog(requests) {
  return requests.map((request) => `${String(request.method)} ${String(request.url)}`).join(', ')
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  check(existsSync(ENTRY), `${ENTRY} exists (run pnpm -C packages/reme run build first)`)
  const home = await testHome()
  const fake = await stub()
  try {
    console.log(`[1/4] stub listens at ${fake.endpoint}`)
    const patched = await writePatch(home, fake.endpoint)
    const run = await runHeadless({
      home,
      patch: patched,
      prompt: PROMPT,
      timeoutMs: LLM_TIMEOUT_MS,
    })
    check(run.code === 0, 'headless run exits cleanly with the plugin loaded')
    const delivered = ingestRequests(fake.requests)
    check(delivered.length === 1, `the stub received exactly one ${INGEST_PATH} request`)
    assertPosted(delivered)
    check(delivered[0]?.contentType === 'application/json', 'the request is JSON')
    describePayload(delivered[0])

    if (!options.skipDegrade) {
      console.log('[2/4] headless degradation with an unreachable ingest endpoint')
      const dead = await writePatch(home, DEAD_ENDPOINT)
      const degraded = await runHeadless({
        home,
        patch: dead,
        prompt: PROMPT,
        timeoutMs: LLM_TIMEOUT_MS,
      })
      check(degraded.code === 0, 'headless run still exits cleanly when ingest is unreachable')
      check(
        !/ECONNREFUSED|ingest failed/u.test(`${degraded.stdout}${degraded.stderr}`),
        'no ingest failure surfaces to the user',
      )
    }

    console.log('[3/4] a disabled ingest sends nothing')
    const disabled = await writePatch(home, fake.endpoint, false)
    const before = ingestRequests(fake.requests).length
    const quiet = await runHeadless({
      home,
      patch: disabled,
      prompt: PROMPT,
      timeoutMs: LLM_TIMEOUT_MS,
    })
    check(quiet.code === 0, 'headless run exits cleanly with ingest disabled')
    check(ingestRequests(fake.requests).length === before, 'a disabled ingest sent no request')

    console.log('[4/4] stub request log')
    console.log(`  ..  ${describeStubLog(fake.requests)}`)
  } finally {
    await fake.close()
    await rm(home, { recursive: true, force: true })
  }
  console.log('ingest acceptance passed')
}

try {
  await main()
} catch (error) {
  const message = error instanceof AcceptanceError ? error.message : String(error)
  console.error(`reme-ingest-accept: ${message}`)
  process.exitCode = 1
}
