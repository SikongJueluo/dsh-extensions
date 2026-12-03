import assert from 'node:assert/strict'
import plugin from './lib/index.js'
import { makeHost } from './test/fixtures/host.mjs'

const host = await makeHost(plugin)
try {
  assert.equal(host.presets.get('acp').policy.models.exclusive, true)
  const models = await host.adapter.listModels('acp-antigravity')
  assert.ok(models.some(({ id }) => id === 'gemini-4-neon'))
  host.addSession('smoke')
  const chunks = await host.turn('smoke', 'permission')
  assert.equal(
    chunks
      .filter(({ type }) => type === 'text-delta')
      .map(({ text }) => text)
      .join(''),
    'reply:permission',
  )
  assert.equal(chunks.at(-1)?.reason.kind, 'stop')
  assert.ok(
    (await host.trace()).some(
      (row) => row.id === '1' && row.result?.outcome.optionId === 'do-not-run',
    ),
  )
  console.log(
    'dsh-acp-provider smoke: mounted built bundle, discovered models, streamed a turn and denied ACP permission',
  )
} finally {
  await host.cleanup()
}
