/**
 * Deterministic offline stand-in for the LLM routes used by the recall-popover
 * browser acceptance: one fake provider and one tool, so a multi-step turn can
 * be produced without a real model or network.
 * @module reme/fixtures/fake-turn-provider
 */

const PROVIDER = 'reme-fake'

const TOOL = 'reme_step_probe'

const TOOL_CALL_ID = 'call-reme-step-1'

export const FAKE_ANSWER_PREFIX = 'FAKE_ACK:'

function* textChunks(text) {
  const index = 0
  yield { type: 'block-start', index, blockType: 'text' }
  yield { type: 'text-delta', index, text }
  yield { type: 'block-end', index, block: { type: 'text', text } }
  yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function* toolChunks() {
  const args = '{}'
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id: TOOL_CALL_ID, name: TOOL, argumentsDelta: args }
  yield {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id: TOOL_CALL_ID, name: TOOL, arguments: args },
  }
  yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

function lastUserText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const text = (message.content ?? [])
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
    if (message.source?.kind === 'user') return text
  }
  return ''
}

/** True when the current turn already produced a tool result after its user message. */
function toolResultAfterPrompt(messages) {
  let seenUser = false
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const role = messages[index]?.role
    if (role === 'user') {
      seenUser = true
      break
    }
    if (role === 'tool') return true
  }
  return !seenUser
}

class FakeAdapter {
  providerInfo(provider) {
    return { id: provider, name: `Fake ${provider}` }
  }

  providerRetryPolicy() {
    return undefined
  }

  imageRequestPricing() {
    return undefined
  }

  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }

  listModels(provider) {
    return Promise.resolve([{ id: provider, name: `Fake ${provider}`, provider }])
  }

  resolveModel(provider, model) {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 128_000 },
    })
  }

  prepareCall(provider, model) {
    return Promise.resolve({
      model: { provider, id: model, name: model, context: { contextWindow: 128_000 } },
      stream: (options) => this.stream(options),
    })
  }

  async *stream(options) {
    const prompt = lastUserText(options.messages)
    if (prompt.includes('走一步工具') && !toolResultAfterPrompt(options.messages)) {
      yield* toolChunks()
      return
    }
    yield* textChunks(`${FAKE_ANSWER_PREFIX}${prompt.replaceAll('\n', ' ')}`)
  }
}

export const name = 'reme-fake-turn-provider'

export const inject = ['llm', 'tools']

/** Register the fake route and the step probe tool. */
export function apply(ctx) {
  ctx.llm.registerAdapter([PROVIDER], new FakeAdapter())
  ctx.tools.register({
    name: TOOL,
    description: 'Deterministic no-op step used by the recall popover acceptance.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'string' },
      render: () => [{ type: 'text', text: 'probe ok' }],
    },
    execute: () => Promise.resolve('probe ok'),
    presentCall: () => ({ card: 'generic', title: 'reme step probe' }),
  })
}
