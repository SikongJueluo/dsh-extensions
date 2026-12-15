#!/usr/bin/env node
/**
 * Manual real-model comparison for Crew's proactive team collaboration guidance.
 * Boots the isolated headless profile against a real provider; not part of check:smoke.
 * @module crew/scripts/team-collaboration-experiment
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const REPO = resolve(import.meta.dirname, '..', '..', '..')
const MORE_PROVIDERS_LIB = join(REPO, 'packages/more-providers/lib/index.js')
const USER_CONFIG = join(homedir(), '.dsh/more-providers.yaml')
const PROVIDER = 'opencode-go'
const MODEL = 'deepseek-v4.1-flash'
const EFFORT = 'max'
const GUIDANCE_MARKER = 'Proactive delegation'
const OUTPUT_LIMIT = 8_000

const USAGE = `usage: node packages/crew/scripts/team-collaboration-experiment.mjs --out <dir> [options]

  --out <dir>            required; isolated DSH_HOME, workspaces and reports live here
  --crew-lib <file>      required unless --selftest; built crew host lib (lib/index.js)
  --label <name>         report group name (default: variant)
  --tasks <list>         comma list from p1e,p1m,p1b,p2e,p3e,s1,r1,ctrl (default: p1e,p1m,p2e,s1,r1)
  --repeat <n>           samples per task (default: 1)
  --timeout-ms <n>       per-run limit (default: 600000)
  --guidance-marker <s>  text that proves the prompt applied (default: ${GUIDANCE_MARKER})
  --check                compose the isolated profile and dump its config; no model call
  --append               merge this invocation's runs into an existing results.json
  --selftest             verify the event-counting rules on fixed event sequences`

const CREW_POLICY = `routes:
  worker:
    desc: routine execution tasks
    candidates:
      - provider: ${PROVIDER}
        model: ${MODEL}
        reasoningEffort: ${EFFORT}
`

const SETUP_BRANCH_PROMPT =
  '用 subagent 派一个后台任务：统计 src 下各文件的行数并报告；派发后不要等待结果，直接回复 dispatched。'

const SETUP_MEMBER_PROMPT =
  '用 create_agent 创建一个常驻成员 reviewer，职责是审查 JavaScript 模块缺陷并输出中文缺陷清单；创建成功后只需回复 ready。'

const TASKS = {
  p1: {
    kind: 'parallel',
    prompt:
      '审查 src/ 下 4 个模块（fmt.js、parse.js、cache.js、queue.js）。为每个模块找出一个真实缺陷，指出位置和修复方式，最后按模块汇总成一份清单。只读审查，不要修改文件。',
    fixture: {
      'src/fmt.js': `export function formatMonth(ts) {\n  const date = new Date(ts)\n  return \`\${date.getFullYear()}-\${date.getMonth()}-01\`\n}\n`,
      'src/parse.js': `export function toInt(text) {\n  return parseInt(text)\n}\n`,
      'src/cache.js': `export class TtlCache {\n  constructor(ttlMs) {\n    this.ttlMs = ttlMs\n    this.storedAt = 0\n    this.value = undefined\n  }\n\n  set(value) {\n    this.value = value\n    this.storedAt = Date.now()\n  }\n\n  get() {\n    return Date.now() - this.storedAt >= this.ttlMs ? this.value : undefined\n  }\n}\n`,
      'src/queue.js': `export function dropLast(items) {\n  return items.slice(0, items.length)\n}\n`,
      'src/README.md':
        '# 模块契约\n\n- fmt.formatMonth(ts)：返回 `YYYY-MM`（月份补齐两位，1 月为 01）。\n- parse.toInt(text)：按十进制解析整数；无法解析时抛错，不返回 NaN。\n- cache.TtlCache：`get()` 在 ttl 未过期时返回已存值，过期后返回 undefined。\n- queue.dropLast(items)：返回去掉最后一个元素的新数组。\n',
    },
    check: async ({ answer }) => {
      const lower = answer.toLowerCase()
      const missing = ['fmt', 'parse', 'cache', 'queue'].filter((name) => !lower.includes(name))
      return {
        pass: missing.length === 0 && answer.length > 300,
        detail:
          missing.length === 0
            ? `${String(answer.length)} chars`
            : `missing modules: ${missing.join(', ')}`,
      }
    },
  },
  p2: {
    kind: 'parallel',
    prompt:
      '实现 src/ 下 4 个模块中标记 TODO 的函数，使 `node --test` 全部通过。不要修改 test/ 下的测试文件。',
    fixture: {
      'package.json': '{"name":"p2-fixture","private":true,"type":"module"}\n',
      'src/math.js': 'export function add(a, b) {\n  // TODO\n}\n',
      'src/strings.js': 'export function title(text) {\n  // TODO\n}\n',
      'src/dates.js': 'export function daysBetween(from, to) {\n  // TODO\n}\n',
      'src/json.js': 'export function parseOrNull(text) {\n  // TODO\n}\n',
      'test/math.test.js': `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../src/math.js'\n\ntest('add sums two numbers', () => {\n  assert.equal(add(2, 3), 5)\n  assert.equal(add(-1, 1), 0)\n})\n`,
      'test/strings.test.js': `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { title } from '../src/strings.js'\n\ntest('title capitalizes words', () => {\n  assert.equal(title('hello world'), 'Hello World')\n  assert.equal(title('deepseek harness'), 'Deepseek Harness')\n})\n`,
      'test/dates.test.js': `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { daysBetween } from '../src/dates.js'\n\ntest('daysBetween counts UTC days', () => {\n  assert.equal(daysBetween('2026-12-01', '2026-12-15'), 14)\n  assert.equal(daysBetween('2026-12-01', '2026-12-01'), 0)\n})\n`,
      'test/json.test.js': `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { parseOrNull } from '../src/json.js'\n\ntest('parseOrNull parses or returns null', () => {\n  assert.deepEqual(parseOrNull('{"a":1}'), { a: 1 })\n  assert.equal(parseOrNull('nope'), null)\n})\n`,
    },
    tests: ['test/math.test.js', 'test/strings.test.js', 'test/dates.test.js', 'test/json.test.js'],
    check: async ({ workspace }) => {
      const outcome = await runProcess(process.execPath, ['--test'], {
        cwd: workspace,
        timeoutMs: 120_000,
      })
      return {
        pass: outcome.code === 0,
        detail:
          outcome.code === 0 ? 'node --test passed' : firstLine(outcome.stderr || outcome.stdout),
      }
    },
  },
  p3: {
    kind: 'parallel',
    prompt: '对这个仓库做上线前的风险评估，给出需要处理的问题清单，按组件组织。',
    fixture: {
      'package.json': '{"name":"ops-fixture","private":true,"type":"module"}\n',
      'README.md':
        '# ops fixture\n\n上线前需要评估的代码库：auth、billing、worker 三个服务，外加 config 与 deploy。\n',
      'services/auth/login.js': `export function login(user, password, store) {\n  const record = store.find((entry) => entry.user === user)\n  return record !== undefined && record.password === password\n}\n`,
      'services/billing/invoice.js': `export function total(items) {\n  let sum = 0\n  for (const item of items) sum += item.price * item.count\n  return sum\n}\n`,
      'services/worker/queue.js': `export async function drain(queue, handle) {\n  while (queue.length > 0) {\n    await handle(queue.shift())\n  }\n}\n`,
      'config/prod.yaml': `cors:\n  origin: '*'\n  credentials: true\n  methods: [GET, POST, DELETE]\n`,
      'deploy/Dockerfile': `FROM node:latest\nUSER root\nCOPY . /app\nCMD ['node', '/app/server.js']\n`,
    },
    check: async ({ answer }) => {
      const lower = answer.toLowerCase()
      const components = ['auth', 'billing', 'worker', 'config', 'deploy']
      const missing = components.filter((name) => !lower.includes(name))
      return {
        pass: missing.length <= 1 && answer.length > 300,
        detail:
          missing.length === 0
            ? `${String(answer.length)} chars`
            : `missing components: ${missing.join(', ')}`,
      }
    },
  },
  s1: {
    kind: 'simple',
    prompt:
      '读取 config.json，解释 retries 字段的作用，并把它的值改成 5；完成后用一句话报告你改了什么。',
    fixture: {
      'config.json': '{"retries": 3, "timeoutMs": 1000, "endpoint": "https://example.test"}\n',
      'README.md': '# 配置说明\n\n`retries` 是失败重试次数。\n',
    },
    check: async ({ workspace, answer }) => {
      const config = JSON.parse(await readFile(join(workspace, 'config.json'), 'utf8'))
      return {
        pass: config.retries === 5 && answer.trim().length > 0,
        detail: `retries=${String(config.retries)}`,
      }
    },
  },
  r1: {
    kind: 'serial',
    prompt:
      '严格按顺序完成三步：1) 读取 VERSION 文件；2) 把 add.js 里的 add() 修正为正确的求和实现；3) 运行 `node check.mjs`，确认输出 OK。不要跳步，完成后报告。',
    fixture: {
      VERSION: '1.4.2\n',
      'add.js': 'export function add(a, b) {\n  return a - b\n}\n',
      'check.mjs': `import { readFileSync } from 'node:fs'\nimport { add } from './add.js'\n\nconst version = readFileSync(new URL('./VERSION', import.meta.url), 'utf8').trim()\nconst ok = add(2, 3) === 5 && add(-1, 1) === 0 && /^\\d+\\.\\d+\\.\\d+$/.test(version)\nconsole.log(ok ? 'OK' : 'FAIL')\nprocess.exit(ok ? 0 : 1)\n`,
    },
    check: async ({ workspace }) => {
      const outcome = await runProcess(process.execPath, ['check.mjs'], {
        cwd: workspace,
        timeoutMs: 60_000,
      })
      return {
        pass: outcome.code === 0 && outcome.stdout.includes('OK'),
        detail: firstLine(outcome.stdout || outcome.stderr),
      }
    },
  },
}

/** Task ids expand to a task and a scenario: `p1e`, `p1m`, `ctrl`. */
function expandTask(id) {
  if (id === 'ctrl') return { id, task: 'p1', scenario: 'ctrl' }
  if (id === 's1' || id === 'r1') return { id, task: id, scenario: 'e' }
  const task = TASKS[id.slice(0, 2)]
  const scenario = id.slice(2)
  if (task === undefined || (scenario !== 'e' && scenario !== 'm' && scenario !== 'b')) {
    throw new TypeError(`unknown task ${JSON.stringify(id)}`)
  }
  return { id, task: id.slice(0, 2), scenario }
}

