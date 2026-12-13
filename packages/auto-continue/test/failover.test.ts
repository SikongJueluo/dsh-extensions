import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Config, apply } from '../src/index.js'
import { registerFailover } from '../src/failover.js'
import { registerRecovery } from '../src/recovery.js'
import { WaitSpool } from '../src/spool.js'

type FakeListener = (payload: unknown, next: () => Promise<unknown>) => unknown

interface FakeCtx {
  ctx: Context
  emit(event: string, payload: unknown): Promise<unknown>
  on(event: string, listener: FakeListener, options?: { prepend?: boolean }): void
  warnings: string[]
}

function makeCtx(services: Record<string, unknown> = {}): FakeCtx {
  const listeners = new Map<string, FakeListener>()
  const warnings: string[] = []
  const ctx = {
    logger: {
      info: () => {},
      warn: (message: string, ...args: unknown[]) => {
        warnings.push([message, ...args].map(String).join(' '))
      },
      error: () => {},
    },
    get: (name: string) => services[name],
    on(event: string, listener: FakeListener, options?: { prepend?: boolean }) {
      const previous = listeners.get(event)
      listeners.set(
        event,
        previous === undefined
          ? listener
          : options?.prepend === true
            ? (payload, next) => listener(payload, () => Promise.resolve(previous(payload, next)))
            : (payload, next) => previous(payload, () => Promise.resolve(listener(payload, next))),
      )
      return () => {}
    },
    effect: () => () => {},
    inject: () => {},
  }
  return {
    ctx: ctx as unknown as Context,
    emit(event, payload) {
      const listener = listeners.get(event)
      return Promise.resolve(listener?.(payload, async () => undefined))
    },
    on: (event, listener, options) => {
      ctx.on(event, listener, options)
    },
    warnings,
  }
}

interface FakeAgent {
  session: { id: string; append: (type: string, data: unknown) => { seq: number } }
  model: { select: (selection: unknown) => void }
  followup: (message: unknown) => void
}

interface AgentFixture {
  agent: FakeAgent
  appended: { type: string; data: unknown }[]
  selected: unknown[]
  followed: unknown[]
}

function makeAgent(id: string): AgentFixture {
  const appended: { type: string; data: unknown }[] = []
  const selected: unknown[] = []
  const followed: unknown[] = []
  return {
    appended,
    selected,
    followed,
    agent: {
      session: {
        id,
        append: (type, data) => {
          appended.push({ type, data })
          return { seq: appended.length }
        },
      },
      model: {
        select: (selection) => {
          selected.push(selection)
        },
      },
      followup: (message) => {
        followed.push(message)
      },
    },
  }
}

function requestError(
  agent: FakeAgent,
  failure: LlmFailure,
  options: { provider?: string; signal?: AbortSignal; retryPolicy?: unknown } = {},
): Record<string, unknown> {
  return {
    agent,
    turn: 1,
    step: 1,
    provider: options.provider ?? 'fake-a',
    failure,
    retryPolicy: options.retryPolicy,
    signal: options.signal ?? new AbortController().signal,
  }
}

function followupText(message: unknown): string {
  const content = (message as { content?: { text?: string }[] }).content ?? []
  return content.map((block) => block.text ?? '').join('')
}

async function until(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition was not reached in time')
    await new Promise((resolve) => {
      setTimeout(resolve, 5)
    })
  }
}

function recoveryFixture(services: Record<string, unknown>, spool: WaitSpool): FakeCtx {
  const fake = makeCtx(services)
  registerFailover(fake.ctx)
  registerRecovery(fake.ctx, { maxWaitMs: 6 * 3_600_000, resetMarginMs: 60_000, spool })
  return fake
}

let directory: string

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-auto-continue-failover-'))
})

afterAll(async () => {
  await rm(directory, { force: true, recursive: true })
})

