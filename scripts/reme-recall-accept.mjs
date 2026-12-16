#!/usr/bin/env node
/**
 * Browser acceptance for the Loop 7.1 recall popover: build an isolated DSH home with
 * synthetic memories, run scripted turns, drive the real web client over CDP, and
 * compare what the card shows with the persisted session events.
 * @module scripts/reme-recall-accept
 */

import { spawn, spawnSync } from 'node:child_process'
import { createReadStream, existsSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createZstdDecompress } from 'node:zlib'

const ROOT = join(import.meta.dirname, '..')
const PACKAGE = join(ROOT, 'packages/reme')
const PROVIDER = join(PACKAGE, 'test/fixtures/fake-turn-provider.mjs')
const OUTPUT = join(ROOT, '.tmp/shots/reme-recall')
const PROXY_BYPASS = 'localhost,127.0.0.1,::1'
const FILLER_TURNS = 18
const DESKTOP = { width: 1280, height: 800 }
const NARROW = { width: 390, height: 844 }
const ITEM_START = /^- (.+):(\d+)-(\d+)$/u

const CARD = '.dshx-anchored-surface'

const CHROMIUM_CANDIDATES = ['chromium', 'chromium-browser', 'google-chrome-stable']

const RECALL_SUMMARY = /ReMe 召回 (\d+) 条记忆/u

class AcceptanceError extends Error {}

function check(condition, message) {
  if (!condition) throw new AcceptanceError(message)
  console.log(`  ok  ${message}`)
}

function step(message) {
  console.log(`\n${message}`)
}

function pause(ms) {
  return new Promise((done) => {
    setTimeout(done, ms)
  })
}

function fragment(text, path, startLine, endLine, score) {
  return { text, path, start_line: startLine, end_line: endLine, scores: { score } }
}

const HITS = {
  alpha: [
    fragment(
      `ALPHA-FIRST 第一条记忆正文，保留完整句子用于核对注入顺序。${'细节。'.repeat(20)}`,
      'daily/2026-12-16/alpha.md',
      3,
      9,
      0.93,
    ),
    fragment(
      `ALPHA-FIRST 第一条记忆正文，保留完整句子用于核对注入顺序。${'细节。'.repeat(20)}`,
      'daily/2026-12-16/alpha.md',
      3,
      9,
      0.9,
    ),
    fragment(
      `ALPHA-SECOND 第二条记忆 ${'很长'.repeat(210)}`,
      'projects/alpha/notes.md',
      40,
      62,
      0.82,
    ),
    fragment(`ALPHA-THIRD 第三条记忆 ${'内容'.repeat(160)}`, 'notes/preferences.md', 12, 18, 0.74),
    fragment(
      `ALPHA-OVER 预算之外的记忆 ${'排除'.repeat(300)}`,
      'projects/alpha/over.md',
      1,
      5,
      0.61,
    ),
  ],
  beta: [
    fragment('BETA-ONE 第二条用户消息对应的记忆。', 'daily/2026-12-16/beta.md', 1, 2, 0.88),
    fragment('BETA-TWO 同一轮的第二个片段。', 'projects/beta/two.md', 7, 8, 0.77),
  ],
}

const PROMPTS = [
  'alpha 标记，请只回答一句话',
  'beta 标记，请先走一步工具再回答',
  ...Array.from(
    { length: FILLER_TURNS },
    (_, index) => `filler ${String(index + 3).padStart(2, '0')} 标记`,
  ),
  'gamma 标记，这次不该有记忆',
]

function parseArgs(argv) {
  const options = { keep: false, skipShots: false }
  for (const arg of argv) {
    if (arg === '--keep') options.keep = true
    else if (arg === '--skip-shots') options.skipShots = true
    else throw new AcceptanceError(`unknown argument ${arg} (supported: --keep, --skip-shots)`)
  }
  return options
}

async function freePort() {
  const server = createNetServer()
  await new Promise((done) => {
    server.listen(0, '127.0.0.1', () => {
      done()
    })
  })
  const { port } = server.address()
  await new Promise((done) => {
    server.close(() => {
      done()
    })
  })
  return port
}

async function handleReme(state, request, response) {
  if (state.offline) {
    response.writeHead(503).end('offline')
    return
  }
  if (request.url === '/__stats') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ searches: state.searches }))
    return
  }
  if (request.url !== '/search_scoped') {
    response.writeHead(404).end('not found')
    return
  }
  let body = ''
  for await (const chunk of request) body += String(chunk)
  state.searches += 1
  const payload = body === '' ? {} : JSON.parse(body)
  const query = String(payload.query ?? '')
  const key = query.includes('alpha') ? 'alpha' : query.includes('beta') ? 'beta' : null
  const results = key === null ? [] : state.hits[key]
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(
    JSON.stringify({
      success: true,
      answer: '',
      metadata: { results, scope: { applied: true, cwd: payload.cwd, owner: 'test:reme-recall' } },
    }),
  )
}