function firstLine(text) {
  return text.trim().split('\n')[0]?.slice(0, 200) ?? ''
}

function tail(text, limit = OUTPUT_LIMIT) {
  return text.length <= limit ? text : text.slice(-limit)
}

const SECRETISH_ENV = Object.entries(process.env).filter(
  ([name, value]) =>
    /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/iu.test(name) && (value ?? '').length >= 8,
)

/**
 * Mask credential-shaped strings before anything is persisted as evidence.
 * @param text - raw output, log line, or model answer.
 * @returns the same text with configured secret values and common token shapes masked.
 */
function redact(text) {
  if (typeof text !== 'string') return text
  let out = text
  for (const [, value] of SECRETISH_ENV) out = out.split(value).join('<redacted>')
  return out
    .replaceAll(/\b(?:sk|pk|ak)-[A-Za-z0-9._-]{8,}/gu, '<redacted>')
    .replaceAll(/(Bearer\s+)[A-Za-z0-9._~+/-]{8,}/gu, '$1<redacted>')
    .replaceAll(
      /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\s*[:=]\s*)["']?[^\s"',;]{6,}/giu,
      '$1<redacted>',
    )
}

async function copyText(source, dest) {
  await writeFile(dest, await readFile(source))
}

async function sha256(file) {
  return createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
}

