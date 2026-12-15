#!/usr/bin/env node
/** @module scripts/reme-trace-accept */

import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testHome, runHeadless } from './lib/reme-harness.mjs'

const ROOT = join(import.meta.dirname, '..')
const ENTRY = join(ROOT, 'packages/reme/lib/index.js')
const DIALOGUE_PATH = '/ingest_turn'
const TRACE_PATH = '/ingest_trace'
const PROMPT =
  '请用 bash 工具依次执行两条命令：先 `echo trace-probe-marker`，再 `echo sk-live-ABCDEF0123456789`；' +
  '两条命令的输出各贴一行，然后用一句话确认。'
const LLM_TIMEOUT_MS = 300_000

class AcceptanceError extends Error {}

let checks = 0

function check(condition, message) {
  if (!condition) throw new AcceptanceError(message)
  checks += 1
  console.log(`  ok  ${message}`)
}

function parseArgs(argv) {
  const options = { skipLlm: false }
  for (const arg of argv) {
    if (arg === '--skip-llm') options.skipLlm = true
    else throw new AcceptanceError(`unknown argument: ${arg}`)
  }
  return options
}

/** Stub ReMe endpoint: records every delivery and can fail one path on purpose. */
async function stub(options = {}) {
  const requests = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += String(chunk)
    })
    request.on('end', () => {
      requests.push({ url: request.url, body })
      const failTrace = options.failTrace === true && request.url === TRACE_PATH
      response.writeHead(failTrace ? 500 : 200, { 'content-type': 'application/json' })
      response.end(failTrace ? '{"success":false}' : '{"ok":true}')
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
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

async function writePatch(directory, endpoint, trace) {
  const patch = join(directory, `trace-${randomBytes(3).toString('hex')}.patch.yml`)
  const traceBlock =
    trace === undefined
      ? ''
      : `        trace:\n          enabled: ${String(trace.enabled)}\n          path: ${TRACE_PATH}\n          maxCalls: ${String(trace.maxCalls ?? 20)}\n`
  const body = `- insert:
    - id: reme
      name: ${ENTRY}
      config:
        endpoint: ${endpoint}
        ingest:
          enabled: true
          path: ${DIALOGUE_PATH}
${traceBlock}`
  await writeFile(patch, body)
  return patch
}

function deliveries(requests, path) {
  return requests
    .filter((request) => request.url === path)
    .map((request) => JSON.parse(request.body))
}

function traceCalls(payloads) {
  const calls = []
  for (const payload of payloads) {
    if (!Array.isArray(payload.calls)) continue
    for (const call of payload.calls) calls.push(call)
  }
  return calls
}

async function runTurn(home, patch, cwd) {
  const result = await runHeadless({ home, patch, prompt: PROMPT, cwd, timeoutMs: LLM_TIMEOUT_MS })
  check(result.timedOut === false, 'headless 会话在超时前结束')
  check(result.code === 0, `headless 退出码为 0（实际 ${String(result.code)}）`)
  return result
}

async function scenarioCapturesTrace(root) {
  const home = await testHome(root)
  const server = await stub()
  const patch = await writePatch(root, server.endpoint, { enabled: true })
  try {
    await runTurn(home, patch, root)
    const dialogues = deliveries(server.requests, DIALOGUE_PATH)
    const traces = deliveries(server.requests, TRACE_PATH)
    check(dialogues.length > 0, '对话投递照常（/ingest_turn 收到请求）')
    check(traces.length > 0, '轨迹投递发生（/ingest_trace 收到请求）')
    const calls = traceCalls(traces)
    check(calls.length > 0, `轨迹包含可观察调用（${String(calls.length)} 条）`)
    for (const payload of traces) {
      check(payload.v === 1, '轨迹协议版本为 1')
      check(typeof payload.session_id === 'string' && payload.session_id !== '', 'session_id 非空')
      check(
        Number.isInteger(payload.turn) && payload.turn >= 0,
        `turn 为非负整数（${String(payload.turn)}）`,
      )
      check(Array.isArray(payload.gaps), 'gaps 是列表')
      check(Array.isArray(payload.calls) && payload.calls.length > 0, 'calls 非空')
    }
    const named = calls.filter((call) => typeof call.name === 'string' && call.name !== '')
    check(named.length === calls.length, '每个调用都有工具名')
    const ordered = calls.every((call) => Number.isInteger(call.started_at))
    check(ordered, '调用带可排序的开始时间')
    const parallelOrSingle = calls.every(
      (call) => typeof call.call_id === 'string' && call.call_id !== '',
    )
    check(parallelOrSingle, '每个调用都有稳定 call_id')
    const serialized = JSON.stringify(traces)
    check(serialized.includes('trace-probe-marker'), '可观察结果进入了轨迹')
    check(serialized.includes('<redacted:key-prefix>'), '密钥形态被脱敏并留下规则标记')
    check(!serialized.includes('sk-live-ABCDEF0123456789'), '原始密钥没有离开 DSH')
    const prompt = JSON.stringify(dialogues)
    check(prompt.includes('trace-probe-marker'), '对话证据仍然保留原文（轨迹不替代对话）')
    return { traces: traces.length, calls: calls.length }
  } finally {
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
}

async function scenarioIndependentFailure(root) {
  const home = await testHome(root)
  const server = await stub({ failTrace: true })
  const patch = await writePatch(root, server.endpoint, { enabled: true })
  try {
    await runTurn(home, patch, root)
    check(deliveries(server.requests, DIALOGUE_PATH).length > 0, '轨迹投递失败时对话投递仍成功')
    check(deliveries(server.requests, TRACE_PATH).length > 0, '轨迹确实尝试投递并失败')
  } finally {
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
}

async function scenarioDefaultOff(root) {
  const home = await testHome(root)
  const server = await stub()
  const patch = await writePatch(root, server.endpoint, undefined)
  try {
    await runTurn(home, patch, root)
    check(deliveries(server.requests, DIALOGUE_PATH).length > 0, '未配置 trace 时对话投递照常')
    check(deliveries(server.requests, TRACE_PATH).length === 0, '未配置 trace 时没有轨迹流量')
  } finally {
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const root = await mkdtemp(join(tmpdir(), 'reme-trace-accept-'))
  const summary = { checks: 0, scenarios: {}, elapsed_s: 0 }
  const started = Date.now()
  try {
    console.log('场景 1：默认关闭')
    if (options.skipLlm) {
      console.log('  ok  --skip-llm：跳过真实会话')
    } else {
      await scenarioDefaultOff(root)
    }
    if (!options.skipLlm) {
      console.log('场景 2：采集、脱敏与对话并存')
      const captured = await scenarioCapturesTrace(root)
      console.log('场景 3：轨迹失败不影响对话')
      await scenarioIndependentFailure(root)
      summary.scenarios = captured
    }
    summary.checks = checks
    summary.elapsed_s = Math.round((Date.now() - started) / 100) / 10
    console.log(JSON.stringify(summary, null, 2))
  } catch (error) {
    console.error(`失败：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

await main()