function rewritten(hits, marker) {
  return hits.map((hit) =>
    fragment(
      hit.text.replaceAll(marker, 'REWRITTEN'),
      hit.path,
      hit.start_line,
      hit.end_line,
      hit.scores.score,
    ),
  )
}

function startFakeReme() {
  const state = { searches: 0, offline: false, hits: structuredClone(HITS) }
  const server = createServer((request, response) => {
    void handleReme(state, request, response)
  })
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => {
      done({
        url: `http://127.0.0.1:${String(server.address().port)}`,
        searches: () => state.searches,
        rewrite: () => {
          state.hits = { alpha: rewritten(HITS.alpha, 'ALPHA'), beta: rewritten(HITS.beta, 'BETA') }
        },
        stop: () =>
          new Promise((closed) => {
            state.offline = true
            server.closeAllConnections()
            server.close(() => closed())
          }),
      })
    })
  })
}

async function writeHome(home, remeUrl) {
  const profile = join(home, 'profiles/web')
  await mkdir(join(profile, 'node_modules'), { recursive: true })
  await writeFile(
    join(profile, 'package.json'),
    JSON.stringify(
      {
        name: 'dsh-profile-web',
        private: true,
        dependencies: { 'dsh-reme': '0.1.0' },
        dsh: {
          profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-reme'] },
        },
      },
      null,
      2,
    ),
  )
  await symlink(PACKAGE, join(profile, 'node_modules/dsh-reme'), 'dir')
  const patch = join(home, 'overlay.patch.yml')
  await writeFile(
    patch,
    [
      '- insert:',
      '    - id: reme-fake-provider',
      `      name: '${PROVIDER}'`,
      '    - id: reme',
      `      name: '${join(PACKAGE, 'lib/index.js')}'`,
      '      config:',
      `        endpoint: '${remeUrl}'`,
      '        maxHits: 5',
      '        maxItemChars: 400',
      '        maxTotalChars: 1100',
      '- id: agent-default-model',
      '  config:',
      '    provider: reme-fake',
      '    model: reme-fake',
      '- id: session-title-llm',
      '  disabled: true',
      '',
    ].join('\n'),
  )
  return patch
}

function run(command, args, options) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', fail)
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      fail(new AcceptanceError(`${command} exceeded ${String(options.timeoutMs)}ms`))
    }, options.timeoutMs)
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ code, stdout, stderr })
    })
  })
}

async function runTurn(home, patch, workspace, prompt, sessionId) {
  const args = ['headless', '--patch', patch]
  if (sessionId !== undefined) args.push('--session-id', sessionId)
  args.push(prompt)
  const result = await run('dsh', args, {
    cwd: workspace,
    env: {
      DSH_HOME: home,
      DSH_TELEMETRY_DISABLED: '1',
      no_proxy: PROXY_BYPASS,
      NO_PROXY: PROXY_BYPASS,
    },
    timeoutMs: 180_000,
  })
  if (result.code !== 0) {
    throw new AcceptanceError(
      `headless turn failed (${String(result.code)}):\n${result.stdout}\n${result.stderr}`.slice(
        0,
        4000,
      ),
    )
  }
}

async function storedSessions(home) {
  const sessions = join(home, 'sessions')
  const found = []
  for (const project of await readdir(sessions)) {
    for (const entry of await readdir(join(sessions, project))) {
      const file = join(sessions, project, entry, 'session.v4.jsonl.zstd')
      if (existsSync(file)) found.push({ sessionId: entry, file })
    }
  }
  return found
}

/** The session a fresh home just created; the acceptance script opens exactly one. */
async function newSession(home) {
  const found = await storedSessions(home)
  if (found.length === 1) return found[0]
  throw new AcceptanceError(`expected one stored session, found ${String(found.length)}`)
}

async function readEvents(file) {
  const lines = createInterface({ input: createReadStream(file).pipe(createZstdDecompress()) })
  const events = []
  for await (const line of lines) {
    if (line.trim() === '') continue
    events.push(JSON.parse(line))
  }
  return events
}