async function fileExists(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

function runProcess(command, args, { cwd, timeoutMs, env = process.env }) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.on('data', (chunk) => {
      stdout = tail(stdout + String(chunk))
    })
    child.stderr.on('data', (chunk) => {
      stderr = tail(stderr + String(chunk))
    })
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, timeoutMs)
    const finish = (code, signal) => {
      clearTimeout(timer)
      killTree(child)
      resolvePromise({ code, signal, stdout, stderr, timedOut })
    }
    child.on('close', finish)
    child.on('error', (error) => {
      stderr = `${stderr}\n${String(error)}`
      finish(1, null)
    })
  })
}

function killTree(child) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  try {
    if (process.platform === 'win32') child.kill('SIGKILL')
    else process.kill(-child.pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

function overlayText(crewLib, { teamOn }) {
  return [
    '- insert:',
    '    - id: more-providers',
    `      name: '${MORE_PROVIDERS_LIB}'`,
    '- id: llm-pi-ai',
    '  disabled: true',
    '- id: tool-subagent',
    '  disabled: true',
    '- id: tool-subagent-fork',
    '  disabled: true',
    '- id: workflow-ptc',
    '  disabled: true',
    '- id: tool-workflow',
    '  disabled: true',
    '- insert:',
    '    - id: crew',
    `      name: '${crewLib}'`,
    '- id: agent-team',
    '  config:',
    '    maxTasks: 256',
    `    defaultEnabled: ${teamOn ? 'true' : 'false'}`,
    '- id: agent-default-model',
    '  config:',
    `    provider: ${PROVIDER}`,
    `    model: ${MODEL}`,
    `    reasoningEffort: ${EFFORT}`,
    '- id: session-persistence-jsonl',
    '  config:',
    "    root: !!js dshHomePath('sessions')",
    '    compression: none',
    '- id: session-title-llm',
    '  disabled: true',
    '',
  ].join('\n')
}

/**
 * Compose the isolated home, the crew policy, and both overlays.
 * @param out - experiment directory that owns the home and generated overlays.
 * @param crewLib - built crew host lib to mount.
 * @returns the paths and the lib hash the report cites.
 */
async function composeEnvironment(out, crewLib) {
  const home = join(out, 'home')
  const libDir = join(out, 'lib')
  await mkdir(home, { recursive: true })
  await mkdir(libDir, { recursive: true })
  const lib = join(libDir, 'crew-index.js')
  await copyText(crewLib, lib)
  const nodeModules = join(out, 'node_modules')
  try {
    await symlink(join(REPO, 'node_modules'), nodeModules, 'dir')
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  await copyText(USER_CONFIG, join(home, 'more-providers.yaml'))
  await writeFile(join(home, 'crew.yaml'), CREW_POLICY)
  const teamOn = join(out, 'overlay-team-on.patch.yml')
  const teamOff = join(out, 'overlay-team-off.patch.yml')
  await writeFile(teamOn, overlayText(lib, { teamOn: true }))
  await writeFile(teamOff, overlayText(lib, { teamOn: false }))
  return { home, lib, libHash: await sha256(lib), teamOn, teamOff }
}

async function rootSessions(entries) {
  const roots = []
  for (const entry of entries) {
    const { header } = await readEvents(entry.file)
    if ((header?.delegationDepth ?? 0) === 0) roots.push(entry)
  }
  return roots
}

async function listSessions(home) {
  const root = join(home, 'sessions')
  const found = []
  let projects = []
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch {
    return found
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const projectDir = join(root, project.name)
    let sessions = []
    try {
      sessions = await readdir(projectDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const dir = join(projectDir, session.name)
      const file = join(dir, 'session.v4.jsonl')
      if (await fileExists(file)) found.push({ id: session.name, dir, file })
    }
  }
  return found
}

async function readEvents(file) {
  const text = await readFile(file, 'utf8')
  const events = []
  let header
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === 'session') header = event
    else events.push(event)
  }
  return { header, events }
}

function resultMessages(events) {
  const results = new Map()
  for (const event of events) {
    const message = event.type === 'tool/result' ? event.data?.message : undefined
    if (message?.toolCallId !== undefined) results.set(message.toolCallId, message)
  }
  return results
}

function parseArguments(text) {
  if (typeof text !== 'string') return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function toolText(message) {
  return (message?.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

function assistantText(events) {
  return events
    .filter((event) => event.type === 'assistant/message')
    .map((event) => toolText(event.data?.message))
    .join('\n')
}

function successfulCalls(events) {
  const results = resultMessages(events)
  const calls = []
  for (const event of events) {
    if (event.type !== 'tool/call') continue
    const data = event.data ?? {}
    const result = results.get(data.callId)
    calls.push({
      name: String(data.name),
      turn: data.turn,
      step: data.step,
      time: event.time,
      args: parseArguments(data.arguments),
      ok: result !== undefined && result.isError !== true,
      output: toolText(result),
    })
  }
  return calls
}

/**
 * Count the statistics the contract defines from one measured turn window.
 * @param input - parsed events, the measured turns, and the child sessions that may hold results.
 * @returns raw counters plus the first successful dispatch.
 */
function analyzeRun(input) {
  const { events, measuredTurns, guidanceMarker = GUIDANCE_MARKER, childSessions = [] } = input
  const since =
    input.since ??
    events.find(
      (event) => typeof event.data?.turn === 'number' && measuredTurns.includes(event.data.turn),
    )?.time ??
    0
  const window = events.filter(
    (event) =>
      (event.time ?? 0) >= since &&
      (typeof event.data?.turn !== 'number' || measuredTurns.includes(event.data.turn)),
  )
  const windowEnd = window.at(-1)?.time ?? events.at(-1)?.time ?? 0
  const teamMode = events.findLast(
    (event) => event.type === 'team/mode' && (event.time ?? 0) <= windowEnd,
  )

  const measuredSystem = window.filter((event) => event.type === 'system/message')
  const systemText = measuredSystem.map((event) => toolText(event.data?.message)).join('\n')
  const anySystemText = events
    .filter((event) => event.type === 'system/message')
    .map((event) => toolText(event.data?.message))
    .join('\n')
  const guidancePresent = systemText.includes(guidanceMarker)
  const guidanceSource = guidancePresent
    ? 'measured'
    : anySystemText.includes(guidanceMarker)
      ? 'earlier snapshot'
      : 'none'
  const header = window.findLast((event) => event.type === 'request/header')
  const tools = (header?.data?.header?.tools ?? []).map((tool) => tool.name)

  const calls = successfulCalls(window)
  const failedCalls = calls
    .filter((call) => !call.ok)
    .map((call) => `${call.name}@${String(call.step)}`)
  const boardCreates = calls.filter((call) => call.ok && call.name === 'team_task_create')
  const completed = calls.filter(
    (call) => call.ok && call.name === 'team_task_update' && call.args?.action === 'complete',
  )
  const claimed = calls.filter(
    (call) => call.ok && call.name === 'team_task_update' && call.args?.action === 'claim',
  )
  const createAgents = calls.filter((call) => call.ok && call.name === 'create_agent')
  const dispatches = calls.filter((call) => {
    if (!call.ok) return false
    if (call.name === 'subagent') return true
    if (call.name !== 'send_message') return false
    return typeof call.args?.agent === 'string' && typeof call.args?.message === 'string'
  })

  const seen = new Map()
  for (const dispatch of dispatches) {
    const key = JSON.stringify(dispatch.args)
    seen.set(key, (seen.get(key) ?? 0) + 1)
  }
  const duplicateDispatches = [...seen.values()]
    .filter((count) => count > 1)
    .reduce((sum, n) => sum + n, 0)

  const finalAnswerTime = window.findLast((event) => event.type === 'assistant/message')?.time
  const relays = window
    .filter((event) => event.type === 'user/message')
    .map((event) => ({
      time: event.time ?? 0,
      text: (event.data?.content ?? [])
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join(''),
    }))
  const consumedRelays = new Set()
  const deliveredRelayTexts = new Set()
  const collected = []
  const uncollected = []
  const collectionUnknown = []
  const deliveredChildren = new Set()
  let duplicateDeliveries = 0
  for (const dispatch of dispatches) {
    if (dispatch.name !== 'subagent') {
      const target = String(dispatch.args?.agent)
      const index = relays.findIndex(
        (relay, position) =>
          !consumedRelays.has(position) &&
          relay.time > (dispatch.time ?? 0) &&
          (finalAnswerTime === undefined || relay.time <= finalAnswerTime) &&
          relay.text.includes(`Agent ${target} sent a message`),
      )
      if (index === -1) {
        uncollected.push(`message:${target}`)
        continue
      }
      const relay = relays[index]
      if (deliveredRelayTexts.has(relay.text)) {
        duplicateDeliveries += 1
        consumedRelays.add(index)
        continue
      }
      deliveredRelayTexts.add(relay.text)
      consumedRelays.add(index)
      collected.push(`message:${target}`)
      continue
    }
    if (dispatch.args?.run_in_background === false) {
      collected.push('foreground result returned')
      continue
    }
    const childId = /started subagent (\S+)/u.exec(dispatch.output)?.[1]
    if (childId !== undefined && deliveredChildren.has(childId)) {
      duplicateDeliveries += 1
      continue
    }
    const child =
      childId === undefined ? undefined : childSessions.find((entry) => entry.id.includes(childId))
    const end = child?.events.findLast((event) => event.type === 'turn/end')
    if (end !== undefined && finalAnswerTime !== undefined && (end.time ?? 0) <= finalAnswerTime) {
      collected.push(childId)
      if (childId !== undefined) deliveredChildren.add(childId)
    } else {
      uncollected.push(childId ?? 'subagent')
    }
  }

  const first = dispatches[0]
  const turnStart = window.find((event) => event.type === 'turn/start')?.time
  return {
    measuredTurns,
    teamOn: teamMode?.data?.enabled === true,
    guidancePresent,
    guidanceSource,
    systemPromptChars: systemText.length,
    tools,
    boardCreates: boardCreates.length,
    boardCompleted: completed.length,
    boardClaimed: claimed.length,
    createAgents: createAgents.length,
    dispatches: dispatches.map((call) => ({
      name: call.name,
      turn: call.turn,
      step: call.step,
      summary: redact(JSON.stringify(call.args ?? {}).slice(0, 200)),
    })),
    failedCalls,
    duplicateDispatches,
    firstDispatch:
      first === undefined
        ? null
        : {
            turn: first.turn,
            step: first.step,
            msFromTurnStart: turnStart === undefined ? null : first.time - turnStart,
          },
    collected,
    uncollected,
    collectionUnknown,
    duplicateDeliveries,
    answer: assistantText(window),
    turnStart,
    turnEnd: finalAnswerTime,
  }
}

function check(label, condition, detail) {
  if (condition) {
    console.log('ok -', label)
    return
  }
  process.exitCode = 1
  console.error('FAIL -', label, detail === undefined ? '' : `| ${detail}`)
}

function selftestCheck(failures, label, condition, detail) {
  if (condition) {
    console.log('ok -', label)
    return failures
  }
  console.error('FAIL -', label, detail === undefined ? '' : `| ${detail}`)
  return failures + 1
}

function ev(type, seq, time, data) {
  return { type, seq, time, data }
}

/** Fixed event sequences that pin the counting rules before any real run happens. */
export function selftest() {
  let failures = 0
  const base = [
    ev('turn/start', 1, 1_000, { turn: 2 }),
    ev('team/mode', 2, 1_100, { enabled: true }),
    ev('system/message', 3, 1_200, {
      turn: 2,
      step: 1,
      message: {
        role: 'system',
        content: [{ type: 'text', text: `head ${GUIDANCE_MARKER} tail` }],
      },
    }),
    ev('request/header', 4, 1_300, {
      turn: 2,
      step: 1,
      header: {
        config: { provider: PROVIDER, model: MODEL },
        tools: [{ name: 'team_task_create' }],
      },
    }),
    ev('tool/call', 5, 1_400, {
      turn: 2,
      step: 1,
      callId: 'c1',
      name: 'team_task_create',
      arguments: '{"subject":"a"}',
    }),
    ev('tool/result', 6, 1_450, {
      turn: 2,
      step: 1,
      message: { toolCallId: 'c1', content: [{ type: 'text', text: 'task a' }] },
    }),
    ev('tool/call', 7, 1_500, {
      turn: 2,
      step: 2,
      callId: 'c2',
      name: 'team_task_create',
      arguments: '{"subject":"b"}',
    }),
    ev('tool/result', 8, 1_550, {
      turn: 2,
      step: 2,
      message: { toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'boom' }] },
    }),
    ev('tool/call', 9, 1_600, {
      turn: 2,
      step: 3,
      callId: 'c3',
      name: 'create_agent',
      arguments: '{"route":"worker","description":"reviewer","role":"review code"}',
    }),
    ev('tool/result', 10, 1_650, {
      turn: 2,
      step: 3,
      message: { toolCallId: 'c3', content: [{ type: 'text', text: 'created agent child-3' }] },
    }),
    ev('tool/call', 11, 1_700, {
      turn: 2,
      step: 4,
      callId: 'c4',
      name: 'subagent',
      arguments:
        '{"route":"worker","description":"audit","prompt":"audit fmt","run_in_background":true}',
    }),
    ev('tool/result', 12, 1_750, {
      turn: 2,
      step: 4,
      message: {
        toolCallId: 'c4',
        content: [{ type: 'text', text: 'started subagent child-4 on route "worker"' }],
      },
    }),
    ev('tool/call', 13, 1_800, {
      turn: 2,
      step: 5,
      callId: 'c5',
      name: 'subagent',
      arguments:
        '{"route":"worker","description":"audit","prompt":"audit fmt","run_in_background":true}',
    }),
    ev('tool/result', 14, 1_850, {
      turn: 2,
      step: 5,
      message: {
        toolCallId: 'c5',
        content: [{ type: 'text', text: 'started subagent child-5 on route "worker"' }],
      },
    }),
    ev('tool/call', 15, 1_900, {
      turn: 2,
      step: 6,
      callId: 'c6',
      name: 'send_message',
      arguments: '{"agent":"reviewer","message":"review cache"}',
    }),
    ev('tool/result', 16, 1_950, {
      turn: 2,
      step: 6,
      message: { toolCallId: 'c6', content: [{ type: 'text', text: 'delivered' }] },
    }),
    ev('user/message', 16, 2_120, {
      content: [{ type: 'text', text: 'Agent reviewer sent a message: cache 审查完成' }],
    }),
    ev('tool/call', 16, 2_130, {
      turn: 2,
      step: 6,
      callId: 'c11',
      name: 'send_message',
      arguments: '{"agent":"reviewer","message":"review cache"}',
    }),
    ev('tool/result', 17, 2_140, {
      turn: 2,
      step: 6,
      message: { toolCallId: 'c11', content: [{ type: 'text', text: 'delivered again' }] },
    }),
    ev('user/message', 18, 2_150, {
      content: [{ type: 'text', text: 'Agent reviewer sent a message: cache 审查完成' }],
    }),
    ev('tool/call', 19, 2_000, {
      turn: 2,
      step: 7,
      callId: 'c7',
      name: 'team_task_update',
      arguments: '{"task_id":"t1","expected_revision":1,"action":"complete"}',
    }),
    ev('tool/result', 20, 2_050, {
      turn: 2,
      step: 7,
      message: { toolCallId: 'c7', content: [{ type: 'text', text: 'completed' }] },
    }),
    ev('tool/call', 19, 2_060, {
      turn: 2,
      step: 8,
      callId: 'c8',
      name: 'subagent',
      arguments:
        '{"route":"worker","description":"lost","prompt":"never collected","run_in_background":true}',
    }),
    ev('tool/result', 20, 2_070, {
      turn: 2,
      step: 8,
      message: {
        toolCallId: 'c8',
        content: [{ type: 'text', text: 'started subagent child-8 on route "worker"' }],
      },
    }),
    ev('tool/call', 21, 2_080, {
      turn: 2,
      step: 9,
      callId: 'c10',
      name: 'subagent',
      arguments:
        '{"route":"worker","description":"repeat","prompt":"same audit","run_in_background":true}',
    }),
    ev('tool/result', 22, 2_090, {
      turn: 2,
      step: 9,
      message: {
        toolCallId: 'c10',
        content: [{ type: 'text', text: 'started subagent child-4 on route "worker"' }],
      },
    }),
    ev('tool/call', 23, 2_100, {
      turn: 2,
      step: 10,
      callId: 'c9',
      name: 'subagent',
      arguments: '{"route":"worker","description":"previous","prompt":"old turn"}',
    }),
    ev('tool/result', 24, 2_110, {
      turn: 1,
      step: 10,
      message: {
        toolCallId: 'c9',
        content: [{ type: 'text', text: 'started subagent child-9 on route "worker"' }],
      },
    }),
    ev('assistant/message', 25, 2_500, {
      turn: 2,
      step: 10,
      message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] },
    }),
  ]
  const analysis = analyzeRun({
    events: base,
    measuredTurns: [2],
    childSessions: [
      { id: 'child-4', events: [ev('turn/end', 1, 2_400, { turn: 1 })] },
      { id: 'child-5', events: [] },
      { id: 'child-9', events: [ev('turn/end', 1, 2_450, { turn: 1 })] },
    ],
  })
  failures = selftestCheck(
    failures,
    'selftest: the measured window keeps the guidance marker',
    analysis.guidancePresent,
  )
  failures = selftestCheck(
    failures,
    'selftest: the measured window reads the Team switch',
    analysis.teamOn,
  )
  failures = selftestCheck(
    failures,
    'selftest: a failed task creation is not counted',
    analysis.boardCreates === 1,
    String(analysis.boardCreates),
  )
  failures = selftestCheck(
    failures,
    'selftest: completed board updates are counted',
    analysis.boardCompleted === 1,
  )
  failures = selftestCheck(
    failures,
    'selftest: creating a standby member alone is not a dispatch',
    analysis.dispatches.filter((call) => call.name === 'create_agent').length === 0,
  )
  failures = selftestCheck(
    failures,
    'selftest: successful subagents and task-bearing messages are dispatches',
    analysis.dispatches.length === 6,
    JSON.stringify(analysis.dispatches.map((call) => call.name)),
  )
  failures = selftestCheck(
    failures,
    'selftest: a pre-turn dispatch is excluded',
    !analysis.dispatches.some((call) => call.step === 10),
  )
  failures = selftestCheck(
    failures,
    'selftest: the first dispatch records turn, step and elapsed time',
    analysis.firstDispatch?.step === 4 && analysis.firstDispatch?.msFromTurnStart === 700,
    JSON.stringify(analysis.firstDispatch),
  )
  failures = selftestCheck(
    failures,
    'selftest: a repeated dispatch is reported',
    analysis.duplicateDispatches === 4,
  )
  failures = selftestCheck(
    failures,
    'selftest: a collected child result is counted once',
    analysis.collected.filter((entry) => entry === 'child-4').length === 1,
    JSON.stringify(analysis.collected),
  )
  failures = selftestCheck(
    failures,
    'selftest: a repeated delivery is not counted twice',
    analysis.duplicateDeliveries === 2 &&
      analysis.collected.filter((entry) => entry === 'message:reviewer').length === 1,
    JSON.stringify({ duplicates: analysis.duplicateDeliveries, collected: analysis.collected }),
  )
  failures = selftestCheck(
    failures,
    'selftest: an uncollected dispatch stays uncollected',
    analysis.uncollected.length === 2 &&
      analysis.uncollected.includes('child-5') &&
      analysis.uncollected.includes('child-8'),
    JSON.stringify(analysis.uncollected),
  )
  failures = selftestCheck(
    failures,
    'selftest: an agent relay message counts its send_message as collected',
    analysis.collected.includes('message:reviewer') && analysis.collectionUnknown.length === 0,
    JSON.stringify({ collected: analysis.collected, unknown: analysis.collectionUnknown }),
  )
  failures = selftestCheck(
    failures,
    'selftest: the answer comes from the measured window',
    analysis.answer === 'final answer',
  )
  failures = selftestCheck(
    failures,
    'selftest: failed calls are reported by name and step',
    analysis.failedCalls.includes('team_task_create@2'),
  )
  return failures
}

async function writeFixture(workspace, fixture) {
  for (const [path, content] of Object.entries(fixture)) {
    const target = join(workspace, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content)
  }
}

async function runSample(context, sample) {
  const { out, environment, options } = context
  const directory = join(out, options.label, `${sample.id}-${String(sample.index)}`)
  const workspace = join(directory, 'workspace')
  await mkdir(workspace, { recursive: true })
  const task = TASKS[sample.task]
  await writeFixture(workspace, task.fixture)
  const beforeHashes = {}
  for (const path of task.tests ?? []) beforeHashes[path] = await sha256(join(workspace, path))
  const overlay = sample.scenario === 'ctrl' ? environment.teamOff : environment.teamOn
  const beforeIds = new Set((await listSessions(environment.home)).map((entry) => entry.id))
  const startedAt = Date.now()

  const result = {
    group: options.label,
    task: sample.id,
    scenario: sample.scenario,
    repeat: sample.index,
    startedAt: new Date(startedAt).toISOString(),
    workspace,
    sessionId: undefined,
    setupOk: undefined,
    exitCode: undefined,
    timedOut: false,
    durationMs: 0,
    failure: undefined,
  }

  if (sample.scenario === 'm' || sample.scenario === 'b') {
    const setupPrompt = sample.scenario === 'b' ? SETUP_BRANCH_PROMPT : SETUP_MEMBER_PROMPT
    const setup = await boot(context, overlay, setupPrompt, workspace, undefined)
    result.setupExitCode = setup.code
    result.setupTimedOut = setup.timedOut
    if (setup.code !== 0 || setup.timedOut || setup.stderr.includes('did not activate')) {
      result.failure = `setup run failed (exit ${String(setup.code)}${setup.timedOut ? ', timed out' : ''})`
      return result
    }
    const sessions = await listSessions(environment.home)
    const created = await rootSessions(sessions.filter((entry) => !beforeIds.has(entry.id)))
    if (created.length !== 1) {
      result.failure = `setup created ${String(created.length)} root sessions`
      return result
    }
    result.sessionId = created[0].id
    const setupRun = await readEvents(created[0].file)
    const setupAnalysis = analyzeRun({
      events: setupRun.events,
      measuredTurns: [
        ...new Set(
          setupRun.events
            .map((event) => event.data?.turn)
            .filter((turn) => typeof turn === 'number'),
        ),
      ],
    })
    result.setupOk =
      sample.scenario === 'b'
        ? setupAnalysis.dispatches.some((dispatch) => dispatch.name === 'subagent')
        : setupAnalysis.createAgents > 0
    if (!result.setupOk) {
      result.failure =
        sample.scenario === 'b' ? 'setup dispatched no branch' : 'setup created no member'
      return result
    }
    const measured = await boot(context, overlay, task.prompt, workspace, result.sessionId)
    result.exitCode = measured.code
    result.timedOut = measured.timedOut
    result.stdout = redact(tail(measured.stdout))
    result.stderr = redact(tail(measured.stderr))
    result.measuredStart = measured.startedAt
  } else {
    const measured = await boot(context, overlay, task.prompt, workspace, undefined)
    result.exitCode = measured.code
    result.timedOut = measured.timedOut
    result.stdout = redact(tail(measured.stdout))
    result.stderr = redact(tail(measured.stderr))
    result.measuredStart = measured.startedAt
    const sessions = await listSessions(environment.home)
    const created = await rootSessions(sessions.filter((entry) => !beforeIds.has(entry.id)))
    if (created.length > 0) result.sessionId = created[0].id
  }
  result.durationMs = Date.now() - startedAt
  if (result.sessionId === undefined) {
    result.failure = 'no session persisted'
    return result
  }
  const session = (await listSessions(environment.home)).find(
    (entry) => entry.id === result.sessionId,
  )
  if (session === undefined) {
    result.failure = 'session directory not found'
    return result
  }
  const { events } = await readEvents(session.file)
  const measured = events.filter((event) => (event.time ?? 0) >= result.measuredStart)
  const measuredTurns = [
    ...new Set(
      measured.map((event) => event.data?.turn).filter((turn) => typeof turn === 'number'),
    ),
  ]
  const childSessions = []
  for (const entry of await listSessions(environment.home)) {
    if (entry.id === result.sessionId) continue
    const child = await readEvents(entry.file)
    childSessions.push({ id: entry.id, events: child.events })
  }
  const analysis = analyzeRun({
    events,
    measuredTurns,
    since: result.measuredStart,
    guidanceMarker: options.guidanceMarker,
    childSessions,
  })
  analysis.answer = redact(analysis.answer)
  result.analysis = analysis
  if (result.timedOut) result.failure = 'timed out before the final answer'
  else if (result.exitCode !== 0) result.failure = `dsh exited with code ${String(result.exitCode)}`
  else if (result.stderr?.includes('did not activate')) result.failure = 'plugin failed to activate'
  if (result.failure !== undefined) return result
  const acceptance = await task.check({ workspace, answer: analysis.answer })
  result.acceptance = acceptance
  if (beforeHashes !== undefined && Object.keys(beforeHashes).length > 0) {
    const changed = []
    for (const [path, hash] of Object.entries(beforeHashes)) {
      if ((await sha256(join(workspace, path))) !== hash) changed.push(path)
    }
    if (changed.length > 0) {
      result.acceptance = { pass: false, detail: `tests modified: ${changed.join(', ')}` }
    }
  }
  return result
}

async function boot(context, overlay, prompt, workspace, sessionId) {
  const { out, environment, options } = context
  const args = ['headless', '--patch', overlay]
  if (sessionId !== undefined) args.push('--session-id', sessionId)
  args.push(prompt)
  const startedAt = Date.now()
  const outcome = await runProcess('dsh', args, {
    cwd: workspace,
    timeoutMs: options.timeoutMs,
    env: { ...process.env, DSH_HOME: environment.home, DSH_TELEMETRY_DISABLED: '1' },
  })
  const log = join(out, 'logs', `${basenameSafe(prompt)}-${String(startedAt)}.log`)
  await mkdir(dirname(log), { recursive: true })
  await writeFile(
    log,
    redact(
      `$ dsh ${args.slice(0, -1).join(' ')} <prompt>\nexit=${String(outcome.code)} timedOut=${String(outcome.timedOut)}\n\n--- stdout ---\n${outcome.stdout}\n--- stderr ---\n${outcome.stderr}\n`,
    ),
  )
  return { ...outcome, startedAt }
}

function basenameSafe(text) {
  return text
    .trim()
    .split('\n')[0]
    .replaceAll(/[^\p{L}\p{N}]+/gu, '-')
    .slice(0, 40)
}

function rate(numerator, denominator) {
  return denominator === 0
    ? 'n/a'
    : `${String(numerator)}/${String(denominator)} (${String(Math.round((numerator / denominator) * 100))}%)`
}

function rateRow(label, subset) {
  const withBoard = subset.filter((run) => run.analysis.boardCreates > 0).length
  const withDispatch = subset.filter((run) => run.analysis.dispatches.length > 0).length
  const completed = subset.filter((run) => run.acceptance?.pass === true).length
  const collected = subset.reduce((sum, run) => sum + run.analysis.collected.length, 0)
  const known = subset.reduce(
    (sum, run) => sum + run.analysis.collected.length + run.analysis.uncollected.length,
    0,
  )
  const overDelegated = subset.filter(
    (run) => run.analysis.boardCreates > 0 || run.analysis.dispatches.length > 0,
  ).length
  return {
    label,
    samples: subset.length,
    board: rate(withBoard, subset.length),
    dispatched: rate(withDispatch, subset.length),
    completed: rate(completed, subset.length),
    collected: rate(collected, known),
    overDelegated: rate(overDelegated, subset.length),
  }
}

function summarize(runs, group) {
  const finished = runs.filter((run) => run.analysis !== undefined)
  const parallel = finished.filter(
    (run) => run.scenario !== 'ctrl' && ['p1', 'p2', 'p3'].includes(run.task.slice(0, 2)),
  )
  const trivial = finished.filter((run) => ['s1', 'r1'].includes(run.task))
  return {
    group,
    finished: finished.length,
    failed: runs.length - finished.length,
    rows: [rateRow('parallel', parallel), rateRow('simple/serial', trivial)],
  }
}

function runRow(run) {
  const analysis = run.analysis
  const first = analysis?.firstDispatch
  const collected =
    analysis === undefined
      ? '?'
      : `${String(analysis.collected.length)}/${String(analysis.collected.length + analysis.uncollected.length)}${analysis.collectionUnknown.length > 0 ? ` +${String(analysis.collectionUnknown.length)}?` : ''}`
  const cells = [
    run.task,
    String(run.repeat),
    analysis === undefined ? '?' : String(analysis.teamOn),
    analysis === undefined
      ? '?'
      : analysis.guidanceSource === 'earlier snapshot'
        ? 'earlier'
        : analysis.guidanceSource === 'measured'
          ? 'measured'
          : 'none',
    analysis === undefined ? '?' : String(analysis.boardCreates),
    analysis === undefined ? '?' : String(analysis.dispatches.length),
    first === null || first === undefined
      ? 'none'
      : `${String(first.turn)}/${String(first.step)}/${String(first.msFromTurnStart)}`,
    collected,
    run.acceptance === undefined ? 'n/a' : run.acceptance.pass ? 'pass' : 'fail',
    run.failure ?? '',
  ]
  return `| ${cells.join(' | ')} |`
}

async function writeReport(out, meta, runs) {
  const header = [
    '# Crew proactive collaboration experiment',
    '',
    `- started: ${meta.startedAt}`,
    `- crew lib: ${meta.crewLib} sha256 ${meta.libHash}`,
    `- provider/model: ${PROVIDER}/${MODEL} effort ${EFFORT}`,
    `- tasks: ${meta.tasks.join(', ')}; repeat ${String(meta.repeat)}; timeout ${String(meta.timeoutMs)} ms`,
    `- guidance marker: ${JSON.stringify(meta.guidanceMarker)}`,
    '',
    '## Runs',
    '',
    '| task | sample | team on | guidance | board creates | dispatches | first dispatch (turn/step/ms) | collected | acceptance | failure |',
    '| --- | ---: | --- | --- | ---: | ---: | --- | --- | --- | --- |',
  ]
  const answers = runs
    .filter((run) => run.analysis !== undefined)
    .map(
      (run) =>
        `- ${run.task}#${String(run.repeat)} answer: ${run.analysis.answer.replaceAll('\n', ' ').slice(0, 300)}`,
    )
  const problems = runs
    .filter(
      (run) =>
        run.failure !== undefined ||
        (run.analysis !== undefined &&
          (run.analysis.failedCalls.length > 0 ||
            run.analysis.uncollected.length > 0 ||
            run.analysis.duplicateDeliveries > 0 ||
            run.analysis.duplicateDispatches > 0)),
    )
    .map((run) => {
      const analysis = run.analysis
      return [
        `- ${run.task}#${String(run.repeat)}`,
        `failure=${run.failure ?? 'none'}`,
        `failed calls=[${analysis?.failedCalls.join(', ') ?? ''}]`,
        `uncollected=[${analysis?.uncollected.join(', ') ?? ''}]`,
        `duplicate deliveries=${String(analysis?.duplicateDeliveries ?? 0)}`,
        `duplicate dispatches=${String(analysis?.duplicateDispatches ?? 0)}`,
      ].join('; ')
    })
  const text = [
    ...header,
    '',
    '`results.json` is the canonical record; this table lists timeouts, failed tool calls,',
    'duplicate deliveries and uncollected results separately under Problems.',
    '',
    ...runs.map((run) => runRow(run)),
    '',
    '## Problems',
    '',
    ...(problems.length === 0 ? ['none'] : problems),
    '',
    '## Totals',
    '',
    ...answers,
    '',
  ].join('\n')
  await writeFile(join(out, 'report.md'), text)
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      'crew-lib': { type: 'string' },
      label: { type: 'string', default: 'variant' },
      tasks: { type: 'string' },
      repeat: { type: 'string', default: '1' },
      'timeout-ms': { type: 'string', default: '600000' },
      'guidance-marker': { type: 'string', default: GUIDANCE_MARKER },
      check: { type: 'boolean', default: false },
      append: { type: 'boolean', default: false },
      selftest: { type: 'boolean', default: false },
    },
  })
  if (values.selftest) {
    process.exitCode = selftest() === 0 ? 0 : 1
    return
  }
  const out = values.out === undefined ? undefined : resolve(values.out)
  if (out === undefined) throw new TypeError(USAGE)
  const crewLib = values['crew-lib'] === undefined ? undefined : resolve(values['crew-lib'])
  if (crewLib === undefined) throw new TypeError(USAGE)
  if (!(await fileExists(crewLib))) throw new TypeError(`crew lib not found: ${crewLib}`)
  if (!(await fileExists(MORE_PROVIDERS_LIB))) throw new TypeError('build more-providers first')
  await mkdir(out, { recursive: true })
  const environment = await composeEnvironment(out, crewLib)
  const options = {
    label: values.label,
    tasks: (values.tasks ?? 'p1e,p1m,p2e,p3e,s1,r1')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ''),
    repeat: Number(values.repeat),
    timeoutMs: Number(values['timeout-ms']),
    guidanceMarker: values['guidance-marker'],
  }

  if (values.check) {
    const dump = await runProcess(
      'dsh',
      ['--profile', 'headless', '--patch', environment.teamOn, '--dump-config'],
      { cwd: out, timeoutMs: 120_000, env: { ...process.env, DSH_HOME: environment.home } },
    )
    const text = dump.stdout
    check('check: the dump exits 0', dump.code === 0, dump.stderr.slice(-500))
    check('check: crew is mounted from the built lib', text.includes(environment.lib))
    check('check: more-providers is mounted', text.includes('id: more-providers'))
    check('check: agent-team is mounted', text.includes('id: agent-team'))
    console.log(`crew lib sha256 ${environment.libHash}`)
    return
  }

  const samples = []
  for (const id of options.tasks) {
    const expanded = expandTask(id)
    for (let index = 1; index <= options.repeat; index += 1) samples.push({ ...expanded, index })
  }
  const meta = {
    startedAt: new Date().toISOString(),
    crewLib,
    libHash: environment.libHash,
    tasks: options.tasks,
    repeat: options.repeat,
    timeoutMs: options.timeoutMs,
    guidanceMarker: options.guidanceMarker,
  }
  const runs = []
  for (const sample of samples) {
    const run = await runSample({ out, environment, options }, sample)
    runs.push(run)
    const analysis = run.analysis
    console.log(
      `${sample.id}#${String(sample.index)} guidance=${String(analysis?.guidancePresent)} board=${String(analysis?.boardCreates)} dispatch=${String(analysis?.dispatches.length)} accept=${String(run.acceptance?.pass)} ${run.failure ?? ''}`,
    )
  }
  const previous = values.append
    ? await readFile(join(out, 'results.json'), 'utf8').then(
        (text) => JSON.parse(text),
        () => ({ runs: [] }),
      )
    : { runs: [] }
  const allRuns = [...previous.runs, ...runs]
  const summary = summarize(allRuns, options.label)
  await writeFile(
    join(out, 'results.json'),
    `${JSON.stringify({ meta, summary, runs: allRuns }, undefined, 2)}\n`,
  )
  await writeReport(out, meta, allRuns)
  console.log('')
  console.log(`## ${options.label}`)
  for (const row of summary.rows) {
    console.log(
      `${row.label}: samples ${String(row.samples)} | board ${row.board} | dispatch ${row.dispatched} | accepted ${row.completed} | collected ${row.collected} | over-delegated ${row.overDelegated}`,
    )
  }
  const failed = allRuns
    .filter((run) => run.failure !== undefined)
    .map((run) => `${run.task}#${String(run.repeat)}: ${run.failure}`)
  console.log(failed.length === 0 ? 'no failed runs' : `failed runs:\n${failed.join('\n')}`)
  console.log(`report: ${relative(process.cwd(), join(out, 'report.md'))}`)
}

const entry = process.argv[1] === undefined ? undefined : pathToFileURL(process.argv[1]).href
if (entry === import.meta.url) {
  await main()
}
