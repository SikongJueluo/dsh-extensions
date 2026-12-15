#!/usr/bin/env node
/**
 * Real headless acceptance for Crew's proactive Team guidance: the first model
 * request carries the prompt section once with Agent Team on and omits it with
 * Agent Team off.
 *
 * @module crew/scripts/smoke-team-prompt-e2e
 */

import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import {
  FAKE_B_TEXT,
  FAKE_ROOT_FALLBACK_TEXT,
} from '../../auto-continue/test/fixtures/fake-providers.mjs'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const BOOT_TIMEOUT_MS = 60_000
const DUMP_TIMEOUT_MS = 20_000
const VERSION_TIMEOUT_MS = 15_000
const OUTPUT_LIMIT = 64_000
const TASK = 'delegate the fake end-to-end task'
const GUIDANCE = 'Proactive delegation'
const TEAM_TOOLS = ['team_task_create', 'subagent', 'create_agent']
const CREW_LIB = join(ROOT, 'packages/crew/lib/index.js')
const FIXTURE = join(ROOT, 'packages/auto-continue/test/fixtures/fake-providers.mjs')
const SCENARIOS = [
  { name: 'team-on', teamOn: true },
  { name: 'team-off', teamOn: false },
]

let failures = 0

/** Append one output chunk while keeping only the trailing window. */
function appendTail(current, chunk) {
  return `${current}${chunk}`.slice(-OUTPUT_LIMIT)
}

/** Print one assertion result and count failures. */
function check(label, condition, detail) {
  if (condition) {
    console.log(`ok - ${label}`)
    return true
  }
  failures += 1
  const suffix = detail === undefined || detail === '' ? '' : `\n  ${detail}`
  console.error(`FAIL - ${label}${suffix}`)
  return false
}

/** Spawn one dsh child, capture bounded output, and kill it on timeout. */
function runProcess(args, options) {
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn('dsh', args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    child.stdout.on('data', (chunk) => {
      stdout = appendTail(stdout, chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr = appendTail(stderr, chunk)
    })
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, options.timeoutMs)
    const finish = (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      killTree(child)
      resolve({ code, signal, stdout, stderr, timedOut, durationMs: Date.now() - started })
    }
    child.on('close', (code, signal) => finish(code, signal))
    child.on('error', (error) => {
      stderr = appendTail(stderr, error)
      finish(1, null)
    })
  })
}

/** Boot the real headless host in an isolated home and workspace. */
function bootHeadless({ home, workspace, patch }) {
  return runProcess(['headless', '--patch', patch, TASK], {
    cwd: workspace,
    env: { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' },
    timeoutMs: BOOT_TIMEOUT_MS,
  })
}

/** Dump the composed overlay config so the guard sees the rows the boot loads. */
function dumpConfig({ home, cwd, patch }) {
  return runProcess(['--profile', 'headless', '--patch', patch, '--dump-config'], {
    cwd,
    env: { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' },
    timeoutMs: DUMP_TIMEOUT_MS,
  })
}

/** Kill the detached process group; false when the child already exited. */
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

/** Collect files under a directory by suffix, tolerating a missing root. */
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

/** Parse one persisted JSONL session log into its header and ordered rows. */
async function readSession(path) {
  const text = await readFile(path, 'utf8')
  const rows = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      rows.push(JSON.parse(line))
    } catch (error) {
      throw new Error(`session log ${path} is not valid JSONL: ${error.message}`, {
        cause: error,
      })
    }
  }
  const header = rows.find((row) => row.type === 'session')
  return { path, header, rows }
}

/** Join the text blocks of a session message. */
function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

/** Return the request header logged for the first step. */
function firstStepHeader(rows) {
  const start = rows.findIndex((row) => row.type === 'step/start' && row.data?.step === 1)
  if (start === -1) return undefined
  return rows.slice(start + 1).find((row) => row.type === 'request/header')?.data?.header
}

/** List the model-visible tool names from a request header. */
function toolNames(header) {
  const tools = header?.tools
  if (!Array.isArray(tools)) return []
  return tools.map((tool) => tool?.name).filter((name) => typeof name === 'string')
}

/** Keep the last lines of text for failure evidence. */
function tail(text, lines = 12) {
  return text.trimEnd().split('\n').slice(-lines).join('\n')
}