function injectionItems(events) {
  const turns = []
  let current
  for (const event of events) {
    if (event.type === 'turn/start') {
      current = { turn: event.data.turn, injections: [] }
      turns.push(current)
      continue
    }
    if (current === undefined) continue
    if (event.type === 'assistant/message') {
      current.messageId = event.data.message.id
      continue
    }
    if (event.type !== 'user/message') continue
    if (event.data.source?.kind !== 'reme-memory') continue
    current.injections.push(String(event.data.content?.[0]?.text ?? ''))
  }
  return turns.map((turn) => {
    const text = turn.injections.join('\n')
    const expected = turn.injections.map((block) => RECALL_SUMMARY.exec(block)?.[1]).map(Number)
    const items = []
    let item
    for (const line of text.split('\n')) {
      const match = ITEM_START.exec(line)
      if (match === null) {
        if (item !== undefined) item.lines.push(line)
        continue
      }
      if (item !== undefined) items.push({ ...item, text: item.lines.join('\n') })
      item = { path: match[1], start: Number(match[2]), end: Number(match[3]), lines: [] }
    }
    if (item !== undefined) items.push({ ...item, text: item.lines.join('\n') })
    return {
      turn: turn.turn,
      messageId: turn.messageId,
      injections: turn.injections.length,
      expectedItems: expected,
      items: items.map(({ path, start, end, text: body }) => ({ path, start, end, text: body })),
      text,
    }
  })
}

function startWeb(home, patch, port) {
  const child = spawn(
    'dsh',
    [
      '--profile',
      'web',
      '--patch',
      patch,
      '--no-open',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
    ],
    {
      env: {
        ...process.env,
        DSH_HOME: home,
        DSH_TELEMETRY_DISABLED: '1',
        no_proxy: PROXY_BYPASS,
        NO_PROXY: PROXY_BYPASS,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let output = ''
  let errors = ''
  child.stdout.on('data', (chunk) => {
    output += String(chunk)
  })
  child.stderr.on('data', (chunk) => {
    errors += String(chunk)
  })
  child.on('exit', (code) => {
    if (code !== 0 && code !== null)
      console.error(`dsh web exited ${String(code)}\n${errors.slice(0, 2000)}`)
  })
  return {
    url: async () => {
      const deadline = Date.now() + 90_000
      while (Date.now() < deadline) {
        const match = /http:\/\/127\.0\.0\.1:\d+\/\S*/u.exec(output)
        if (match !== null) return match[0]
        await pause(250)
      }
      throw new AcceptanceError(`dsh web printed no URL:\n${output}\n${errors}`.slice(0, 4000))
    },
    stop: () => {
      child.kill('SIGKILL')
    },
  }
}

function chromiumBinary() {
  for (const name of CHROMIUM_CANDIDATES) {
    const probe = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' })
    if (probe.status === 0 && probe.stdout.trim() !== '') return probe.stdout.trim()
  }
  throw new AcceptanceError('no chromium binary found; install chromium or set PATH')
}

function launchChromium() {
  const port = 9300 + Math.floor(Math.random() * 400)
  const child = spawn(
    chromiumBinary(),
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      `--remote-debugging-port=${String(port)}`,
      `--user-data-dir=/tmp/chromium-reme-${String(port)}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
  })
  return { child, port, stderr: () => stderr }
}

async function connectChromium(browser) {
  const deadline = Date.now() + 20_000
  for (;;) {
    const pages = await fetch(`http://127.0.0.1:${String(browser.port)}/json/list`)
      .then((response) => response.json())
      .catch(() => undefined)
    const page = pages?.find((candidate) => candidate.type === 'page')
    if (page !== undefined) {
      const socket = new WebSocket(page.webSocketDebuggerUrl)
      await new Promise((done, fail) => {
        socket.addEventListener('open', done, { once: true })
        socket.addEventListener('error', fail, { once: true })
      })
      return createCdp(socket)
    }
    if (Date.now() > deadline)
      throw new AcceptanceError(`chromium exposed no page: ${browser.stderr()}`)
    await pause(200)
  }
}

function createCdp(socket) {
  let nextId = 0
  const pending = new Map()
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    const entry = pending.get(message.id)
    if (entry === undefined) return
    pending.delete(message.id)
    if (message.error) entry.fail(new Error(JSON.stringify(message.error)))
    else entry.done(message.result)
  })
  const send = (method, params = {}) =>
    new Promise((done, fail) => {
      const id = (nextId += 1)
      pending.set(id, { done, fail })
      socket.send(JSON.stringify({ id, method, params }))
    })
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    if (result.exceptionDetails) throw new AcceptanceError(JSON.stringify(result.exceptionDetails))
    return result.result.value
  }
  return { send, evaluate, close: () => socket.close() }
}

async function waitFor(probe, timeoutMs = 20_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== undefined && value !== false && value !== null) return value
    if (Date.now() > deadline) throw new AcceptanceError(`timed out waiting for ${label}`)
    await pause(150)
  }
}

