import { expect, it } from 'vitest'
import { Config, configuredBackends } from '../src/config.ts'

it('keeps the bridge enabled by default without an implicit allow list', () => {
  expect(configuredBackends(Config({}), () => true)[0].tools).toBeUndefined()
  const [backend] = configuredBackends(Config({ backends: { antigravity: { tools: {} } } }))
  expect(backend.tools).toMatchObject({
    enabled: true,
    serverName: 'dsh',
    warnTokenThreshold: 16000,
  })
  expect(backend.tools.allow).toBeUndefined()
})

it('preserves explicit bridge restrictions, including an empty allow list', () => {
  const tools = { enabled: false, allow: [], deny: ['web_research'], serverName: 'host' }
  const [backend] = configuredBackends(Config({ backends: { antigravity: { tools } } }))
  expect(backend.tools).toMatchObject(tools)
})
