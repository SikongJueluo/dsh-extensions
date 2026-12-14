import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { recallFor, type Config, type RecallClient, type RecallSink } from '../src/index.js'
import type { ReMeOutcome, ReMeScopedSearch } from '../src/reme/client.js'

function config(overrides: Partial<Config> = {}): Config {
  return {
    endpoint: 'http://127.0.0.1:2333',
    enabled: true,
    limit: 5,
    minScore: 0,
    timeoutMs: 1500,
    maxHits: 8,
    maxItemChars: 640,
    maxTotalChars: 4000,
    minPromptChars: 7,
    ingest: {
      enabled: true,
      path: '/ingest_turn',
      timeoutMs: 1000,
      rootOnly: true,
      maxItemChars: 8000,
      maxTotalChars: 32_000,
    },
    ...overrides,
  }
}

function userMessage(text: string): ReturnType<typeof createUserMessage> {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function earlierRecall(text: string): ReturnType<typeof createUserMessage> {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'reme-memory', form: 'recall', summary: 'earlier recall' },
  })
}

function hit(): { text: string; path: string; startLine: number; endLine: number; score: number } {
  return { text: 'remembered fact', path: 'digest/wiki/a.md', startLine: 3, endLine: 4, score: 0.7 }
}

const CWD = '/home/me/formem'
const SCOPED_OWNER = 'repo:/home/me/formem'

function sink(
  outcome: ReMeOutcome<ReMeScopedSearch>,
): RecallSink & { queries: string[]; cwds: string[]; lines: string[] } {
  const queries: string[] = []
  const cwds: string[] = []
  const lines: string[] = []
  const client: RecallClient = {
    searchScoped: async (query: string, _limit: number, _minScore: number, cwd: string) => {
      queries.push(query)
      cwds.push(cwd)
      return outcome
    },
    dispatch: async () => ({ ok: true, value: undefined }),
  }
  const log = (line: string): void => {
    lines.push(line)
  }
  return { client, config: config(), log, queries, cwds, lines }
}

function step(messages: readonly ReturnType<typeof createUserMessage>[]): {
  decision: Extract<PreStepDecision, { kind: 'enter' }>
  signal: AbortSignal
} {
  return {
    decision: { kind: 'enter', messages: [...messages] },
    signal: new AbortController().signal,
  }
}

