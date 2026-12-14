/**
 * Fake `fake-root`/`fake-a`/`fake-b` LLM providers for the failover e2e harness.
 * Failures are terminal `finish` chunks so a second dsh-llm copy cannot reclassify them.
 * `fake-a` also advertises an always retry policy, so the native retry plugin would
 * claim its failure unless the failover listener prepends.
 * @module auto-continue/fixtures/fake-providers
 */

export const FAKE_B_TEXT = 'FAKE_B_E2E_COMPLETED'

export const FAKE_ROOT_FALLBACK_TEXT = 'FAKE_ROOT_NO_CHILD_RESULT'

const AUXILIARY_TEXT = 'fake e2e session'

const DELEGATION_PROMPT = 'Run the fake end-to-end delegation task.'

const TOOL_CALL_ID = 'call-fake-root-subagent-1'

const FAKE_A_RETRY_POLICY = Object.freeze({
  mode: 'always',
  initialDelayMs: 100,
  maxDelayMs: 200,
  jitterRatio: 0,
})

/** One complete text response as raw stream chunks. */
function* textChunks(text, index = 0) {
  yield { type: 'block-start', index, blockType: 'text' }
  yield { type: 'text-delta', index, text }
  yield { type: 'block-end', index, block: { type: 'text', text } }
  yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/** One complete `subagent` tool-call response as raw stream chunks. */
function* delegationChunks() {
  const args = JSON.stringify({
    route: 'execute',
    description: 'Fake end-to-end delegation',
    prompt: DELEGATION_PROMPT,
    run_in_background: false,
  })
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield {
    type: 'tool-call-delta',
    index: 0,
    id: TOOL_CALL_ID,
    name: 'subagent',
    argumentsDelta: args,
  }
  yield {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id: TOOL_CALL_ID, name: 'subagent', arguments: args },
  }
  yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

/** Exact-model metadata; the context window lets a model switch pass host compaction checks. */
function modelInfo(provider, model) {
  return { provider, id: model, name: model, context: { contextWindow: 128_000 } }
}

/** Duck-typed `LlmAdapter`; routing and compaction call these optional methods too. */
class FakeAdapter {
  providerInfo(provider) {
    return { id: provider, name: `Fake ${provider}` }
  }

  providerRetryPolicy(provider) {
    return provider === 'fake-a' ? FAKE_A_RETRY_POLICY : undefined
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
    return Promise.resolve(modelInfo(provider, model))
  }

  prepareCall(provider, model) {
    return Promise.resolve({
      model: modelInfo(provider, model),
      stream: (options) => this.stream(options),
    })
  }

  async *stream(options) {
    switch (options.provider) {
      case 'fake-a':
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              message: 'fake-a: the fake provider reports an exhausted quota',
              code: 'QUOTA',
            },
          },
        }
        return
      case 'fake-b':
        yield* textChunks(FAKE_B_TEXT)
        return
      case 'fake-root': {
        if (options.purpose !== undefined) {
          yield* textChunks(AUXILIARY_TEXT)
          return
        }
        if (!options.messages.some((message) => message.role === 'tool')) {
          yield* delegationChunks()
          return
        }
        const conversation = JSON.stringify(options.messages)
        yield* textChunks(
          conversation.includes(FAKE_B_TEXT) ? FAKE_B_TEXT : FAKE_ROOT_FALLBACK_TEXT,
        )
        return
      }
      default:
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              message: `fake-providers: no script for "${options.provider}"`,
              code: 'UNKNOWN',
            },
          },
        }
    }
  }
}

export const name = 'fake-providers'

export const inject = ['llm']

/** Register the three fake routes in the host process. */
export function apply(ctx) {
  ctx.llm.registerAdapter(['fake-root', 'fake-a', 'fake-b'], new FakeAdapter())
}