/** Compact boot and session-log facts used as failure evidence. */
function runEvidence({ boot, logs, rootCount, systemText, tools, header }) {
  const config = header?.config
  const model =
    config === undefined ? 'missing' : `${String(config.provider)}/${String(config.model)}`
  const guidanceCount =
    systemText === undefined ? 'missing' : String(systemText.split(GUIDANCE).length - 1)
  const promptLength = systemText === undefined ? 'missing' : String(systemText.length)
  const parts = [
    `exit code: ${String(boot.code)} (signal ${String(boot.signal)}, timed out: ${String(boot.timedOut)}, ${String(boot.durationMs)} ms)`,
    `stdout: ${JSON.stringify(tail(boot.stdout, 4))}`,
    `stderr: ${tail(boot.stderr)}`,
    `root sessions (delegationDepth 0): ${String(rootCount)}`,
    `first system prompt: length ${promptLength}, Proactive delegation occurrences: ${guidanceCount}`,
    `first-step request header: model ${model}, tools ${tools === undefined ? 'missing' : tools.join(', ')}`,
  ]
  for (const log of logs) {
    parts.push(
      `session ${log.path} delegationDepth=${String(log.header?.delegationDepth)}`,
      `  event types: ${log.rows.map((row) => row.type).join(', ')}`,
    )
  }
  if (logs.length === 0) parts.push('session logs: none')
  return parts.join('\n  ')
}

/** Create the disposable root under the session scratch directory when available. */
async function makeTempRoot() {
  const errors = []
  for (const parent of [process.env.DSH_SCRATCH, tmpdir()]) {
    if (parent === undefined || parent === '') continue
    try {
      await mkdir(parent, { recursive: true })
      return await mkdtemp(join(parent, 'dsh-team-prompt-e2e-'))
    } catch (error) {
      errors.push(`${parent}: ${error.message}`)
    }
  }
  throw new Error(`a disposable temp directory can be created\n  ${errors.join('\n  ')}`)
}

/** Check the CLI and the built plugin inputs the overlay loads. */
async function preflight() {
  const version = await runProcess(['--version'], {
    cwd: ROOT,
    env: { ...process.env, DSH_TELEMETRY_DISABLED: '1' },
    timeoutMs: VERSION_TIMEOUT_MS,
  })
  check(
    'dsh CLI is on PATH',
    version.code === 0 && !version.timedOut,
    `dsh --version failed: ${tail(version.stderr || version.stdout, 4)}`,
  )
  for (const lib of [CREW_LIB, FIXTURE]) {
    let present = false
    try {
      present = (await stat(lib)).isFile()
    } catch {
      present = false
    }
    check(`input file exists: ${relative(ROOT, lib)}`, present, 'run `pnpm build` first')
  }
}

/** Write a valid single-route crew policy for the fake provider. */
async function writeCrewPolicy(home) {
  const policy = [
    'routes:',
    '  execute:',
    '    desc: Run the fake end-to-end delegation task.',
    '    candidates:',
    '      - provider: fake-b',
    '        model: fake-b',
    '',
  ].join('\n')
  await writeFile(join(home, 'crew.yaml'), policy)
}

/** Compose the Team on/off overlay for one isolated home. */
async function writePatch(directory, home, teamOn) {
  const lines = [
    '- insert:',
    '    - id: fake-providers',
    `      name: '${FIXTURE}'`,
    '    - id: crew',
    `      name: '${CREW_LIB}'`,
    '',
    '- id: agent-default-model',
    '  config:',
    '    provider: fake-root',
    '    model: fake-root',
    '',
    '- id: agent-team',
    '  config:',
    '    maxTasks: 256',
    `    defaultEnabled: ${teamOn ? 'true' : 'false'}`,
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
    '- id: session-title-llm',
    '  disabled: true',
    '',
  ].join('\n')
  const patch = join(directory, `overlay-team-${teamOn ? 'on' : 'off'}.patch.yml`)
  await writeFile(patch, lines)
  return patch
}

/** Guard that the overlay composed the expected plugin rows. */
function checkOverlay(name, teamOn, config) {
  const dump = config.stdout
  const mounted =
    config.code === 0 &&
    !config.timedOut &&
    dump.includes('- id: crew') &&
    dump.includes('- id: fake-providers') &&
    dump.includes('- id: agent-team') &&
    dump.includes(CREW_LIB) &&
    dump.includes(FIXTURE)
  const detail = `config exit code: ${String(config.code)} (timed out: ${String(config.timedOut)})\n${tail(dump, 20)}\n${tail(config.stderr, 20)}`
  const mountedOk = check(
    `${name}: overlay mounts crew, fake provider and agent-team`,
    mounted,
    detail,
  )
  const flagOk = check(
    `${name}: agent-team defaultEnabled is ${String(teamOn)}`,
    dump.includes(`defaultEnabled: ${teamOn ? 'true' : 'false'}`),
    detail,
  )
  return mountedOk && flagOk
}