describe('recallFor', () => {
  it('injects a reusable message when a user message matched', async () => {
    const { decision, signal } = step([userMessage('我们上次定的工作区放哪里？')])
    const deps = sink({
      ok: true,
      value: { answer: '', hits: [hit()], scope: { owner: SCOPED_OWNER } },
    })
    const message = await recallFor(
      { decision, messages: decision.messages, step: 1, cwd: CWD, signal },
      deps,
    )
    expect(message?.source.kind).toBe('reme-memory')
    const text =
      message?.content.map((block) => (block.type === 'text' ? block.text : '')).join('') ?? ''
    expect(text).toContain('digest/wiki/a.md:3-4')
    expect(deps.queries).toEqual(['我们上次定的工作区放哪里？'])
    expect(deps.cwds).toEqual([CWD])
  })

  it('leaves a rejected step alone and skips the service', async () => {
    const deps = sink({
      ok: true,
      value: { answer: '', hits: [hit()], scope: { owner: SCOPED_OWNER } },
    })
    const message = await recallFor(
      {
        decision: { kind: 'reject' },
        messages: [userMessage('我们上次定的工作区放哪里？')],
        step: 1,
        cwd: CWD,
        signal: new AbortController().signal,
      },
      deps,
    )
    expect(message).toBeUndefined()
    expect(deps.queries).toEqual([])
  })

  it('never revives a closed first step', async () => {
    const deps = sink({
      ok: true,
      value: { answer: '', hits: [hit()], scope: { owner: SCOPED_OWNER } },
    })
    const message = await recallFor(
      {
        decision: { kind: 'enter', messages: [] },
        messages: [userMessage('我们上次定的工作区放哪里？')],
        step: 1,
        cwd: CWD,
        signal: new AbortController().signal,
      },
      deps,
    )
    expect(message).toBeUndefined()
  })

  it('skips a later step whose messages were emptied by another listener', async () => {
    const deps = sink({
      ok: true,
      value: { answer: '', hits: [hit()], scope: { owner: SCOPED_OWNER } },
    })
    const message = await recallFor(
      {
        decision: { kind: 'enter', messages: [] },
        messages: [userMessage('我们上次定的工作区放哪里？')],
        step: 2,
        cwd: CWD,
        signal: new AbortController().signal,
      },
      deps,
    )
    expect(message).toBeUndefined()
    expect(deps.queries).toEqual([])
  })

  it('does not treat an earlier injection as a query', async () => {
    const deps = sink({
      ok: true,
      value: { answer: '', hits: [hit()], scope: { owner: SCOPED_OWNER } },
    })
    const { decision, signal } = step([earlierRecall('older recall text only')])
    const message = await recallFor(
      { decision, messages: decision.messages, step: 2, cwd: CWD, signal },
      deps,
    )
    expect(message).toBeUndefined()
    expect(deps.queries).toEqual([])
  })

  it('measures the short-message threshold in code points', async () => {
    const deps = sink({
      ok: true,
      value: { answer: '', hits: [hit()], scope: { owner: SCOPED_OWNER } },
    })
    const six = step([userMessage('😀😀😀😀😀😀')])
    expect(
      await recallFor(
        {
          decision: six.decision,
          messages: six.decision.messages,
          step: 1,
          cwd: CWD,
          signal: six.signal,
        },
        deps,
      ),
    ).toBeUndefined()
    expect(deps.queries).toEqual([])

    const seven = step([userMessage('😀😀😀😀😀😀😀')])
    const message = await recallFor(
      {
        decision: seven.decision,
        messages: seven.decision.messages,
        step: 1,
        cwd: CWD,
        signal: seven.signal,
      },
      deps,
    )
    expect(message?.source.kind).toBe('reme-memory')
    expect(deps.queries).toHaveLength(1)
  })

  it('never searches on an empty query even with a zero threshold', async () => {
    const deps = sink({
      ok: true,
      value: { answer: '', hits: [hit()], scope: { owner: SCOPED_OWNER } },
    })
    const zeroThreshold = config({ minPromptChars: 0 })
    const synthetic = step([earlierRecall('older recall text only')])
    const message = await recallFor(
      {
        decision: synthetic.decision,
        messages: synthetic.decision.messages,
        step: 2,
        cwd: CWD,
        signal: synthetic.signal,
      },
      {
        client: deps.client,
        config: zeroThreshold,
        log: (line) => {
          deps.lines.push(line)
        },
      },
    )
    expect(message).toBeUndefined()
    expect(deps.queries).toEqual([])

    const emptyStep = await recallFor(
      {
        decision: { kind: 'enter', messages: [] },
        messages: [],
        step: 2,
        cwd: CWD,
        signal: new AbortController().signal,
      },
      {
        client: deps.client,
        config: zeroThreshold,
        log: (line) => {
          deps.lines.push(line)
        },
      },
    )
    expect(emptyStep).toBeUndefined()
    expect(deps.queries).toEqual([])
  })

  it('passes the step through when the service fails', async () => {
    const deps = sink({ ok: false, error: 'connect ECONNREFUSED' })
    const { decision, signal } = step([userMessage('我们上次定的工作区放哪里？')])
    const message = await recallFor(
      { decision, messages: decision.messages, step: 1, cwd: CWD, signal },
      deps,
    )
    expect(message).toBeUndefined()
    expect(deps.lines).toEqual(['recall failed: %s'])
  })

  it('passes the step through and logs when nothing matched', async () => {
    const deps = sink({ ok: true, value: { answer: '', hits: [], scope: { owner: SCOPED_OWNER } } })
    const { decision, signal } = step([userMessage('我们上次定的工作区放哪里？')])
    const message = await recallFor(
      { decision, messages: decision.messages, step: 1, cwd: CWD, signal },
      deps,
    )
    expect(message).toBeUndefined()
    expect(deps.lines).toEqual(['no memories matched'])
  })
})
