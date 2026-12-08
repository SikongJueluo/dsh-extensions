import assert from 'node:assert/strict'
import { afterEach, it } from 'vitest'
import { acpToolCallRecord } from '../src/client/record.ts'
import plugin from '../src/index.js'
import { makeHost } from './fixtures/host.mjs'

const RECORD_TYPE = 'plugin:acp-provider/tool-call'
const APPROVAL_TYPE = 'plugin:acp-provider/approval-decision'
const MAX_TEXT_BYTES = 16 * 1024
const BASE_TIME = 1_766_000_000_000

let host
async function open() {
  host = await makeHost(plugin)
  return host
}
afterEach(async () => {
  await host?.cleanup()
  host = undefined
})

function journaled(session) {
  return session.snapshotEvents().filter(({ type }) => type === RECORD_TYPE)
}

function approval(seq, data) {
  return { type: APPROVAL_TYPE, seq, time: BASE_TIME + seq, data, ignorable: true }
}

function mark(data) {
  return acpToolCallRecord(approval(3, data))?.approval
}

it('journals ACP tool calls as ignorable records and keeps the reply stream clean', async () => {
  await open()
  const { agent } = host.addSession('cards')
  const chunks = await host.turn('cards', 'tool-cards')
  const records = journaled(agent.session)
  assert.deepEqual(
    records.map(({ data }) => [data.toolCallId, data.phase]),
    [
      ['call-exec', 'start'],
      ['call-exec', 'update'],
      ['call-read', 'start'],
      ['call-read', 'update'],
      ['call-edit', 'start'],
      ['call-fail', 'start'],
      ['call-fail', 'update'],
      ['call-generic', 'start'],
    ],
  )
  for (const record of records) {
    assert.equal(record.ignorable, true)
    assert.equal(record.data.toolCallId.startsWith('call-'), true)
  }
  for (let index = 1; index < records.length; index += 1)
    assert.ok(records[index].seq > records[index - 1].seq)
  assert.deepEqual(
    chunks
      .filter(({ type }) => type === 'text-delta')
      .map(({ text }) => text)
      .join(''),
    'tool-cards',
  )
  const reasoning = chunks
    .filter(({ type }) => type === 'reasoning-delta')
    .map(({ text }) => text)
    .join('')
  assert.equal(reasoning, 'thinking')
  assert.equal(JSON.stringify(agent.session.deriveMessages()).includes(RECORD_TYPE), false)
  assert.equal(JSON.stringify(agent.session.deriveMessages()).includes('call-exec'), false)
})

it('extracts the command fields and drops a repeated heartbeat without a visible change', async () => {
  await open()
  const { agent } = host.addSession('heartbeat')
  await host.turn('heartbeat', 'tool-cards')
  const [exec, done] = journaled(agent.session)
  assert.equal(exec.data.status, 'pending')
  assert.equal(exec.data.command, 'ls -la')
  assert.equal(exec.data.description, 'List files')
  assert.equal(exec.data.workdir, host.directory)
  assert.equal(done.data.status, 'completed')
  assert.match(done.data.output, /\[exit code: 0\]$/u)
})

it('bounds oversized output and keeps reported diffs intact', async () => {
  await open()
  const { agent } = host.addSession('bounds')
  await host.turn('bounds', 'tool-cards')
  const records = journaled(agent.session)
  const read = records.findLast(({ data }) => data.toolCallId === 'call-read')
  assert.equal(read.data.status, 'completed')
  assert.equal(read.data.truncated, true)
  assert.ok(Buffer.byteLength(read.data.output) <= MAX_TEXT_BYTES)
  const failed = records.findLast(({ data }) => data.toolCallId === 'call-fail')
  assert.equal(failed.data.status, 'failed')
  assert.match(failed.data.output, /\[exit code: 1\]$/u)
  const generic = records.findLast(({ data }) => data.toolCallId === 'call-generic')
  assert.equal(generic.data.rawInput, JSON.stringify({ path: '/tmp/a.txt', content: 'hello' }))
  assert.equal(generic.data.output, 'written')
  assert.deepEqual(generic.data.locations, [{ path: '/tmp/a.txt' }])
  const edit = records.findLast(({ data }) => data.toolCallId === 'call-edit')
  assert.deepEqual(edit.data.diffs, [{ path: '/tmp/pkg/package.json', oldText: 'a', newText: 'b' }])
})