async function clickLabel(cdp, label) {
  const clicked = await cdp.evaluate(`(() => {
    const nodes = [...document.querySelectorAll('button,[role="button"],a,[role="treeitem"]')]
    const hit = nodes.find((node) => ((node.getAttribute('aria-label') ?? node.innerText) ?? '').trim() === ${JSON.stringify(label)})
    if (hit === undefined) return false
    hit.click()
    return true
  })()`)
  return clicked === true
}

async function openSession(cdp, url, marker) {
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: 'light' }],
  })
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Page.navigate', { url })
  await waitFor(
    async () => (await cdp.evaluate('document.readyState')) === 'complete',
    60_000,
    'page load',
  )
  await pause(2500)
  for (const label of ['Continue', '继续', 'Open sidebar', '打开侧栏']) {
    if (await clickLabel(cdp, label)) await pause(600)
  }
  const opened = await waitFor(
    async () =>
      (await cdp.evaluate(`(() => {
        const hit = [...document.querySelectorAll('[role="treeitem"]')].find((node) => (node.innerText ?? '').includes(${JSON.stringify(marker)}))
        if (hit === undefined) return false
        hit.click()
        return true
      })()`)) === true,
    30_000,
    `session "${marker}" in the sidebar`,
  )
  check(opened === true, `opened the stored session "${marker}"`)
  await waitFor(
    async () => (await cdp.evaluate(`document.querySelectorAll('[data-turn-tail]').length`)) > 0,
    30_000,
    'rendered turns',
  )
}

/** Bring one rendered turn to the middle of the chat before its trigger is used. */
async function revealTurn(cdp, turn) {
  const rect = await cdp.evaluate(`(() => {
    const tail = document.querySelector('[data-turn-tail="${String(turn)}"]')
    if (tail === null) return null
    tail.scrollIntoView({ block: 'center' })
    const box = tail.getBoundingClientRect()
    return { top: Math.round(box.top), bottom: Math.round(box.bottom), viewport: innerHeight }
  })()`)
  if (rect === null) throw new AcceptanceError(`turn ${String(turn)} is not rendered`)
  await pause(500)
}

async function triggerOf(cdp, turn) {
  return cdp.evaluate(`(() => {
    const tail = document.querySelector('[data-turn-tail="${String(turn)}"]')
    if (tail === null) return { present: false }
    const button = [...tail.querySelectorAll('button')].find((node) => (node.getAttribute('aria-label') ?? '').startsWith('Recall for this turn'))
    if (button === undefined) return { present: true, hasButton: false }
    return { present: true, hasButton: true, label: button.getAttribute('aria-label'), text: button.textContent }
  })()`)
}

async function openPanel(cdp, turn) {
  const clicked = await cdp.evaluate(`(() => {
    const tail = document.querySelector('[data-turn-tail="${String(turn)}"]')
    const button = tail === null ? undefined : [...tail.querySelectorAll('button')].find((node) => (node.getAttribute('aria-label') ?? '').startsWith('Recall for this turn'))
    if (button === undefined) return false
    button.click()
    return true
  })()`)
  if (clicked !== true) throw new AcceptanceError(`turn ${String(turn)} has no recall trigger`)
  return waitFor(
    async () =>
      cdp.evaluate(`(() => {
        const dialog = document.querySelector('[id^="dsh-reme-recall-"]')
        if (dialog === null) return null
        return {
          title: dialog.getAttribute('aria-label'),
          header: dialog.textContent.slice(0, 120),
          items: [...dialog.querySelectorAll('article')].map((article) => ({
            source: article.firstElementChild?.textContent ?? '',
            text: article.children[1]?.textContent ?? '',
          })),
          block: dialog.querySelector('pre')?.textContent ?? null,
        }
      })()`),
    10_000,
    'the recall card',
  )
}

function compareItems(cdpItems, expected, label) {
  check(
    cdpItems.length === expected.length,
    `${label}: ${String(cdpItems.length)} fragments match the injected count`,
  )
  const actual = cdpItems.map((item) => ({ source: item.source, text: item.text }))
  const wanted = expected.map((item) => ({
    source: `${item.path}:${String(item.start)}-${String(item.end)}`,
    text: item.text,
  }))
  check(
    JSON.stringify(actual) === JSON.stringify(wanted),
    `${label}: sources, order, and bodies equal the persisted injection`,
  )
}

async function triggerCenter(cdp, turn) {
  return cdp.evaluate(`(() => {
    const box = document.querySelector('[data-turn-tail="${String(turn)}"] button[aria-expanded]').getBoundingClientRect()
    return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }
  })()`)
}

async function pressMouse(cdp, point) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y })
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: point.x,
    y: point.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  })
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: point.x,
    y: point.y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  })
}

