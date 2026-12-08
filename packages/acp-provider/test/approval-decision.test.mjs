import assert from 'node:assert/strict'
import { afterEach, it } from 'vitest'
import { acpToolCallRecord } from '../src/client/record.ts'
import { appendApprovalDecision } from '../src/decision-records.ts'
import plugin from '../src/index.js'
import { makeHost } from './fixtures/host.mjs'

const RECORD = 'plugin:acp-provider/approval-decision'
const MAX_COMMAND_BYTES = 320
const MAX_REASON_BYTES = 512

let host
async function open() {
  host = await makeHost(plugin, { approval: true })
  return host
}
afterEach(async () => {
  await host?.cleanup()
  host = undefined
})

function decisions(agent) {
  return agent.session.snapshotEvents().filter(({ type }) => type === RECORD)
}

async function turnWith(answer) {
  await open()
  const { agent } = host.addSession('decision')
  host.root.on('approval/request', answer)
  const chunks = await host.turn('decision', 'acp-command')
  assert.equal(chunks.at(-1)?.reason.kind, 'stop')
  return agent
}

it('records an external verdict as one bounded ignorable record outside the model surface', async () => {
  const agent = await turnWith((req) => {
    host.root.acpProvider.recordApprovalDecision(req, {
      source: 'auto-permit',
      outcome: 'allowed',
      reason: 'workspace test run within authorized roots',
    })
    return 'allowed-once'
  })
  const records = decisions(agent)
  assert.equal(records.length, 1)
  const [record] = records
  assert.equal(record.ignorable, true)
  assert.deepEqual(record.data, {
    toolCallId: 'tool-1',
    command: 'printf fixture',
    source: 'auto-permit',
    outcome: 'allowed',
    reason: 'workspace test run within authorized roots',
  })
  assert.equal(JSON.stringify(agent.session.deriveMessages()).includes(RECORD), false)
  assert.equal(JSON.stringify(agent.session.deriveMessages()).includes('authorized roots'), false)
})

it('records a deferral before the request settles on the human', async () => {
  const agent = await turnWith((req) => {
    host.root.acpProvider.recordApprovalDecision(req, {
      source: 'auto-permit',
      outcome: 'deferred',
      category: 'policy',
      reason: 'out-of-workspace write',
    })
    return 'allowed-once'
  })
  const records = decisions(agent)
  assert.equal(records.length, 1)
  assert.equal(records[0].data.outcome, 'deferred')
  assert.equal(records[0].data.category, 'policy')
})

it('carries the allowlisted rule the deterministic answerer matched', async () => {
  const agent = await turnWith((req) => {
    host.root.acpProvider.recordApprovalDecision(req, {
      source: 'cmd-permit',
      outcome: 'allowed',
      via: 'pnpm',
    })
    return 'allowed-once'
  })
  const [record] = decisions(agent)
  assert.equal(record.data.source, 'cmd-permit')
  assert.equal(record.data.via, 'pnpm')
  assert.equal(record.data.reason, undefined)
  assert.equal(record.data.category, undefined)
})

it('drops unknown verdict values instead of writing an unreadable record', async () => {
  const agent = await turnWith((req) => {
    host.root.acpProvider.recordApprovalDecision(req, {
      source: 'someone-else',
      outcome: 'maybe',
    })
    return 'allowed-once'
  })
  assert.deepEqual(decisions(agent), [])
})

it('ignores a request that never reached the permission bridge', async () => {
  await open()
  host.root.acpProvider.recordApprovalDecision(
    { agent: { id: 'nobody' }, toolName: 'acp:execute' },
    { source: 'auto-permit', outcome: 'allowed' },
  )
  assert.deepEqual(host.root.acpProvider.approvalEvidence({}), undefined)
})

it('bounds the command and the reason to their byte budgets', async () => {
  const command = 'x'.repeat(MAX_COMMAND_BYTES + 64)
  const reason = 'y'.repeat(MAX_REASON_BYTES + 64)
  const agent = await turnWith((req) => {
    host.root.acpProvider.recordApprovalDecision(req, {
      source: 'auto-permit',
      outcome: 'deferred',
      reason,
    })
    return 'allowed-once'
  })
  assert.ok(command.length > MAX_COMMAND_BYTES)
  const [record] = decisions(agent)
  assert.ok(Buffer.byteLength(record.data.reason) <= MAX_REASON_BYTES)
  assert.ok(Buffer.byteLength(record.data.command) <= MAX_COMMAND_BYTES)
  assert.ok(record.data.reason.length < reason.length)
})

it('never throws on a malformed payload and keeps the approval outcome', async () => {
  const agent = await turnWith((req) => {
    host.root.acpProvider.recordApprovalDecision(req, null)
    host.root.acpProvider.recordApprovalDecision(req, { source: 'auto-permit' })
    host.root.acpProvider.recordApprovalDecision(req, { source: 'auto-permit', outcome: 'allowed' })
    return 'allowed-once'
  })
  const records = decisions(agent)
  assert.equal(records.length, 1)
  assert.equal(records[0].data.outcome, 'allowed')
  assert.equal(records[0].data.reason, undefined)
})

it('round-trips a written allow verdict into the row marker the browser half renders', async () => {
  const agent = await turnWith((req) => {
    host.root.acpProvider.recordApprovalDecision(req, {
      source: 'cmd-permit',
      outcome: 'allowed',
      via: 'pnpm',
    })
    return 'allowed-once'
  })
  const [event] = decisions(agent)
  assert.deepEqual(acpToolCallRecord(event), {
    toolCallId: 'tool-1',
    phase: 'update',
    origin: 'approval',
    approval: 'cmd-permit ✓ (pnpm)',
    command: 'printf fixture',
  })
})

it('round-trips a written deferral into a single-line marker', async () => {
  const agent = await turnWith((req) => {
    host.root.acpProvider.recordApprovalDecision(req, {
      source: 'auto-permit',
      outcome: 'deferred',
      reason: 'out-of-workspace\nwrite',
    })
    return 'allowed-once'
  })
  const [event] = decisions(agent)
  assert.equal(acpToolCallRecord(event)?.approval, 'auto-permit ✎ deferred: out-of-workspace write')
})

it('keeps the tool call id whole so a long id still joins its command row', async () => {
  await open()
  const { agent } = host.addSession('long-id')
  const toolCallId = `call-${'x'.repeat(320)}`
  appendApprovalDecision(
    { session: agent.session, toolCallId, command: 'cargo build' },
    { source: 'auto-permit', outcome: 'allowed' },
  )
  const [event] = decisions(agent)
  assert.equal(event.data.toolCallId, toolCallId)
  assert.equal(acpToolCallRecord(event)?.toolCallId, toolCallId)
})

it('keeps a blank-looking id verbatim so it still joins its tool call row', async () => {
  await open()
  const { agent } = host.addSession('blank-id')
  appendApprovalDecision(
    { session: agent.session, toolCallId: ' \t\n', command: 'cargo build' },
    { source: 'auto-permit', outcome: 'allowed' },
  )
  const [event] = decisions(agent)
  assert.equal(event.data.toolCallId, ' \t\n')
  assert.equal(acpToolCallRecord(event)?.toolCallId, ' \t\n')
})
