import { LlmError } from '@deepseek-ai/dsh-llm'
import { AcpClient, isRecord } from './client.js'
import { SessionControls } from './config-options.js'
import { parseCatalog } from './dialect.js'
import type { AcpBackendSpec, AcpCatalog, AcpMode, AcpTurn, MappingStore } from './types.js'

interface Session {
  id: string
  lastUsed: number
  busy?: Promise<void>
  controls: SessionControls
}

interface Generation {
  client: AcpClient
  sessions: Map<string, Session>
  updates: Map<string, (update: unknown) => void>
  catalog?: AcpCatalog
}

interface Lease {
  client: AcpClient
  id: string
  release(): void
}

function sessionId(response: unknown): string {
  if (!isRecord(response) || typeof response.sessionId !== 'string' || !response.sessionId) {
    throw new LlmError('ACP session/new returned no sessionId', 'MALFORMED_RESPONSE')
  }
  return response.sessionId
}

function aborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new LlmError('ACP prompt aborted', 'ABORTED', { cause: signal.reason })
}

async function waitForSession(available: Promise<void>, signal?: AbortSignal): Promise<void> {
  aborted(signal)
  if (!signal) return available
  let cancel!: () => void
  const cancelled = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(new LlmError('ACP prompt aborted while waiting for a session', 'ABORTED'))
    signal.addEventListener('abort', cancel, { once: true })
  })
  try {
    await Promise.race([available, cancelled])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export class AcpRuntime {
  private generation?: Generation
  private gate: Promise<void> = Promise.resolve()
  private disposed = false
  private working = 0
  private clock = 0
  private idle?: NodeJS.Timeout

  constructor(
    private readonly spec: AcpBackendSpec,
    private readonly mappings: MappingStore,
  ) {}

  async catalog(): Promise<AcpCatalog> {
    return this.work(() =>
      this.serial(async () => {
        const gen = await this.connect()
        if (!gen.catalog) {
          const response = await this.newSession(gen.client, process.cwd())
          const id = sessionId(response)
          try {
            gen.catalog = this.catalogOf(response)
          } finally {
            await this.closeSession(gen.client, id)
          }
        }
        return gen.catalog
      }),
    )
  }

  async prompt(turn: AcpTurn, update: (update: unknown) => void): Promise<unknown> {
    return this.work(async () => {
      let lease: Lease
      for (;;) {
        aborted(turn.signal)
        const next = await this.serial(() => this.acquire(turn, update))
        if (!('waiting' in next)) {
          lease = next
          break
        }
        await waitForSession(next.waiting, turn.signal)
      }
      let cancelTimer: NodeJS.Timeout | undefined
      const cancel = (): void => {
        lease.client.notify('session/cancel', { sessionId: lease.id })
        cancelTimer = setTimeout(
          () => lease.client.stop(new LlmError('ACP cancellation timed out', 'TIMEOUT')),
          1_000,
        )
      }
      try {
        aborted(turn.signal)
        const result = lease.client.request('session/prompt', {
          sessionId: lease.id,
          prompt: [{ type: 'text', text: turn.text }],
        })
        turn.signal?.addEventListener('abort', cancel, { once: true })
        return await result
      } finally {
        turn.signal?.removeEventListener('abort', cancel)
        clearTimeout(cancelTimer)
        lease.release()
        aborted(turn.signal)
      }
    })
  }

  async setMode(key: string, readMode: () => AcpMode): Promise<void> {
    if (!this.generation?.sessions.has(key)) return
    await this.work(() =>
      this.serial(async () => {
        const gen = this.generation
        const session = gen?.sessions.get(key)
        if (gen && !gen.client.stopped && session) {
          try {
            await this.configureMode(gen.client, session, readMode)
          } catch (cause) {
            if (session.busy)
              gen.client.stop(
                new LlmError(`ACP permission change failed: ${String(cause)}`, 'INVALID_RESPONSE', {
                  cause,
                }),
              )
            throw cause
          }
        }
      }),
    )
  }

  async dispose(): Promise<void> {
    this.disposed = true
    clearTimeout(this.idle)
    const client = this.generation?.client
    client?.stop()
    await client?.closed
  }

  private async acquire(
    turn: AcpTurn,
    update: (update: unknown) => void,
  ): Promise<Lease | { waiting: Promise<void> }> {
    aborted(turn.signal)
    const gen = await this.connect()
    let session = gen.sessions.get(turn.sessionId)
    if (session?.busy) return { waiting: session.busy }
    if (!session) {
      if (gen.sessions.size >= (this.spec.maxActiveSessions ?? 7)) {
        const busy: Promise<void>[] = []
        let oldest: [string, Session] | undefined
        for (const entry of gen.sessions) {
          if (entry[1].busy) busy.push(entry[1].busy)
          else if (!oldest || entry[1].lastUsed < oldest[1].lastUsed) oldest = entry
        }
        if (!oldest) return { waiting: Promise.race(busy) }
        await this.closeSession(gen.client, oldest[1].id)
        gen.sessions.delete(oldest[0])
      }
      session = await this.openSession(gen, turn)
      gen.sessions.set(turn.sessionId, session)
    }
    aborted(turn.signal)
    await session.controls.set(gen.client, session.id, 'model', turn.model)
    if (turn.effort !== undefined) {
      await session.controls.set(gen.client, session.id, 'thought_level', turn.effort)
    }
    await this.configureMode(gen.client, session, () => turn.mode)
    let release!: () => void
    session.busy = new Promise((resolve) => {
      release = resolve
    })
    gen.updates.set(session.id, update)
    return {
      client: gen.client,
      id: session.id,
      release: () => {
        gen.updates.delete(session.id)
        session.lastUsed = ++this.clock
        session.busy = undefined
        release()
      },
    }
  }

  private async openSession(gen: Generation, turn: AcpTurn): Promise<Session> {
    const mapping = await this.mappings.get(this.spec.id, turn.sessionId)
    if (mapping) {
      try {
        const response = await gen.client.request('session/resume', {
          sessionId: mapping.acpSessionId,
          cwd: mapping.cwd,
          mcpServers: [],
        })
        return {
          id: mapping.acpSessionId,
          lastUsed: ++this.clock,
          controls: new SessionControls(response),
        }
      } catch (cause) {
        throw new LlmError(
          `ACP session/resume failed for ${mapping.acpSessionId}: ${String(cause)}. Start a new DSH session.`,
          'INVALID_REQUEST',
          { cause },
        )
      }
    }
    const response = await this.newSession(gen.client, turn.cwd)
    const id = sessionId(response)
    try {
      const controls = new SessionControls(response)
      gen.catalog ??= this.catalogOf(response)
      await this.mappings.put(turn.sessionId, {
        backendId: this.spec.id,
        acpSessionId: id,
        cwd: turn.cwd,
        updatedAt: Date.now(),
      })
      return { id, lastUsed: ++this.clock, controls }
    } catch (error) {
      await this.closeSession(gen.client, id)
      throw error
    }
  }

  private newSession(client: AcpClient, cwd: string): Promise<unknown> {
    const append = this.spec.systemPromptAppend
    const meta = append && this.spec.dialect?.sessionNewMeta?.(append)
    return client.request('session/new', { cwd, mcpServers: [], ...(meta ? { _meta: meta } : {}) })
  }

  private catalogOf(response: unknown): AcpCatalog {
    return (this.spec.dialect?.parseCatalog ?? parseCatalog)(response)
  }

  private async closeSession(client: AcpClient, id: string): Promise<void> {
    try {
      await client.request('session/close', { sessionId: id })
    } catch (cause) {
      client.stop()
      throw cause
    }
  }

  private async configureMode(
    client: AcpClient,
    session: Session,
    readMode: () => AcpMode,
  ): Promise<void> {
    let requested: AcpMode
    do {
      requested = readMode()
      await session.controls.set(client, session.id, 'mode', requested)
    } while (requested !== readMode())
  }

  private async connect(): Promise<Generation> {
    const previous = this.generation
    if (previous && !previous.client.stopped) return previous
    if (previous) await previous.client.closed
    if (this.disposed) throw new LlmError('ACP backend disposed', 'REGISTRATION_DISPOSED')
    const gen: Generation = {
      sessions: new Map(),
      updates: new Map(),
      client: new AcpClient(this.spec.command, this.spec.args, (id, update) => {
        gen.updates.get(id)?.(update)
      }),
    }
    this.generation = gen
    try {
      const initialized = await gen.client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
      })
      if (!isRecord(initialized) || initialized.protocolVersion !== 1) {
        throw new LlmError('ACP backend did not negotiate protocol version 1', 'INVALID_RESPONSE')
      }
      return gen
    } catch (cause) {
      gen.client.stop()
      throw cause
    }
  }

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const next = this.gate.then(action)
    this.gate = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async work<T>(action: () => Promise<T>): Promise<T> {
    if (this.disposed) throw new LlmError('ACP backend disposed', 'REGISTRATION_DISPOSED')
    clearTimeout(this.idle)
    this.working++
    try {
      return await action()
    } finally {
      this.working--
      const ms = this.spec.idleShutdownMs ?? 600_000
      if (!this.working && ms > 0 && !this.disposed) {
        this.idle = setTimeout(() => this.generation?.client.stop(), ms)
        this.idle.unref()
      }
    }
  }
}