async function pressTouch(cdp, point) {
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: point.x, y: point.y, radiusX: 8, radiusY: 8, force: 1 }],
  })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

async function pressKey(cdp, key) {
  const code = key === ' ' ? 'Space' : key
  const virtualKeyCode = key === 'Enter' ? 13 : key === ' ' ? 32 : key === 'Escape' ? 27 : 0
  const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined
  const event = {
    key,
    code,
    windowsVirtualKeyCode: virtualKeyCode,
    nativeVirtualKeyCode: virtualKeyCode,
    ...(text === undefined ? {} : { text, unmodifiedText: text }),
  }
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...event })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event })
}

async function closeButtonFocused(cdp) {
  return cdp.evaluate(`(() => {
    const card = document.querySelector('${CARD}')
    const close = card === null ? null : card.querySelector('button[aria-label]')
    return close !== null && document.activeElement === close
  })()`)
}

async function waitCard(cdp, present) {
  return waitFor(
    async () => (await cdp.evaluate(`document.querySelector('${CARD}') !== null`)) === present,
    5000,
    present ? 'the card to open' : 'the card to close',
  )
}

function cardPoint(card) {
  return { x: Math.round(card.left + card.width / 2), y: Math.round(card.top + 40) }
}

async function closePanel(cdp) {
  await cdp.evaluate(
    `document.querySelector('${CARD}')?.querySelector('button[aria-label]')?.click()`,
  )
  return waitFor(
    async () =>
      (await cdp.evaluate(`document.querySelector('[id^="dsh-reme-recall-"]') === null`)) === true,
    5000,
    'the card to close',
  )
}

async function scrollToTop(cdp) {
  return cdp.evaluate(`(() => {
    let node = document.querySelector('[data-turn-tail]')?.parentElement ?? null
    while (node !== null) {
      if (node.scrollHeight > node.clientHeight + 40 && getComputedStyle(node).overflowY !== 'visible') break
      node = node.parentElement
    }
    if (node === null) return false
    if (node.scrollTop === 0) return false
    node.scrollTop = 0
    node.dispatchEvent(new Event('scroll', { bubbles: true }))
    return true
  })()`)
}

async function pageToTurn(cdp, turn) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const present = await cdp.evaluate(
      `Boolean(document.querySelector('[data-turn-tail="${String(turn)}"]'))`,
    )
    if (present === true) return
    await scrollToTop(cdp)
    await pause(400)
  }
  throw new AcceptanceError(`turn ${String(turn)} never appeared after paging to the top`)
}

