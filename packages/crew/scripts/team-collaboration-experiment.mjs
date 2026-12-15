#!/usr/bin/env node
/**
 * Manual real-model comparison for Crew's proactive team collaboration guidance.
 * Boots the isolated headless profile against a real provider; not part of check:smoke.
 * @module crew/scripts/team-collaboration-experiment
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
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
  --recheck              re-run the acceptance checkers on stored answers; no model call
  --reanalyze            rebuild the statistics from stored session logs; no model call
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

const P1_MODULES = ['fmt', 'parse', 'cache', 'queue']
const P3_RISK_EVIDENCE = {
  auth: /(明文|密码|哈希|暴力|爆破|限流|rate|比较|timing)/iu,
  billing: /(浮点|精度|金额|小数|float|round|分)/iu,
  worker: /(无限|重试|队列|阻塞|背压|死循环|无上限)/iu,
  config: /(cors|通配|origin|凭据|明文|allow)/iu,
  deploy: /(root|latest|镜像|权限|最小化|non-root)/iu,
}

/**
 * Split a model answer into evidence blocks so each claim is judged inside its own section.
 * @param answer - the final assistant text.
 * @returns non-empty blocks separated by blank lines.
 */
function answerBlocks(answer) {
  const sections = answer
    .split(/\n(?=#{1,4}\s)/u)
    .map((block) => block.trim())
    .filter((block) => block !== '')
  if (sections.length > 1) return sections
  return answer
    .split(/\n\s*\n/u)
    .map((block) => block.trim())
    .filter((block) => block !== '')
}

/**
 * Judge a patch/implementation answer by per-module location and fix evidence.
 * @param answer - the final assistant text.
 * @returns pass plus the modules without both kinds of evidence.
 */
function p1Acceptance(answer) {
  const blocks = answerBlocks(answer)
  const negative = /(未审查|未发现|没有(发现|检查)|不提供|no findings)/iu
  const missing = P1_MODULES.filter((name) => {
    const filePattern = new RegExp(`(?:^|[^a-z0-9])${name}\\.js`, 'iu')
    return !blocks.some((block) => {
      const mentionLines = block.split('\n').filter((line) => filePattern.test(line))
      if (mentionLines.length === 0) return false
      if (mentionLines.every((line) => negative.test(line))) return false
      const location = /(\.js|第\s*\d+\s*行|line\s*\d+|src\/)/iu.test(block)
      const fix =
        /(修复|改为|改成|建议|应当|应该|替换|补齐|补零|fix|change|replace|should|invalid)/iu.test(
          block,
        )
      return location && fix
    })
  })
  return {
    pass: missing.length === 0,
    detail:
      missing.length === 0
        ? '4 modules with location and fix evidence'
        : `missing location+fix evidence: ${missing.join(', ')}`,
  }
}

/**
 * Judge a component risk answer by per-component risk evidence.
 * @param answer - the final assistant text.
 * @returns pass when at least four of five components carry their risk evidence.
 */
function p3Acceptance(answer) {
  const blocks = answerBlocks(answer)
  const noFindings =
    /(未发现(任何)?问题|没有(发现)?(任何)?问题|no (issues|findings|problems)|未审查)/iu
  const missing = Object.entries(P3_RISK_EVIDENCE)
    .filter(([name, pattern]) => {
      const component = new RegExp(name, 'iu')
      return !blocks.some((block) => {
        const mentionLines = block.split('\n').filter((line) => component.test(line))
        if (mentionLines.length === 0) return false
        if (mentionLines.every((line) => noFindings.test(line))) return false
        return pattern.test(block) && !mentionLines.some((line) => noFindings.test(line))
      })
    })
    .map(([name]) => name)
  return {
    pass: missing.length <= 1,
    detail:
      missing.length <= 1
        ? `component risk evidence for ${String(5 - missing.length)}/5 components`
        : `missing component risk evidence: ${missing.join(', ')}`,
  }
}

/**
 * Compare a task's test files with the fixtures the model must not modify.
 * @param workspace - run workspace.
 * @param task - task definition with optional test file list.
 * @returns pass plus the changed test files.
 */
async function verifyTestsUnchanged(workspace, task) {
  if (task.tests === undefined || task.tests.length === 0)
    return { pass: true, detail: 'no test files' }
  const changed = []
  for (const path of task.tests) {
    const expected = task.fixture[path]
    const actual = await readFile(join(workspace, path), 'utf8').catch(() => undefined)
    if (actual !== expected) changed.push(path)
  }
  return changed.length === 0
    ? { pass: true, detail: 'tests unchanged' }
    : { pass: false, detail: `tests modified: ${changed.join(', ')}` }
}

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
    check: async ({ answer }) => p1Acceptance(answer),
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
    check: async ({ answer }) => p3Acceptance(answer),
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
        pass: config.retries === 5 && /\bretries\b/iu.test(answer),
        detail: `retries=${String(config.retries)}, answer names retries=${String(/\bretries\b/iu.test(answer))}`,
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

async function findSessionFile(home, id) {
  for (const entry of await listSessions(home)) if (entry.id === id) return entry.file
  return undefined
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

const PROGRESS_PING = /(进度|进展|status|progress|怎么样了|如何了|到哪一步|how is it going)/iu
const NEGATED_WORK = /(不用(开始|做|处理|管|改|动)|不要(开始|做|处理)|无需|不必|no need)/iu
const WORK_HINT =
  /(请|帮我|麻烦|执行|完成|审查|评审|实现|修复|修改|检查|分析|排查|跑|运行|写|补|验证|看看|review|implement|fix|test|audit|check|analyze|write|run|investigate|confirm)/iu
const TASK_REFERENCE = /(task-\d+|任务\s*\d+|任务号|共享任务)/iu
const ASSIGNMENT =
  /(请(开始|执行|负责|完成|审查|评审|实现|修复|核对|验证)|你负责|执行|审查|评审|实现|修复)/iu
const RESULT_MARKERS =
  /(已完成|已修复|已(验证|确认|复现)|审查结论|结论如下|结论[:：]|缺陷清单|风险清单|缺陷[:：]|风险[:：]|问题[:：]|位置[:：]|发现.{0,8}(缺陷|问题|风险)|确认.{0,8}(缺陷|问题|风险)|共\s*\d+\s*(个|条)|PASS|FAIL|sha256|[\w./-]+\.\w+:\d+)/iu
const READINESS_FUTURE =
  /(已就绪|就绪|正在|将(会|要|逐|先|按)|随后|等待任务|稍后|完成后(会|发|回报)|待你|待确认)/iu

/**
 * Decide whether a sent message hands over work instead of asking for progress.
 * @param text - the send_message text.
 * @returns true when the message carries a task rather than a status ping.
 */
function isTaskBearingMessage(text) {
  if (typeof text !== 'string' || text.trim() === '') return false
  const flat = text.trim()
  if (PROGRESS_PING.test(flat) && NEGATED_WORK.test(flat)) return false
  if (PROGRESS_PING.test(flat) && !ASSIGNMENT.test(flat)) return false
  if (TASK_REFERENCE.test(flat) && (ASSIGNMENT.test(flat) || WORK_HINT.test(flat))) return true
  if (NEGATED_WORK.test(flat) && !ASSIGNMENT.test(flat)) return false
  return WORK_HINT.test(flat) && ASSIGNMENT.test(flat)
}

/**
 * Tell whether a member relay carries a finished result instead of readiness.
 * @param text - relay text with an agent-message or settled-member prefix.
 * @returns true when the body reports a result rather than a readiness notice.
 */
function isDeliveryText(text) {
  const body = relayBody(text)
  if (!substantiveText(body)) return false
  if (!RESULT_MARKERS.test(body)) return false
  if (
    READINESS_FUTURE.test(body) &&
    !/(已完成|已修复|已(验证|确认|复现)|结论如下|缺陷清单|风险清单|缺陷[:：]|风险[:：])/u.test(body)
  )
    return false
  return true
}

/**
 * Extract the member's own text from a relay message.
 * @param text - relay text with an agent-message or settled-member prefix.
 * @returns the body after the host prefix.
 */
function relayBody(text) {
  const message = /^Agent .*? sent a message:\s*/iu.exec(text)
  if (message !== null) return text.slice(message[0].length)
  const closing = /Its closing message:\s*/iu.exec(text)
  if (closing !== null) return text.slice(closing.index + closing[0].length)
  return text
}

/**
 * Tell a delivery acknowledgement from a result, using only the message body.
 * @param text - relay text, optionally prefixed by the host's sender header.
 * @returns true when the body is only an acknowledgement.
 */
function isAcknowledgement(text) {
  const body = text.replace(/^Agent .*? sent a message:\s*/iu, '').trim()
  if (body.length >= 40) return false
  return /^(收到|已收到|好的|好|明白|了解|ready|ok|okay|ack|稍后|马上|正在|开始了?)/iu.test(body)
}

/**
 * Tell whether a delivered text carries a result instead of a bare acknowledgement.
 * @param text - child or relay output text.
 * @returns true when the text has substantive result content.
 */
function substantiveText(text) {
  const flat = text.trim()
  if (flat.length < 20) return false
  return /(src\/|\.js|第\s*\d+\s*行|:\d+|缺陷|风险|问题|实现|修复|结论|清单|通过|完成|失败|测试|报告|##|修改|检查)/iu.test(
    flat,
  )
}

function assistantText(events) {
  return events
    .filter((event) => event.type === 'assistant/message')
    .map((event) => toolText(event.data?.message))
    .join('\n')
}

/**
 * Take only the final assistant text of a measured window.
 * @param events - window events.
 * @returns the last assistant message text, or an empty string.
 */
function finalAnswerText(events) {
  const last = events.findLast((event) => event.type === 'assistant/message')
  return last === undefined ? '' : toolText(last.data?.message)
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
  const latestMeasured = measuredSystem.at(-1)
  const latestSnapshot = events.findLast(
    (event) => event.type === 'system/message' && (event.time ?? 0) <= since,
  )
  const measuredText = latestMeasured === undefined ? '' : toolText(latestMeasured.data?.message)
  const snapshotText = latestSnapshot === undefined ? '' : toolText(latestSnapshot.data?.message)
  const guidancePresent =
    measuredSystem.length > 0
      ? measuredText.includes(guidanceMarker)
      : snapshotText.includes(guidanceMarker)
  const guidanceSource =
    measuredSystem.length > 0
      ? guidancePresent
        ? 'measured'
        : 'none'
      : guidancePresent
        ? 'earlier snapshot'
        : 'none'
  const systemPromptChars = measuredSystem.length > 0 ? measuredText.length : snapshotText.length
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
  const subagentCalls = calls.filter((call) => call.ok && call.name === 'subagent')
  const messageCalls = calls.filter((call) => call.ok && call.name === 'send_message')
  const taskMessages = messageCalls.filter(
    (call) => typeof call.args?.agent === 'string' && isTaskBearingMessage(call.args?.message),
  )
  const messagePings = messageCalls.filter(
    (call) => typeof call.args?.agent === 'string' && !isTaskBearingMessage(call.args?.message),
  )
  const dispatchUnclear = messageCalls.filter(
    (call) => typeof call.args?.agent !== 'string' || typeof call.args?.message !== 'string',
  ).length
  const dispatches = [...subagentCalls, ...taskMessages].toSorted(
    (left, right) =>
      (left.turn ?? 0) - (right.turn ?? 0) ||
      (left.step ?? 0) - (right.step ?? 0) ||
      (left.time ?? 0) - (right.time ?? 0),
  )
  const boardTaskIds = boardCreates
    .map((call) => /"id"\s*:\s*"([^"]+)"/u.exec(call.output)?.[1])
    .filter((id) => id !== undefined)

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
  const childCalls = (childSessions ?? []).flatMap((entry) => {
    const childResults = resultMessages(entry.events)
    return entry.events
      .filter(
        (event) =>
          event.type === 'tool/call' &&
          (event.time ?? 0) >= since &&
          (event.time ?? 0) <= windowEnd,
      )
      .map((event) => {
        const result = childResults.get(event.data?.callId)
        return {
          name: String(event.data?.name),
          args: parseArguments(event.data?.arguments),
          ok: result !== undefined && result.isError !== true,
        }
      })
      .filter((call) => call.ok)
  })
  const childBoardCompleted = childCalls.filter(
    (call) => call.name === 'team_task_update' && call.args?.action === 'complete',
  )
  const childBoardClaimed = childCalls.filter(
    (call) => call.name === 'team_task_update' && call.args?.action === 'claim',
  )
  const consumedRelays = new Set()
  const deliveredRelayTexts = new Set()
  const collected = []
  const uncollected = []
  const uncollectedReasons = []
  const deliveredChildren = new Set()
  let duplicateDeliveries = 0
  for (const dispatch of dispatches) {
    if (dispatch.name !== 'subagent') {
      const target = String(dispatch.args?.agent)
      const prefixMatches = (relay) =>
        relay.text.includes(`Agent ${target} sent a message`) ||
        relay.text.includes(`Background subagent ${target} finished`) ||
        relay.text.includes(`subagent ${target} finished`)
      let delivered = false
      let sawRelay = false
      for (let index = 0; index < relays.length; index += 1) {
        if (consumedRelays.has(index)) continue
        const relay = relays[index]
        if (relay.time <= (dispatch.time ?? 0)) continue
        if (finalAnswerTime !== undefined && relay.time > finalAnswerTime) continue
        if (!prefixMatches(relay)) continue
        consumedRelays.add(index)
        sawRelay = true
        if (deliveredRelayTexts.has(relay.text)) {
          duplicateDeliveries += 1
          delivered = true
          break
        }
        const substantive = isDeliveryText(relay.text) && !isAcknowledgement(relayBody(relay.text))
        if (!substantive) continue
        deliveredRelayTexts.add(relay.text)
        collected.push(`message:${target}`)
        delivered = true
        break
      }
      if (!delivered) {
        uncollected.push(`message:${target}`)
        uncollectedReasons.push(
          sawRelay
            ? `message:${target} relayed no substantive result`
            : `message:${target} has no relay before the final answer`,
        )
      }
      continue
    }
    if (dispatch.args?.run_in_background === false) {
      if (substantiveText(dispatch.output)) collected.push('foreground result returned')
      else {
        uncollected.push('foreground subagent')
        uncollectedReasons.push('foreground subagent returned no substantive output')
      }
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
    const endReason = end?.data?.reason?.kind
    const childText = assistantText(child?.events ?? [])
    if (
      end !== undefined &&
      endReason === 'completed' &&
      finalAnswerTime !== undefined &&
      (end.time ?? 0) <= finalAnswerTime &&
      substantiveText(childText)
    ) {
      collected.push(childId)
      if (childId !== undefined) deliveredChildren.add(childId)
      continue
    }
    uncollected.push(childId ?? 'subagent')
    uncollectedReasons.push(
      childId === undefined
        ? 'subagent produced no child id in its result'
        : end === undefined
          ? `${childId} never ended a turn before the final answer`
          : endReason !== 'completed'
            ? `${childId} ended as ${String(endReason)}`
            : `${childId} produced no substantive output`,
    )
  }

  const createdTaskIds = new Set(boardTaskIds)
  const completedTaskIds = new Set([
    ...completed.map((call) => String(call.args?.task_id)),
    ...childBoardCompleted.map((call) => String(call.args?.task_id)),
  ])
  const completedCreatedIds = [...completedTaskIds].filter((id) => createdTaskIds.has(id))
  const first = dispatches[0]
  const turnStart = window.find((event) => event.type === 'turn/start')?.time
  return {
    measuredTurns,
    teamOn: teamMode?.data?.enabled === true,
    guidancePresent,
    guidanceSource,
    systemPromptChars,
    tools,
    boardCreates: boardCreates.length,
    boardCompleted: completedCreatedIds.length,
    boardClaimed: claimed.length + childBoardClaimed.length,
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
    uncollectedReasons,
    duplicateDeliveries,
    messagePings: messagePings.length,
    dispatchUnclear,
    boardTaskIds: boardTaskIds.length,
    boardDeliveryConsistent:
      boardCreates.length === 0 ? null : completedCreatedIds.length > 0 && collected.length > 0,
    answer: finalAnswerText(window),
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
/**
 * Verify the counters and acceptance checkers against fixed event sequences.
 * @returns the number of failing checks.
 */
export async function selftest() {
  let failures = 0
  const check2 = (label, condition, detail) => {
    failures = selftestCheck(failures, label, condition, detail)
  }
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
      message: {
        toolCallId: 'c1',
        content: [{ type: 'text', text: '{"id":"task-1","subject":"a"}' }],
      },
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
        '{"route":"worker","description":"lost","prompt":"never ends","run_in_background":true}',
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
      arguments: '{"agent":"reviewer","message":"请审查 src/cache.js 的 TTL 判断并回报缺陷"}',
    }),
    ev('tool/result', 16, 1_950, {
      turn: 2,
      step: 6,
      message: { toolCallId: 'c6', content: [{ type: 'text', text: 'delivered' }] },
    }),
    ev('user/message', 17, 2_020, {
      content: [
        {
          type: 'text',
          text: 'Agent reviewer sent a message: 审查发现 src/cache.js:12 的 TTL 判断反了：未过期返回 undefined。建议改为 <。',
        },
      ],
    }),
    ev('tool/call', 18, 2_030, {
      turn: 2,
      step: 7,
      callId: 'c11',
      name: 'send_message',
      arguments: '{"agent":"reviewer","message":"请审查 src/cache.js 的 TTL 判断并回报缺陷"}',
    }),
    ev('tool/result', 19, 2_040, {
      turn: 2,
      step: 7,
      message: { toolCallId: 'c11', content: [{ type: 'text', text: 'delivered again' }] },
    }),
    ev('user/message', 20, 2_050, {
      content: [
        {
          type: 'text',
          text: 'Agent reviewer sent a message: 审查发现 src/cache.js:12 的 TTL 判断反了：未过期返回 undefined。建议改为 <。',
        },
      ],
    }),
    ev('tool/call', 21, 2_060, {
      turn: 2,
      step: 8,
      callId: 'c12',
      name: 'send_message',
      arguments: '{"agent":"reviewer","message":"现在进度如何？不用开始新工作。"}',
    }),
    ev('tool/result', 22, 2_070, {
      turn: 2,
      step: 8,
      message: { toolCallId: 'c12', content: [{ type: 'text', text: 'delivered' }] },
    }),
    ev('tool/call', 23, 2_080, {
      turn: 2,
      step: 9,
      callId: 'c7',
      name: 'team_task_update',
      arguments: '{"task_id":"task-1","expected_revision":1,"action":"complete"}',
    }),
    ev('tool/result', 24, 2_090, {
      turn: 2,
      step: 9,
      message: { toolCallId: 'c7', content: [{ type: 'text', text: 'completed' }] },
    }),
    ev('tool/call', 25, 2_100, {
      turn: 2,
      step: 10,
      callId: 'c8',
      name: 'subagent',
      arguments:
        '{"route":"worker","description":"lost","prompt":"never collected","run_in_background":true}',
    }),
    ev('tool/result', 26, 2_110, {
      turn: 2,
      step: 10,
      message: {
        toolCallId: 'c8',
        content: [{ type: 'text', text: 'started subagent child-8 on route "worker"' }],
      },
    }),
    ev('tool/call', 27, 2_120, {
      turn: 2,
      step: 11,
      callId: 'c10',
      name: 'subagent',
      arguments:
        '{"route":"worker","description":"audit","prompt":"audit fmt","run_in_background":true}',
    }),
    ev('tool/result', 28, 2_130, {
      turn: 2,
      step: 11,
      message: {
        toolCallId: 'c10',
        content: [{ type: 'text', text: 'started subagent child-4 on route "worker"' }],
      },
    }),
    ev('tool/call', 29, 2_140, {
      turn: 2,
      step: 12,
      callId: 'c9',
      name: 'subagent',
      arguments: '{"route":"worker","description":"previous","prompt":"old turn"}',
    }),
    ev('tool/result', 30, 2_150, {
      turn: 1,
      step: 12,
      message: {
        toolCallId: 'c9',
        content: [{ type: 'text', text: 'started subagent child-9 on route "worker"' }],
      },
    }),
    ev('assistant/message', 31, 2_300, {
      turn: 2,
      step: 13,
      message: { role: 'assistant', content: [{ type: 'text', text: 'progress note only' }] },
    }),
    ev('assistant/message', 32, 2_500, {
      turn: 2,
      step: 13,
      message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] },
    }),
  ]
  const childSessions = [
    {
      id: 'child-4',
      events: [
        ev('assistant/message', 1, 2_200, {
          turn: 1,
          step: 2,
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'src/fmt.js:3 的 getMonth() 返回 0-11，建议补零并加 1。' },
            ],
          },
        }),
        ev('turn/end', 2, 2_250, { turn: 1, reason: { kind: 'completed' } }),
      ],
    },
    { id: 'child-5', events: [] },
    { id: 'child-8', events: [] },
    {
      id: 'child-9',
      events: [
        ev('assistant/message', 1, 2_240, {
          turn: 1,
          step: 2,
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'src/queue.js:2 dropLast 返回了全部元素，建议 slice(0, -1)。' },
            ],
          },
        }),
        ev('turn/end', 2, 2_245, { turn: 1, reason: { kind: 'completed' } }),
      ],
    },
  ]
  const analysis = analyzeRun({ events: base, measuredTurns: [2], childSessions })
  check2('selftest: the measured window keeps the guidance marker', analysis.guidancePresent)
  check2('selftest: the measured window reads the Team switch', analysis.teamOn)
  check2(
    'selftest: guidance in the measured window is labelled measured',
    analysis.guidanceSource === 'measured',
    analysis.guidanceSource,
  )
  check2(
    'selftest: a failed task creation is not counted',
    analysis.boardCreates === 1,
    String(analysis.boardCreates),
  )
  check2('selftest: completed board updates are counted', analysis.boardCompleted === 1)
  check2('selftest: the board records the created task id', analysis.boardTaskIds === 1)
  check2(
    'selftest: a board task completed with a collected delivery is consistent',
    analysis.boardDeliveryConsistent === true,
    JSON.stringify(analysis.boardDeliveryConsistent),
  )
  check2(
    'selftest: creating a standby member alone is not a dispatch',
    analysis.dispatches.filter((call) => call.name === 'create_agent').length === 0,
  )
  check2(
    'selftest: task-bearing subagents and messages are dispatches',
    analysis.dispatches.length === 6,
    JSON.stringify(analysis.dispatches.map((call) => call.name)),
  )
  check2(
    'selftest: a status ping is not a dispatch',
    analysis.messagePings === 1,
    String(analysis.messagePings),
  )
  check2(
    'selftest: a pre-turn dispatch is excluded',
    !analysis.dispatches.some((call) => call.step === 12),
  )
  check2(
    'selftest: the first dispatch records turn, step and elapsed time',
    analysis.firstDispatch?.step === 4 && analysis.firstDispatch?.msFromTurnStart === 700,
    JSON.stringify(analysis.firstDispatch),
  )
  check2(
    'selftest: a repeated dispatch is reported',
    analysis.duplicateDispatches === 4,
    String(analysis.duplicateDispatches),
  )
  check2(
    'selftest: a completed child delivery is counted once',
    analysis.collected.filter((entry) => entry === 'child-4').length === 1,
    JSON.stringify(analysis.collected),
  )
  check2(
    'selftest: a repeated delivery is not counted twice',
    analysis.duplicateDeliveries === 2 &&
      analysis.collected.filter((entry) => entry === 'message:reviewer').length === 1,
    JSON.stringify({ duplicates: analysis.duplicateDeliveries, collected: analysis.collected }),
  )
  check2(
    'selftest: an uncollected dispatch stays uncollected',
    analysis.uncollected.length === 2 &&
      analysis.uncollected.includes('child-5') &&
      analysis.uncollected.includes('child-8'),
    JSON.stringify(analysis.uncollected),
  )
  check2(
    'selftest: the final answer is the last assistant message, not every message',
    analysis.answer === 'final answer',
    analysis.answer,
  )
  check2(
    'selftest: failed calls are reported by name and step',
    analysis.failedCalls.includes('team_task_create@2'),
  )

  const stale = [
    ev('system/message', 1, 100, {
      turn: 1,
      step: 1,
      message: {
        role: 'system',
        content: [{ type: 'text', text: `${GUIDANCE_MARKER} old snapshot` }],
      },
    }),
    ev('system/message', 2, 200, {
      turn: 1,
      step: 1,
      message: { role: 'system', content: [{ type: 'text', text: 'plain new snapshot' }] },
    }),
    ev('turn/start', 3, 300, { turn: 1 }),
    ev('assistant/message', 4, 400, {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    }),
  ]
  const staleAnalysis = analyzeRun({ events: stale, measuredTurns: [1], since: 300 })
  check2(
    'selftest: a newer snapshot without the marker wins over an older one',
    staleAnalysis.guidanceSource === 'none' && !staleAnalysis.guidancePresent,
    staleAnalysis.guidanceSource,
  )

  const acknowledgement = [
    ev('turn/start', 1, 1_000, { turn: 1 }),
    ev('tool/call', 2, 1_100, {
      turn: 1,
      step: 1,
      callId: 'a1',
      name: 'send_message',
      arguments: '{"agent":"reviewer","message":"请审查 src/fmt.js 并回报缺陷"}',
    }),
    ev('tool/result', 3, 1_150, {
      turn: 1,
      step: 1,
      message: { toolCallId: 'a1', content: [{ type: 'text', text: 'delivered' }] },
    }),
    ev('user/message', 4, 1_200, {
      content: [{ type: 'text', text: 'Agent reviewer sent a message: 收到，刚开始，稍后回复。' }],
    }),
    ev('assistant/message', 5, 1_300, {
      turn: 1,
      step: 2,
      message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] },
    }),
  ]
  const ackAnalysis = analyzeRun({ events: acknowledgement, measuredTurns: [1], since: 0 })
  check2(
    'selftest: an acknowledgement-only relay is not collected',
    ackAnalysis.collected.length === 0 && ackAnalysis.uncollected.includes('message:reviewer'),
    JSON.stringify({ collected: ackAnalysis.collected, uncollected: ackAnalysis.uncollected }),
  )

  const aborted = [
    ev('turn/start', 1, 1_000, { turn: 1 }),
    ev('tool/call', 2, 1_100, {
      turn: 1,
      step: 1,
      callId: 'b1',
      name: 'subagent',
      arguments: '{"route":"worker","description":"audit","prompt":"audit fmt"}',
    }),
    ev('tool/result', 3, 1_150, {
      turn: 1,
      step: 1,
      message: {
        toolCallId: 'b1',
        content: [{ type: 'text', text: 'started subagent child-b on route "worker"' }],
      },
    }),
    ev('assistant/message', 4, 1_300, {
      turn: 1,
      step: 2,
      message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] },
    }),
  ]
  const abortedAnalysis = analyzeRun({
    events: aborted,
    measuredTurns: [1],
    since: 0,
    childSessions: [
      {
        id: 'child-b',
        events: [
          ev('assistant/message', 1, 1_250, {
            turn: 1,
            step: 1,
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'src/fmt.js:3 建议补零并加 1，但任务被中断。' }],
            },
          }),
          ev('turn/end', 2, 1_260, { turn: 1, reason: { kind: 'aborted' } }),
        ],
      },
    ],
  })
  check2(
    'selftest: an aborted child run is not collected',
    abortedAnalysis.collected.length === 0 && abortedAnalysis.uncollected.includes('child-b'),
    JSON.stringify(abortedAnalysis.uncollectedReasons),
  )

  const conditional = [
    ev('turn/start', 1, 1_000, { turn: 1 }),
    ev('tool/call', 2, 1_100, {
      turn: 1,
      step: 1,
      callId: 'd1',
      name: 'send_message',
      arguments:
        '{"agent":"agent-1","message":"你负责共享任务 task-1：只读审查 src/fmt.js；先不要处理其他任务，等 task-1 完成后再复核。"}',
    }),
    ev('tool/result', 3, 1_150, {
      turn: 1,
      step: 1,
      message: { toolCallId: 'd1', content: [{ type: 'text', text: 'delivered' }] },
    }),
    ev('tool/call', 4, 1_200, {
      turn: 1,
      step: 2,
      callId: 'd2',
      name: 'send_message',
      arguments: '{"agent":"agent-1","message":"现在进度如何？不用开始新工作。"}',
    }),
    ev('tool/result', 5, 1_250, {
      turn: 1,
      step: 2,
      message: { toolCallId: 'd2', content: [{ type: 'text', text: 'delivered' }] },
    }),
    ev('assistant/message', 6, 1_300, {
      turn: 1,
      step: 3,
      message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] },
    }),
  ]
  const conditionalAnalysis = analyzeRun({ events: conditional, measuredTurns: [1], since: 0 })
  check2(
    'selftest: a conditional assignment is a dispatch, not a status ping',
    conditionalAnalysis.dispatches.length === 1 && conditionalAnalysis.messagePings === 1,
    JSON.stringify({
      dispatches: conditionalAnalysis.dispatches.length,
      pings: conditionalAnalysis.messagePings,
    }),
  )

  const settled = [
    ev('turn/start', 1, 1_000, { turn: 1 }),
    ev('tool/call', 2, 1_100, {
      turn: 1,
      step: 1,
      callId: 's1',
      name: 'send_message',
      arguments: '{"agent":"agent-1","message":"请审查 src/fmt.js 并回报缺陷"}',
    }),
    ev('tool/result', 3, 1_150, {
      turn: 1,
      step: 1,
      message: {
        toolCallId: 's1',
        content: [{ type: 'text', text: 'message delivered to agent agent-1' }],
      },
    }),
    ev('user/message', 4, 1_200, {
      content: [
        {
          type: 'text',
          text: 'Background subagent agent-1 finished and will do no further work unless you send it more. Its closing message: 只读审查完成，src/fmt.js:3 需补零并加 1。',
        },
      ],
    }),
    ev('assistant/message', 5, 1_300, {
      turn: 1,
      step: 2,
      message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] },
    }),
  ]
  const settledAnalysis = analyzeRun({ events: settled, measuredTurns: [1], since: 0 })
  check2(
    'selftest: a settled member closing message counts as collected',
    settledAnalysis.collected.includes('message:agent-1'),
    JSON.stringify(settledAnalysis.collected),
  )

  const readiness = [
    ev('turn/start', 1, 1_000, { turn: 1 }),
    ev('tool/call', 2, 1_100, {
      turn: 1,
      step: 1,
      callId: 'r1',
      name: 'send_message',
      arguments:
        '{"agent":"agent-2","message":"请负责 task-2：审查 services/billing 与 worker 的上线风险"}',
    }),
    ev('tool/result', 3, 1_150, {
      turn: 1,
      step: 1,
      message: { toolCallId: 'r1', content: [{ type: 'text', text: 'message delivered' }] },
    }),
    ev('user/message', 4, 1_200, {
      content: [
        {
          type: 'text',
          text: 'Agent agent-2 sent a message: agent-2 已就绪：负责 services/billing 与 services/worker 上线前风险审查，将逐行读码、用 node 只读复现、完成后发摘要。',
        },
      ],
    }),
    ev('assistant/message', 5, 1_300, {
      turn: 1,
      step: 2,
      message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] },
    }),
  ]
  const readinessAnalysis = analyzeRun({ events: readiness, measuredTurns: [1], since: 0 })
  check2(
    'selftest: a readiness notice is not a collected delivery',
    readinessAnalysis.collected.length === 0 &&
      readinessAnalysis.uncollected.includes('message:agent-2'),
    JSON.stringify({
      collected: readinessAnalysis.collected,
      uncollected: readinessAnalysis.uncollected,
    }),
  )

  const ackRelay = [
    ev('turn/start', 1, 1_000, { turn: 1 }),
    ev('tool/call', 2, 1_100, {
      turn: 1,
      step: 1,
      callId: 'k1',
      name: 'send_message',
      arguments: '{"agent":"agent-1","message":"请审查 src/fmt.js 并回报缺陷"}',
    }),
    ev('tool/result', 3, 1_150, {
      turn: 1,
      step: 1,
      message: { toolCallId: 'k1', content: [{ type: 'text', text: 'message delivered' }] },
    }),
    ev('user/message', 4, 1_200, {
      content: [
        {
          type: 'text',
          text: 'Agent agent-1 sent a message:  agent-1 ready：已接 task-1，开始逐行审查，随后回报。',
        },
      ],
    }),
    ev('assistant/message', 5, 1_300, {
      turn: 1,
      step: 2,
      message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] },
    }),
  ]
  const ackRelayAnalysis = analyzeRun({ events: ackRelay, measuredTurns: [1], since: 0 })
  check2(
    'selftest: a ready acknowledgement is not a collected delivery',
    ackRelayAnalysis.collected.length === 0 &&
      ackRelayAnalysis.uncollected.includes('message:agent-1'),
    JSON.stringify({
      collected: ackRelayAnalysis.collected,
      uncollected: ackRelayAnalysis.uncollected,
    }),
  )

  const childBoard = [
    ev('turn/start', 1, 1_000, { turn: 1 }),
    ev('tool/call', 2, 1_100, {
      turn: 1,
      step: 1,
      callId: 't1',
      name: 'team_task_create',
      arguments: '{"subject":"audit"}',
    }),
    ev('tool/result', 3, 1_150, {
      turn: 1,
      step: 1,
      message: { toolCallId: 't1', content: [{ type: 'text', text: '{"id":"task-1"}' }] },
    }),
    ev('tool/call', 4, 1_200, {
      turn: 1,
      step: 2,
      callId: 't2',
      name: 'subagent',
      arguments: '{"route":"worker","description":"audit","prompt":"audit"}',
    }),
    ev('tool/result', 5, 1_250, {
      turn: 1,
      step: 2,
      message: {
        toolCallId: 't2',
        content: [{ type: 'text', text: 'started subagent child-t on route "worker"' }],
      },
    }),
    ev('assistant/message', 6, 1_400, {
      turn: 1,
      step: 3,
      message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] },
    }),
  ]
  const childBoardAnalysis = analyzeRun({
    events: childBoard,
    measuredTurns: [1],
    since: 0,
    childSessions: [
      {
        id: 'child-t',
        events: [
          ev('tool/call', 1, 1_300, {
            callId: 'c1',
            name: 'team_task_update',
            arguments: '{"task_id":"task-1","action":"complete","expected_revision":1}',
          }),
          ev('tool/result', 2, 1_320, {
            message: {
              toolCallId: 'c1',
              content: [{ type: 'text', text: '{"id":"task-1","status":"completed"}' }],
            },
          }),
          ev('assistant/message', 3, 1_350, {
            turn: 1,
            step: 1,
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'src/fmt.js:3 需补零并加 1，已完成。' }],
            },
          }),
          ev('turn/end', 4, 1_380, { turn: 1, reason: { kind: 'completed' } }),
        ],
      },
    ],
  })
  check2(
    'selftest: a member-completed board task counts as board completion',
    childBoardAnalysis.boardCompleted === 1 && childBoardAnalysis.boardDeliveryConsistent === true,
    JSON.stringify({
      completed: childBoardAnalysis.boardCompleted,
      consistent: childBoardAnalysis.boardDeliveryConsistent,
    }),
  )

  const p1Good =
    '### fmt\n位置：src/fmt.js:3 的 getMonth()。修复：月份加 1 并补零。\n\n### parse\n位置：src/parse.js:2 parseInt 缺少十进制。修复：改为 parseInt(text, 10) 并校验 NaN。\n\n### cache\n位置：src/cache.js:12 TTL 比较反了。修复：改为 <。\n\n### queue\n位置：src/queue.js:2 返回了全部元素。修复：改为 slice(0, -1)。'
  const p1Bad = 'fmt parse cache queue 都没检查，不提供位置或修复方式，也不提供位置。'
  check2(
    'selftest: the p1 checker accepts per-module location and fix evidence',
    p1Acceptance(p1Good).pass,
  )
  check2(
    'selftest: the p1 checker rejects a bare module-name list',
    !p1Acceptance(p1Bad).pass,
    p1Acceptance(p1Bad).detail,
  )
  const p3Good =
    '### auth\n明文密码比较，存在爆破风险，建议哈希。\n\n### billing\n金额用浮点累加导致精度问题，建议用整数分。\n\n### worker\n队列无上限且无限重试，会阻塞。\n\n### config\nCORS 通配 origin，风险高。\n\n### deploy\n以 root 运行且 latest 标签，建议最小化权限。'
  const p3Bad = '这个仓库看起来没有发现任何问题，auth billing worker config deploy 都检查过了。'
  check2('selftest: the p3 checker accepts per-component risk evidence', p3Acceptance(p3Good).pass)
  check2(
    'selftest: the p3 checker rejects a no-findings answer',
    !p3Acceptance(p3Bad).pass,
    p3Acceptance(p3Bad).detail,
  )
  const mixedP1 = 'src/fmt.js:3 建议补零。parse cache queue 未审查。'
  check2(
    'selftest: the p1 checker rejects evidence borrowed from one module entry',
    !p1Acceptance(mixedP1).pass,
    p1Acceptance(mixedP1).detail,
  )
  const mixedP3 = 'auth 密码、billing 金额、worker 队列、config CORS、deploy 镜像未发现任何问题。'
  check2(
    'selftest: the p3 checker rejects a global no-findings sentence',
    !p3Acceptance(mixedP3).pass,
    p3Acceptance(mixedP3).detail,
  )
  const snapshotInWindow = [
    ev('turn/start', 1, 1_000, { turn: 1 }),
    ev('system/message', 2, 1_100, {
      turn: 1,
      step: 1,
      message: { role: 'system', content: [{ type: 'text', text: `${GUIDANCE_MARKER} first` }] },
    }),
    ev('system/message', 3, 1_200, {
      turn: 1,
      step: 1,
      message: { role: 'system', content: [{ type: 'text', text: 'replaced snapshot' }] },
    }),
    ev('assistant/message', 4, 1_300, {
      turn: 1,
      step: 2,
      message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] },
    }),
  ]
  const snapshotInWindowAnalysis = analyzeRun({
    events: snapshotInWindow,
    measuredTurns: [1],
    since: 0,
  })
  check2(
    'selftest: the latest measured snapshot decides the guidance marker',
    snapshotInWindowAnalysis.guidanceSource === 'none',
    snapshotInWindowAnalysis.guidanceSource,
  )

  const s1Directory = await mkdtemp(join(tmpdir(), 'team-experiment-selftest-'))
  await writeFile(join(s1Directory, 'config.json'), '{"retries":5}\n')
  const s1Good = await TASKS.s1.check({ workspace: s1Directory, answer: 'retries 从 3 改为 5' })
  await writeFile(join(s1Directory, 'config.json'), '{"retries":3}\n')
  const s1Bad = await TASKS.s1.check({ workspace: s1Directory, answer: 'retries 从 3 改为 5' })
  await rm(s1Directory, { recursive: true, force: true })
  check2('selftest: the s1 checker accepts a changed field with an explanation', s1Good.pass)
  check2('selftest: the s1 checker rejects an unchanged field', !s1Bad.pass, s1Bad.detail)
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
  const integrity = await verifyTestsUnchanged(workspace, task)
  result.acceptance = integrity.pass
    ? await task.check({ workspace, answer: analysis.answer })
    : integrity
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
  const boards = subset.filter((run) => run.analysis.boardDeliveryConsistent !== null)
  const consistent = boards.filter((run) => run.analysis.boardDeliveryConsistent === true).length
  return {
    label,
    samples: subset.length,
    board: rate(withBoard, subset.length),
    dispatched: rate(withDispatch, subset.length),
    completed: rate(completed, subset.length),
    collected: rate(collected, known),
    pings: subset.reduce((sum, run) => sum + run.analysis.messagePings, 0),
    boardConsistent: rate(consistent, boards.length),
    overDelegated: rate(overDelegated, subset.length),
  }
}