describe('candidate switch', () => {
  it('moves the child to the next candidate and lets the turn end', async () => {
    const { agent, appended, selected } = makeAgent('child-1')
    const asked: string[] = []
    const fake = makeCtx({
      crew: {
        advance: async (childId: string) => {
          asked.push(childId)
          return { provider: 'fake-b', model: 'model-b' }
        },
      },
    })
    registerFailover(fake.ctx)

    const result = await fake.emit(
      'agent/request-error',
      requestError(agent, { code: 'QUOTA', message: 'quota exceeded' }),
    )

    expect(result).toBeUndefined()
    expect(asked).toEqual(['child-1'])
    expect(selected).toEqual([{ provider: 'fake-b', model: 'model-b' }])
    expect(appended).toEqual([])
  })

  it('carries a candidate reasoning effort into the selection', async () => {
    const { agent, selected } = makeAgent('child-1')
    const fake = makeCtx({
      crew: {
        advance: async () => ({ provider: 'fake-b', model: 'model-b', reasoningEffort: 'high' }),
      },
    })
    registerFailover(fake.ctx)

    await fake.emit(
      'agent/request-error',
      requestError(agent, { code: 'RATE_LIMIT', message: 'rate limited' }),
    )

    expect(selected).toEqual([{ provider: 'fake-b', model: 'model-b', reasoningEffort: 'high' }])
  })

  it('claims the quota failure before an earlier native retry listener', async () => {
    const { agent, selected } = makeAgent('child-1')
    const fake = makeCtx({
      crew: { advance: async () => ({ provider: 'fake-b', model: 'model-b' }) },
    })
    const reached: unknown[] = []
    fake.on('agent/request-error', (payload, next) => {
      reached.push(payload)
      return next()
    })
    registerFailover(fake.ctx)

    const result = await fake.emit(
      'agent/request-error',
      requestError(
        agent,
        { code: 'QUOTA', message: 'quota exceeded' },
        {
          retryPolicy: { mode: 'always' },
        },
      ),
    )

    expect(reached).toEqual([])
    expect(result).toBeUndefined()
    expect(selected).toEqual([{ provider: 'fake-b', model: 'model-b' }])
  })

  it('claims a quota code that a normal retry policy would retry', async () => {
    const { agent, selected } = makeAgent('child-1')
    const fake = makeCtx({
      crew: { advance: async () => ({ provider: 'fake-b', model: 'model-b' }) },
    })
    const reached: unknown[] = []
    fake.on('agent/request-error', (payload, next) => {
      reached.push(payload)
      return next()
    })
    registerFailover(fake.ctx)

    const result = await fake.emit(
      'agent/request-error',
      requestError(
        agent,
        { code: 'RATE_LIMIT', message: 'rate limited' },
        {
          retryPolicy: {
            mode: 'normal',
            retryableCodes: ['RATE_LIMIT'],
            maxRetries: 3,
            maxDelayMs: 1_000,
          },
        },
      ),
    )

    expect(reached).toEqual([])
    expect(result).toBeUndefined()
    expect(selected).toEqual([{ provider: 'fake-b', model: 'model-b' }])
  })

  it('delivers the continuation once when the child becomes idle', async () => {
    const { agent, followed } = makeAgent('child-1')
    const fake = makeCtx({
      crew: { advance: async () => ({ provider: 'fake-b', model: 'model-b' }) },
    })
    registerFailover(fake.ctx)
    await fake.emit(
      'agent/request-error',
      requestError(agent, { code: 'QUOTA', message: 'quota exceeded' }),
    )

    await fake.emit('agent/status', { agent, status: 'idle' })

    expect(followed).toHaveLength(1)
    const text = followupText(followed[0])
    expect(text).toContain('[auto-continue]')
    expect(text).toContain('fake-b/model-b')
    expect(text).toContain('continue the delegated task from where it stopped')
    expect((followed[0] as { source?: unknown }).source).toEqual({ kind: 'user' })

    await fake.emit('agent/status', { agent, status: 'idle' })
    expect(followed).toHaveLength(1)
  })

  it('drops a pending continuation once the child leaves idle', async () => {
    const { agent, followed } = makeAgent('child-1')
    const fake = makeCtx({
      crew: { advance: async () => ({ provider: 'fake-b', model: 'model-b' }) },
    })
    registerFailover(fake.ctx)
    await fake.emit(
      'agent/request-error',
      requestError(agent, { code: 'QUOTA', message: 'quota exceeded' }),
    )

    await fake.emit('agent/status', { agent, status: 'running' })
    await fake.emit('agent/status', { agent, status: 'idle' })

    expect(followed).toEqual([])
  })

  it('drops a pending continuation once the child is disposed', async () => {
    const { agent, followed } = makeAgent('child-1')
    const fake = makeCtx({
      crew: { advance: async () => ({ provider: 'fake-b', model: 'model-b' }) },
    })
    registerFailover(fake.ctx)
    await fake.emit(
      'agent/request-error',
      requestError(agent, { code: 'QUOTA', message: 'quota exceeded' }),
    )

    await fake.emit('agent/disposed', { agent })
    await fake.emit('agent/status', { agent, status: 'idle' })

    expect(followed).toEqual([])
  })

  it('does not switch a turn that was cancelled while the candidate resolved', async () => {
    const { agent, selected, followed } = makeAgent('child-1')
    const controller = new AbortController()
    const fake = makeCtx({
      crew: {
        advance: () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ provider: 'fake-b', model: 'model-b' }), 20)
          }),
      },
    })
    registerFailover(fake.ctx)

    const delivery = fake.emit(
      'agent/request-error',
      requestError(
        agent,
        { code: 'QUOTA', message: 'quota exceeded' },
        {
          signal: controller.signal,
        },
      ),
    )
    controller.abort()
    await delivery
    await fake.emit('agent/status', { agent, status: 'idle' })

    expect(selected).toEqual([])
    expect(followed).toEqual([])
  })
})