it('round-trips every journaled record through the browser half validator', async () => {
  await open()
  const { agent } = host.addSession('round-trip')
  await host.turn('round-trip', 'tool-cards')
  const records = journaled(agent.session)
  assert.ok(records.length > 0)
  for (const event of records)
    assert.deepEqual(acpToolCallRecord(event), { ...event.data, origin: 'tool-call' })
})

it('projects an approval decision into the record the command row annotates', () => {
  const record = acpToolCallRecord(
    approval(7, {
      toolCallId: 'call_3967231995520423409',
      command: 'pnpm -C packages/acp-provider run test',
      source: 'auto-permit',
      outcome: 'allowed',
      reason: 'workspace test run within authorized roots',
    }),
  )
  assert.deepEqual(record, {
    toolCallId: 'call_3967231995520423409',
    phase: 'update',
    origin: 'approval',
    approval: 'auto-permit ✓',
    command: 'pnpm -C packages/acp-provider run test',
  })
  assert.equal(record.status, undefined)
})

it('falls back to the event seq when the decision names no tool call', () => {
  const record = acpToolCallRecord(approval(9, { source: 'cmd-permit', outcome: 'allowed' }))
  assert.equal(record.toolCallId, 'acp-approval:9')
  assert.equal(record.command, undefined)
  assert.equal(record.approval, 'cmd-permit ✓')
})

it('lays out the marker by source, outcome and detail', () => {
  assert.equal(
    mark({ source: 'cmd-permit', outcome: 'allowed', via: 'pnpm' }),
    'cmd-permit ✓ (pnpm)',
  )
  assert.equal(mark({ source: 'auto-permit', outcome: 'allowed' }), 'auto-permit ✓')
  assert.equal(
    mark({ source: 'auto-permit', outcome: 'deferred', reason: 'workspace outside roots' }),
    'auto-permit ✎ deferred: workspace outside roots',
  )
  assert.equal(
    mark({ source: 'auto-permit', outcome: 'deferred', category: 'cache-ceiling' }),
    'auto-permit ✎ deferred: cache-ceiling',
  )
  assert.equal(mark({ source: 'auto-permit', outcome: 'deferred' }), 'auto-permit ✎ deferred')
  assert.equal(mark({ source: 'auto-permit', outcome: 'high-risk' }), 'auto-permit ⚠ high-risk')
  assert.equal(
    mark({ source: 'auto-permit', outcome: 'container-guard' }),
    'auto-permit ⚠ container-guard',
  )
})

it('collapses and clips an oversized deferred reason', () => {
  const flat = acpToolCallRecord(
    approval(4, { source: 'auto-permit', outcome: 'deferred', reason: 'one line\ntwo line' }),
  )
  assert.equal(flat.approval, 'auto-permit ✎ deferred: one line two line')
  const clip = acpToolCallRecord(
    approval(5, { source: 'auto-permit', outcome: 'deferred', reason: `${'x'.repeat(120)}\nmore` }),
  )
  const detail = clip.approval.slice('auto-permit ✎ deferred: '.length)
  assert.equal(Array.from(detail).length, 80)
  assert.equal(detail.endsWith('…'), true)
  assert.equal(detail.includes('\n'), false)
})

it('ignores an unknown verdict and a record a reader must not skip', () => {
  assert.equal(
    acpToolCallRecord(approval(5, { source: 'auto-permit', outcome: 'maybe' })),
    undefined,
  )
  assert.equal(acpToolCallRecord(approval(5, { source: 'other', outcome: 'allowed' })), undefined)
  assert.equal(
    acpToolCallRecord({
      ...approval(6, { source: 'auto-permit', outcome: 'allowed' }),
      ignorable: false,
    }),
    undefined,
  )
  assert.equal(
    acpToolCallRecord({
      ...approval(6, { source: 'auto-permit', outcome: 'allowed' }),
      type: 'plugin:acp-provider/other',
    }),
    undefined,
  )
})