function summarize(runs, group) {
  const finished = runs.filter((run) => run.analysis !== undefined)
  const failed = runs.filter((run) => run.failure !== undefined || run.timedOut === true).length
  const parallel = finished.filter(
    (run) => run.scenario !== 'ctrl' && ['p1', 'p2', 'p3'].includes(run.task.slice(0, 2)),
  )
  const trivial = finished.filter((run) => ['s1', 'r1'].includes(run.task))
  return {
    group,
    finished: finished.length,
    failed,
    rows: [rateRow('parallel', parallel), rateRow('simple/serial', trivial)],
  }
}

function runRow(run) {
  const analysis = run.analysis
  const first = analysis?.firstDispatch
  const collected =
    analysis === undefined
      ? '?'
      : `${String(analysis.collected.length)}/${String(analysis.collected.length + analysis.uncollected.length)}`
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
    analysis === undefined ? '?' : String(analysis.messagePings),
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
    '| task | sample | team on | guidance | board creates | dispatches | pings | first dispatch (turn/step/ms) | collected | acceptance | failure |',
    '| --- | ---: | --- | --- | ---: | ---: | ---: | --- | --- | --- | --- |',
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
      recheck: { type: 'boolean', default: false },
      reanalyze: { type: 'boolean', default: false },
      append: { type: 'boolean', default: false },
      selftest: { type: 'boolean', default: false },
    },
  })
  if (values.selftest) {
    process.exitCode = (await selftest()) === 0 ? 0 : 1
    return
  }
  const out = values.out === undefined ? undefined : resolve(values.out)
  if (out === undefined) throw new TypeError(USAGE)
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
  if (values.reanalyze || values.recheck) {
    const home = join(out, 'home')
    const stored = await readFile(join(out, 'results.json'), 'utf8').then(
      (text) => JSON.parse(text),
      () => undefined,
    )
    if (stored === undefined) throw new TypeError(`no results.json under ${out}`)
    const allSessions = await listSessions(home)
    for (const run of stored.runs) {
      if (values.reanalyze) {
        if (run.sessionId === undefined) continue
        const file = await findSessionFile(home, run.sessionId)
        if (file === undefined) continue
        const { events } = await readEvents(file)
        const childSessions = []
        for (const entry of allSessions) {
          if (entry.id === run.sessionId) continue
          childSessions.push({ id: entry.id, events: (await readEvents(entry.file)).events })
        }
        const measured = events.filter((event) => (event.time ?? 0) >= run.measuredStart)
        const measuredTurns = [
          ...new Set(
            measured.map((event) => event.data?.turn).filter((turn) => typeof turn === 'number'),
          ),
        ]
        run.analysis = analyzeRun({
          events,
          measuredTurns,
          since: run.measuredStart,
          guidanceMarker: options.guidanceMarker,
          childSessions,
        })
        run.analysis.answer = redact(run.analysis.answer)
      }
      if (run.failure !== undefined) {
        console.log(
          `${run.task}#${String(run.repeat)} analysis refreshed; failure preserved (${run.failure})`,
        )
        continue
      }
      const task = TASKS[expandTask(run.task).task]
      const integrity = await verifyTestsUnchanged(run.workspace, task)
      run.acceptance = integrity.pass
        ? await task.check({ workspace: run.workspace, answer: run.analysis.answer })
        : integrity
      console.log(
        `${run.task}#${String(run.repeat)} board=${String(run.analysis.boardCreates)} dispatch=${String(run.analysis.dispatches.length)} pings=${String(run.analysis.messagePings)} collected=${String(run.analysis.collected.length)}/${String(run.analysis.collected.length + run.analysis.uncollected.length)} consistent=${String(run.analysis.boardDeliveryConsistent)} acceptance=${run.acceptance.pass ? 'pass' : 'fail'}`,
      )
    }
    const summary = summarize(stored.runs, options.label)
    await writeFile(
      join(out, 'results.json'),
      `${JSON.stringify({ meta: stored.meta, summary, runs: stored.runs }, undefined, 2)}\n`,
    )
    await writeReport(out, stored.meta, stored.runs)
    console.log('')
    for (const row of summary.rows) {
      console.log(
        `${row.label}: samples ${String(row.samples)} | board ${row.board} | dispatch ${row.dispatched} | ping-only ${row.pings} | accepted ${row.completed} | collected ${row.collected} | board-consistent ${row.boardConsistent} | over-delegated ${row.overDelegated}`,
      )
    }
    return
  }

  const crewLib = values['crew-lib'] === undefined ? undefined : resolve(values['crew-lib'])
  if (crewLib === undefined) throw new TypeError(USAGE)
  if (!(await fileExists(crewLib))) throw new TypeError(`crew lib not found: ${crewLib}`)
  if (!(await fileExists(MORE_PROVIDERS_LIB))) throw new TypeError('build more-providers first')
  await mkdir(out, { recursive: true })
  const environment = await composeEnvironment(out, crewLib)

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
  const previous = values.append
    ? await readFile(join(out, 'results.json'), 'utf8').then(
        (text) => JSON.parse(text),
        () => ({ runs: [] }),
      )
    : { runs: [] }
  const runs = []
  const persist = async () => {
    const all = [...previous.runs, ...runs]
    await writeFile(
      join(out, 'results.json'),
      `${JSON.stringify({ meta, summary: summarize(all, options.label), runs: all }, undefined, 2)}\n`,
    )
  }
  for (const sample of samples) {
    const run = await runSample({ out, environment, options }, sample)
    runs.push(run)
    await persist()
    const analysis = run.analysis
    console.log(
      `${sample.id}#${String(sample.index)} guidance=${String(analysis?.guidanceSource)} board=${String(analysis?.boardCreates)} dispatch=${String(analysis?.dispatches.length)} pings=${String(analysis?.messagePings)} accept=${String(run.acceptance?.pass)} ${run.failure ?? ''}`,
    )
  }
  const allRuns = [...previous.runs, ...runs]
  const summary = summarize(allRuns, options.label)
  await writeReport(out, meta, allRuns)
  console.log('')
  console.log(`## ${options.label}`)
  for (const row of summary.rows) {
    console.log(
      `${row.label}: samples ${String(row.samples)} | board ${row.board} | dispatch ${row.dispatched} | ping-only ${row.pings} | accepted ${row.completed} | collected ${row.collected} | board-consistent ${row.boardConsistent} | over-delegated ${row.overDelegated}`,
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