describe('fallback to the quota wait', () => {
  it('waits when no candidate is left and records the spool entry', async () => {
    const { agent, appended, followed, selected } = makeAgent('child-1')
    const spool = new WaitSpool({ path: join(directory, 'exhausted.json') })
    const fake = recoveryFixture({ crew: { advance: async () => undefined } }, spool)
    const controller = new AbortController()

    const delivery = fake.emit(
      'agent/request-error',
      requestError(
        agent,
        { code: 'QUOTA', message: 'quota exceeded' },
        {
          signal: controller.signal,
        },
      ),
    )
    await until(() => spool.get('child-1') !== undefined)

    expect(appended.map((event) => event.type)).toEqual(['llm/retry'])
    expect(selected).toEqual([])
    expect(followed).toEqual([])

    controller.abort()
    await delivery
  })

  it('warns and waits when the candidate lookup throws', async () => {
    const { agent, appended, followed, selected } = makeAgent('child-1')
    const spool = new WaitSpool({ path: join(directory, 'throws.json') })
    const fake = recoveryFixture(
      {
        crew: {
          advance: async () => {
            throw new Error('policy vanished')
          },
        },
      },
      spool,
    )
    const controller = new AbortController()

    const delivery = fake.emit(
      'agent/request-error',
      requestError(
        agent,
        { code: 'QUOTA', message: 'quota exceeded' },
        {
          signal: controller.signal,
        },
      ),
    )
    await until(() => spool.get('child-1') !== undefined)

    expect(appended.map((event) => event.type)).toEqual(['llm/retry'])
    expect(fake.warnings.some((line) => line.includes('another candidate'))).toBe(true)
    expect(selected).toEqual([])
    await fake.emit('agent/status', { agent, status: 'idle' })
    expect(followed).toEqual([])

    controller.abort()
    await delivery
  })

  it('waits when no crew service is installed', async () => {
    const { agent, appended, followed, selected } = makeAgent('root-1')
    const spool = new WaitSpool({ path: join(directory, 'absent.json') })
    const fake = recoveryFixture({}, spool)
    const controller = new AbortController()

    const delivery = fake.emit(
      'agent/request-error',
      requestError(
        agent,
        { code: 'QUOTA', message: 'quota exceeded' },
        {
          signal: controller.signal,
        },
      ),
    )
    await until(() => spool.get('root-1') !== undefined)

    expect(appended.map((event) => event.type)).toEqual(['llm/retry'])
    expect(selected).toEqual([])
    expect(followed).toEqual([])

    controller.abort()
    await delivery
  })

  it('leaves the spool untouched when the switch succeeds', async () => {
    const { agent, appended, followed, selected } = makeAgent('child-1')
    const spool = new WaitSpool({ path: join(directory, 'success.json') })
    const fake = recoveryFixture(
      { crew: { advance: async () => ({ provider: 'fake-b', model: 'model-b' }) } },
      spool,
    )

    const result = await fake.emit(
      'agent/request-error',
      requestError(agent, { code: 'QUOTA', message: 'quota exceeded' }),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 20)
    })

    expect(result).toBeUndefined()
    expect(selected).toEqual([{ provider: 'fake-b', model: 'model-b' }])
    expect(appended).toEqual([])
    expect(spool.get('child-1')).toBeUndefined()
    await fake.emit('agent/status', { agent, status: 'idle' })
    expect(followed).toHaveLength(1)
  })

  it('does not deliver a continuation after a failed switch', async () => {
    const { agent, followed } = makeAgent('child-1')
    const spool = new WaitSpool({ path: join(directory, 'failed-switch.json') })
    const fake = recoveryFixture({ crew: { advance: async () => undefined } }, spool)
    const controller = new AbortController()

    const delivery = fake.emit(
      'agent/request-error',
      requestError(
        agent,
        { code: 'QUOTA', message: 'quota exceeded' },
        {
          signal: controller.signal,
        },
      ),
    )
    await until(() => spool.get('child-1') !== undefined)
    await fake.emit('agent/status', { agent, status: 'idle' })

    expect(followed).toEqual([])

    controller.abort()
    await delivery
  })

  it('waits for a root session even when crew is installed', async () => {
    const { agent, appended, followed, selected } = makeAgent('root-1')
    const spool = new WaitSpool({ path: join(directory, 'root-with-crew.json') })
    const fake = recoveryFixture({ crew: { advance: async () => undefined } }, spool)
    const controller = new AbortController()

    const delivery = fake.emit(
      'agent/request-error',
      requestError(
        agent,
        { code: 'QUOTA', message: 'quota exceeded' },
        {
          signal: controller.signal,
        },
      ),
    )
    await until(() => spool.get('root-1') !== undefined)

    expect(appended.map((event) => event.type)).toEqual(['llm/retry'])
    expect(selected).toEqual([])
    expect(followed).toEqual([])

    controller.abort()
    await delivery
  })
})