/** Boot one Team scenario and assert its first request and session. */
async function checkScenario(base, scenario) {
  const { name, teamOn } = scenario
  const directory = join(base, name)
  const home = join(directory, 'home')
  const workspace = join(directory, 'workspace')
  await mkdir(home, { recursive: true })
  await mkdir(workspace, { recursive: true })
  await writeCrewPolicy(home)
  const patch = await writePatch(directory, home, teamOn)
  const config = await dumpConfig({ home, cwd: directory, patch })
  if (!checkOverlay(name, teamOn, config)) return undefined

  const boot = await bootHeadless({ home, workspace, patch })
  const logs = []
  for (const path of await walkFiles(join(home, 'sessions'), '.jsonl')) {
    logs.push(await readSession(path))
  }
  const rootLogs = logs.filter(
    (log) => log.header?.type === 'session' && log.header.delegationDepth === 0,
  )
  const rootLog = rootLogs.length === 1 ? rootLogs[0] : undefined
  const rows = rootLog?.rows ?? []
  const firstSystem = rows.find((row) => row.type === 'system/message')
  const systemText = firstSystem === undefined ? undefined : messageText(firstSystem.data?.message)
  const firstHeader = firstStepHeader(rows)
  const tools = firstHeader === undefined ? undefined : toolNames(firstHeader)
  const evidence = runEvidence({
    boot,
    logs,
    rootCount: rootLogs.length,
    systemText,
    tools,
    header: firstHeader,
  })

  check(`${name}: dsh headless exits before ${BOOT_TIMEOUT_MS} ms`, !boot.timedOut, evidence)
  check(`${name}: dsh headless exits with code 0`, boot.code === 0, evidence)
  const fallbackHint =
    boot.stdout.trim() === FAKE_ROOT_FALLBACK_TEXT
      ? ' (the delegation returned no usable result)'
      : ''
  check(
    `${name}: stdout is the fake delegation result ${FAKE_B_TEXT}`,
    boot.stdout.trim() === FAKE_B_TEXT,
    `got ${JSON.stringify(boot.stdout.trim())}${fallbackHint}\n  ${evidence}`,
  )
  const rootOk = check(
    `${name}: exactly one root session (delegationDepth 0) is persisted`,
    rootLogs.length === 1,
    evidence,
  )
  if (!rootOk) return boot.durationMs

  const systemOk = check(
    `${name}: first system message is recorded`,
    firstSystem !== undefined,
    evidence,
  )
  const headerOk = check(
    `${name}: first-step request header is recorded`,
    firstHeader !== undefined,
    evidence,
  )

  if (systemOk && systemText !== undefined) {
    if (teamOn) {
      check(
        `${name}: first system prompt contains Proactive delegation exactly once`,
        systemText.split(GUIDANCE).length === 2,
        evidence,
      )
    } else {
      check(
        `${name}: first system prompt omits Proactive delegation`,
        !systemText.includes(GUIDANCE),
        evidence,
      )
    }
  }
  if (headerOk && tools !== undefined) {
    if (teamOn) {
      const missing = TEAM_TOOLS.filter((tool) => !tools.includes(tool))
      check(
        `${name}: first request tool names include team_task_create, subagent and create_agent`,
        missing.length === 0,
        `missing tools: ${missing.join(', ') || 'none'}\n  ${evidence}`,
      )
    } else {
      check(
        `${name}: first request tool names omit team_task_create`,
        !tools.includes('team_task_create'),
        evidence,
      )
      const missing = ['subagent', 'create_agent'].filter((tool) => !tools.includes(tool))
      check(
        `${name}: first request tool names still include subagent and create_agent`,
        missing.length === 0,
        `missing tools: ${missing.join(', ') || 'none'}\n  ${evidence}`,
      )
    }
  }
  return boot.durationMs
}

/** Run preflight, both boots, and report the summary. */
async function main() {
  const started = Date.now()
  await preflight()
  const bootDurations = []
  if (failures === 0) {
    const base = await makeTempRoot()
    try {
      for (const scenario of SCENARIOS) {
        const duration = await checkScenario(base, scenario)
        if (duration !== undefined) bootDurations.push(`${scenario.name}=${String(duration)} ms`)
      }
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  }
  if (failures > 0) {
    console.error(`smoke-team-prompt-e2e: ${String(failures)} assertion(s) failed`)
    process.exitCode = 1
    return
  }
  const boots = bootDurations.length === 0 ? 'no boots' : bootDurations.join(', ')
  console.log(
    `ok - smoke-team-prompt-e2e: team-on and team-off passed in ${String(Date.now() - started)} ms (boots: ${boots})`,
  )
}

try {
  await main()
} catch (error) {
  console.error(
    `FAIL - smoke-team-prompt-e2e: ${error instanceof Error ? error.message : String(error)}`,
  )
  process.exitCode = 1
}