async function screenshot(cdp, file) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(file, Buffer.from(shot.data, 'base64'))
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  check(
    existsSync(join(PACKAGE, 'lib/client.js')),
    'the client bundle exists (run pnpm -C packages/reme run build)',
  )
  const runRoot = await mkdtemp(join(tmpdir(), 'reme-recall-'))
  const home = join(runRoot, 'home')
  const workspace = join(runRoot, 'workspace')
  await mkdir(workspace, { recursive: true })
  await mkdir(OUTPUT, { recursive: true })
  const reme = await startFakeReme()
  const patch = await writeHome(home, reme.url)
  const web = startWeb(home, patch, await freePort())
  const browser = launchChromium()
  let cdp
  let file
  try {
    step('1. Record scripted turns against synthetic memories')
    let sessionId
    for (const [index, prompt] of PROMPTS.entries()) {
      await runTurn(home, patch, workspace, prompt, sessionId)
      if (sessionId === undefined) sessionId = (await newSession(home)).sessionId
      process.stdout.write(`  turn ${String(index + 1)}/${String(PROMPTS.length)}\r`)
    }
    file = (await storedSessions(home)).find((entry) => entry.sessionId === sessionId).file
    const events = await readEvents(file)
    const turns = injectionItems(events)
    const alpha = turns.find((turn) => turn.turn === 1)
    const beta = turns.find((turn) => turn.turn === 2)
    const gamma = turns.find((turn) => turn.turn === PROMPTS.length)
    check(
      alpha !== undefined && alpha.items.length === 3,
      'turn 1 kept three fragments after dedupe and budget',
    )
    check(
      alpha.items[1].text.endsWith('…'),
      'turn 1 stored the truncated fragment with the ellipsis marker',
    )
    check(
      !alpha.text.includes('ALPHA-OVER'),
      'turn 1 excluded the over-budget fragment from the injection',
    )
    check(beta !== undefined && beta.items.length === 2, 'turn 2 injected its own two fragments')
    check(gamma !== undefined && gamma.injections === 0, 'the last turn injected nothing')

    step('2. Open the stored session and read the entry counts')
    const url = await web.url()
    cdp = await connectChromium(browser)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: DESKTOP.width,
      height: DESKTOP.height,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await openSession(cdp, url, 'alpha 标记')
    const betaEntry = await triggerOf(cdp, 2)
    check(betaEntry.hasButton === true, 'turn 2 shows a recall entry')
    check(
      betaEntry.label.includes('2'),
      `turn 2 entry counts two fragments (${String(betaEntry.label)})`,
    )
    check(betaEntry.text.includes('2'), 'the accessible name keeps the count the trigger shows')
    const gammaEntry = await triggerOf(cdp, PROMPTS.length)
    check(
      gammaEntry.hasButton !== true,
      'the turn without recall shows no entry and no placeholder',
    )

    step('3. Compare the card with the persisted injection')
    await revealTurn(cdp, 2)
    const scrollBefore = await cdp.evaluate(`(() => {
      let node = document.querySelector('[data-turn-tail]')?.parentElement ?? null
      while (node !== null) {
        if (node.scrollHeight > node.clientHeight + 40 && getComputedStyle(node).overflowY !== 'visible') return node.scrollTop
        node = node.parentElement
      }
      return null
    })()`)
    const betaDialog = await openPanel(cdp, 2)
    check(betaDialog.title === 'Recall for this turn', 'the card title is fixed')
    compareItems(betaDialog.items, beta.items, 'turn 2 card')
    const placement = await cdp.evaluate(`(() => {
      const dialog = document.querySelector('${CARD}')
      const trigger = document.querySelector('[data-turn-tail="2"] button[aria-expanded]')
      const d = dialog.getBoundingClientRect()
      const t = trigger.getBoundingClientRect()
      const style = getComputedStyle(dialog)
      const below = d.top - t.bottom
      const above = t.top - d.bottom
      return { below: Math.round(below), above: Math.round(above), position: style.position, fallbacks: style.positionTryFallbacks, inView: d.left >= 0 && d.top >= 0 && d.right <= innerWidth + 1 && d.bottom <= innerHeight + 1 }
    })()`)
    check(placement.position === 'fixed', 'the card is anchored with fixed placement')
    check(
      placement.fallbacks === 'none',
      'the card drops the CSS anchor fallbacks that a scrolled trigger breaks',
    )
    check(
      Math.min(Math.abs(placement.below), Math.abs(placement.above)) <= 8,
      `the card sits ${String(Math.min(Math.abs(placement.below), Math.abs(placement.above)))}px beside its trigger`,
    )
    check(placement.inView, 'the card stays inside the viewport')

    step('4. Interactions with real pointer and key input')
    const card = await cdp.evaluate(`(() => {
      const box = document.querySelector('${CARD}').getBoundingClientRect()
      return { left: Math.round(box.left), top: Math.round(box.top), width: Math.round(box.width), height: Math.round(box.height), right: Math.round(box.right) }
    })()`)
    await pressMouse(cdp, cardPoint(card))
    await pause(300)
    check(
      (await cdp.evaluate(`document.querySelector('${CARD}') !== null`)) === true,
      'a real mouse press inside the card keeps it open',
    )
    await closePanel(cdp)
    const scrollAfter = await cdp.evaluate(`(() => {
      let node = document.querySelector('[data-turn-tail]')?.parentElement ?? null
      while (node !== null) {
        if (node.scrollHeight > node.clientHeight + 40 && getComputedStyle(node).overflowY !== 'visible') return node.scrollTop
        node = node.parentElement
      }
      return null
    })()`)
    check(
      scrollBefore === scrollAfter,
      'opening, expanding, and closing keep the chat scroll position',
    )

    const mousePoint = await triggerCenter(cdp, 2)
    await pressMouse(cdp, mousePoint)
    await waitCard(cdp, true)
    const mouseOpened = await cdp.evaluate(
      `document.querySelector('[data-turn-tail="2"] button[aria-expanded]').getAttribute('aria-expanded')`,
    )
    check(mouseOpened === 'true', 'a real mouse press opens the card')
    await pressMouse(cdp, mousePoint)
    await waitCard(cdp, false)
    check(true, 'a second real mouse press closes the card')

    await pressMouse(cdp, mousePoint)
    await waitCard(cdp, true)
    const outside = await cdp.evaluate(`(() => {
      const box = document.querySelector('${CARD}').getBoundingClientRect()
      return { x: Math.round(Math.min(innerWidth - 16, box.right + 48)), y: Math.round(box.top + 20) }
    })()`)
    await pressMouse(cdp, outside)
    await waitCard(cdp, false)
    check(true, 'a real mouse press outside the card closes it')

    const focused = await cdp.evaluate(`(() => {
      const trigger = document.querySelector('[data-turn-tail="2"] button[aria-expanded]')
      trigger.focus()
      return document.activeElement === trigger
    })()`)
    check(focused === true, 'the trigger takes keyboard focus')
    await pressKey(cdp, 'Enter')
    await waitCard(cdp, true)
    check(true, 'Enter on the focused trigger opens the card')
    check((await closeButtonFocused(cdp)) === true, 'opening moves focus onto the close button')
    await pressKey(cdp, 'Escape')
    await waitCard(cdp, false)
    check(
      (await cdp.evaluate(
        `document.activeElement === document.querySelector('[data-turn-tail="2"] button[aria-expanded]')`,
      )) === true,
      'Escape returns focus to the trigger',
    )
    await pressKey(cdp, ' ')
    await waitCard(cdp, true)
    check(true, 'Space on the focused trigger opens the card')
    check((await closeButtonFocused(cdp)) === true, 'the reopened card focuses its close button')
    await pressKey(cdp, 'Enter')
    await waitCard(cdp, false)
    check(
      (await cdp.evaluate(
        `document.activeElement === document.querySelector('[data-turn-tail="2"] button[aria-expanded]')`,
      )) === true,
      'Enter on the focused close button closes the card and restores focus',
    )

    step('5. Page to an old reply and reopen the history')
    await pageToTurn(cdp, 1)
    const alphaEntry = await triggerOf(cdp, 1)
    check(alphaEntry.hasButton === true, 'paging to the first turn reveals its recall entry')
    check(
      alphaEntry.label.includes('3'),
      `the paged entry counts three fragments (${String(alphaEntry.label)})`,
    )
    await revealTurn(cdp, 1)
    const alphaDialog = await openPanel(cdp, 1)
    compareItems(alphaDialog.items, alpha.items, 'paged turn 1 card')
    check(
      alphaDialog.items.every((item) => !item.text.includes('ALPHA-OVER')),
      'the card omits the over-budget fragment end to end',
    )
    const before = await cdp.evaluate(`(() => {
      const button = [...document.querySelectorAll('[id^="dsh-reme-recall-"] button')].find((node) => node.textContent === 'Expand')
      if (button === undefined) return null
      return { text: button.closest('article').querySelector('div:nth-child(2)').textContent, buttons: [...document.querySelectorAll('[id^="dsh-reme-recall-"] button')].map((node) => node.textContent) }
    })()`)
    check(
      before !== null,
      `the long fragment offers an expand control (${JSON.stringify(before?.buttons ?? [])})`,
    )
    await cdp.evaluate(
      `[...document.querySelectorAll('[id^="dsh-reme-recall-"] button')].find((node) => node.textContent === 'Expand').click()`,
    )
    await pause(300)
    const after = await cdp.evaluate(`(() => {
      const button = [...document.querySelectorAll('[id^="dsh-reme-recall-"] button')].find((node) => node.textContent === 'Collapse')
      if (button === undefined) return null
      return { state: button.getAttribute('aria-expanded'), text: button.closest('article').querySelector('div:nth-child(2)').textContent }
    })()`)
    check(after !== null && after.state === 'true', 'a long fragment expands on its own control')
    check(
      after !== null && after.text === before.text,
      'expanding keeps the injected text unchanged',
    )
    await cdp.evaluate(
      `[...document.querySelectorAll('[id^="dsh-reme-recall-"] button')].find((node) => node.textContent === 'Collapse').click()`,
    )
    await pause(300)
    check(
      (await cdp.evaluate(`(() => {
        const button = [...document.querySelectorAll('[id^="dsh-reme-recall-"] button')].find((node) => node.textContent === 'Expand')
        return button === undefined ? null : button.getAttribute('aria-expanded')
      })()`)) === 'false',
      'the fragment collapses again',
    )
    await closePanel(cdp)
    const searchesBefore = reme.searches()
    const sizeBefore = (await stat(file)).size
    await cdp.send('Page.reload')
    await waitFor(
      async () => (await cdp.evaluate('document.readyState')) === 'complete',
      60_000,
      'reload',
    )
    await pause(2500)
    await clickLabel(cdp, 'Open sidebar')
    await clickLabel(cdp, '打开侧栏')
    await waitFor(
      async () =>
        (await cdp.evaluate(`(() => {
          const hit = [...document.querySelectorAll('[role="treeitem"]')].find((node) => (node.innerText ?? '').includes('alpha 标记'))
          if (hit === undefined) return false
          hit.click()
          return true
        })()`)) === true,
      30_000,
      'the session after reload',
    )
    await pageToTurn(cdp, 1)
    await revealTurn(cdp, 1)
    const reloaded = await openPanel(cdp, 1)
    compareItems(reloaded.items, alpha.items, 'reloaded turn 1 card')
    await closePanel(cdp)
    check(
      reme.searches() === searchesBefore,
      'viewing, paging, and reloading issued no new memory search',
    )
    check((await stat(file)).size === sizeBefore, 'viewing and reloading appended no session event')

    step('6. Change the source notes and take the search service offline')
    reme.rewrite()
    await reme.stop()
    await cdp.send('Page.reload')
    await waitFor(
      async () => (await cdp.evaluate('document.readyState')) === 'complete',
      60_000,
      'reload',
    )
    await pause(2500)
    await clickLabel(cdp, 'Open sidebar')
    await clickLabel(cdp, '打开侧栏')
    await waitFor(
      async () =>
        (await cdp.evaluate(`(() => {
          const hit = [...document.querySelectorAll('[role="treeitem"]')].find((node) => (node.innerText ?? '').includes('alpha 标记'))
          if (hit === undefined) return false
          hit.click()
          return true
        })()`)) === true,
      30_000,
      'the session with the service offline',
    )
    await pageToTurn(cdp, 1)
    await revealTurn(cdp, 1)
    const offline = await openPanel(cdp, 1)
    compareItems(offline.items, alpha.items, 'card with rewritten notes and ReMe offline')
    await closePanel(cdp)

    step('7. Capture the card in both themes and widths')
    if (!options.skipShots) {
      const shots = [
        { name: 'desktop-light', viewport: DESKTOP, scheme: 'light', turn: 2 },
        { name: 'desktop-dark', viewport: DESKTOP, scheme: 'dark', turn: 2 },
        { name: 'narrow-light', viewport: NARROW, scheme: 'light', turn: 2 },
        { name: 'narrow-dark', viewport: NARROW, scheme: 'dark', turn: 2 },
      ]
      for (const shot of shots) {
        const narrow = shot.viewport === NARROW
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: shot.viewport.width,
          height: shot.viewport.height,
          deviceScaleFactor: 2,
          mobile: narrow,
        })
        await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: narrow, maxTouchPoints: 5 })
        await cdp.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: shot.scheme }],
        })
        await pause(800)
        await pageToTurn(cdp, shot.turn)
        await revealTurn(cdp, shot.turn)
        const point = await triggerCenter(cdp, shot.turn)
        if (narrow) await pressTouch(cdp, point)
        else await pressMouse(cdp, point)
        await waitCard(cdp, true)
        check(
          true,
          `${shot.name}: ${narrow ? 'a real touch' : 'a real mouse press'} opens the card`,
        )
        await pause(400)
        const target = join(OUTPUT, `${shot.name}.png`)
        await screenshot(cdp, target)
        const fits = await cdp.evaluate(`(() => {
          const dialog = document.querySelector('${CARD}').getBoundingClientRect()
          const trigger = document.querySelector('[data-turn-tail="${String(shot.turn)}"] button[aria-expanded]').getBoundingClientRect()
          return { inView: dialog.left >= 0 && dialog.top >= 0 && dialog.right <= innerWidth + 1 && dialog.bottom <= innerHeight + 1, gap: Math.round(dialog.top - trigger.bottom), width: Math.round(dialog.width), viewport: [innerWidth, innerHeight] }
        })()`)
        check(
          fits.inView,
          `${shot.name}: the card fits ${String(fits.viewport[0])}x${String(fits.viewport[1])} with a ${String(fits.width)}px card`,
        )
        if (narrow) {
          const box = await cdp.evaluate(`(() => {
            const rect = document.querySelector('[data-turn-tail="${String(shot.turn)}"] button[aria-expanded]').getBoundingClientRect()
            return { width: Math.round(rect.width), height: Math.round(rect.height) }
          })()`)
          check(
            box.height >= 44 && box.width >= 44,
            `${shot.name}: the trigger keeps a ${String(box.width)}x${String(box.height)} touch target`,
          )
        }
        console.log(`  shot ${target}`)
        if (narrow) await pressTouch(cdp, point)
        else await pressMouse(cdp, point)
        await waitCard(cdp, false)
      }
    }
    console.log('\nacceptance passed')
  } finally {
    cdp?.close()
    browser.child.kill('SIGKILL')
    web.stop()
    await reme.stop().catch(() => {})
    if (!options.keep) await rm(runRoot, { recursive: true, force: true })
    else console.log(`kept ${runRoot}`)
  }
}

try {
  await main()
} catch (error) {
  if (error instanceof AcceptanceError) {
    console.error(`\nFAILED: ${error.message}`)
    process.exitCode = 1
  } else {
    throw error
  }
}