describe('behaviour that must not change', () => {
  it('does not consult crew for a transient failure', async () => {
    const { agent, appended } = makeAgent('child-1')
    const asked: string[] = []
    const spool = new WaitSpool({ path: join(directory, 'transient.json') })
    const fake = recoveryFixture(
      {
        crew: {
          advance: async (childId: string) => {
            asked.push(childId)
            return { provider: 'fake-b', model: 'model-b' }
          },
        },
      },
      spool,
    )
    const controller = new AbortController()

    const delivery = fake.emit(
      'agent/request-error',
      requestError(
        agent,
        { code: 'SERVER', message: 'server error' },
        {
          signal: controller.signal,
        },
      ),
    )
    await until(() => appended.length > 0)

    expect(asked).toEqual([])
    expect(appended.map((event) => event.type)).toEqual(['llm/retry'])

    controller.abort()
    await delivery
  })

  it('switches before the quota wait in the assembled plugin', async () => {
    const { agent, appended, selected } = makeAgent('child-1')
    const fake = makeCtx({
      crew: { advance: async () => ({ provider: 'fake-b', model: 'model-b' }) },
    })
    apply(
      fake.ctx,
      Config({
        maxWaitMs: 6 * 3_600_000,
        resetMarginMs: 60_000,
        persist: false,
        resumeOnRestart: false,
        resumeMaxAgeMs: 12 * 3_600_000,
      }),
    )

    await fake.emit(
      'agent/request-error',
      requestError(agent, { code: 'QUOTA', message: 'quota exceeded' }),
    )

    expect(selected).toEqual([{ provider: 'fake-b', model: 'model-b' }])
    expect(appended).toEqual([])
  })
})
