import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { requestPermission } from './approval.js'
import { AcpClient, isRecord } from './transport.js'
import { SessionControls } from './config-options.js'
import { parseCatalog } from './dialect.js'
import { AcpMcpBridge } from './mcp.js'
import type { CatalogCache } from './storage.js'
import { AcpToolCallJournal } from './tool-calls.js'
import { z } from 'zod'
import type {
  AcpBackendSpec,
  AcpCatalog,
  AcpCatalogProbe,
  AcpPromptCapabilities,
  ActivePrompt,
  AcpTurn,
  ExternalCommandApprovalEvidence,
  MappingStore,
} from './types.js'

type McpGeneration = ReturnType<AcpMcpBridge['generation']>
type McpSession = Awaited<ReturnType<McpGeneration['open']>>

interface Session {
  id: string
  cwd: string
  lastUsed: number
  busy?: Promise<void>
  controls: SessionControls
  mcp: McpSession
}

interface Generation {
  client: AcpClient
  sessions: Map<string, Session>
  prompts: Map<string, ActivePrompt>
  mcp: McpGeneration
  catalog?: AcpCatalog
  catalogUnavailable?: boolean
  promptCapabilities?: AcpPromptCapabilities
}

interface Lease {
  client: AcpClient
  prompts: Generation['prompts']
  id: string
  release(): void
}

function sessionId(response: unknown): string {
  if (!isRecord(response) || typeof response.sessionId !== 'string' || !response.sessionId) {
    throw new LlmError('ACP session/new returned no sessionId', 'MALFORMED_RESPONSE')
  }
  return response.sessionId
}

const promptCapabilitiesWire = z.object({
  agentCapabilities: z
    .object({
      promptCapabilities: z
        .object({
          image: z.boolean().nullish(),
          embeddedContext: z.boolean().nullish(),
        })
        .nullish(),
    })
    .nullish(),
})

function promptCapabilities(initialized: unknown): AcpPromptCapabilities | undefined {
  const parsed = promptCapabilitiesWire.parse(initialized)
  const capabilities = parsed.agentCapabilities?.promptCapabilities
  if (!capabilities) return undefined
  return {
    ...(capabilities.image !== null && capabilities.image !== undefined
      ? { image: capabilities.image }
      : {}),
    ...(capabilities.embeddedContext !== null && capabilities.embeddedContext !== undefined
      ? { embeddedContext: capabilities.embeddedContext }
      : {}),
  }
}

function aborted(signal: AbortSignal): void {
  if (signal.aborted) throw new LlmError('ACP prompt aborted', 'ABORTED', { cause: signal.reason })
}

function withCapabilities(gen: Generation, catalog: AcpCatalog): AcpCatalog {
  return gen.promptCapabilities
    ? { ...catalog, promptCapabilities: gen.promptCapabilities }
    : catalog
}

async function waitForSession(available: Promise<void>, signal: AbortSignal): Promise<void> {
  aborted(signal)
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

/**
 * Resolve the file-effect policy an approval decision is judged under.
 * A policy that cannot resolve grants nothing, so the request stays with the human.
 * @param ctx - provider context that may host the policy service.
 * @param session - session whose mode, cwd, and directory grants apply.
 * @returns the resolved policy, or undefined when it is unavailable or unusable.
 */
function sandboxPolicyOf(
  ctx: Context,
  session: AcpTurn['agent']['session'],
): SandboxExecutionPolicy | undefined {
  try {
    return ctx.get('sandboxPolicy')?.resolve({ session })
  } catch (error) {
    ctx
      .logger('dsh-acp-provider')
      .warn(`ACP sandbox policy unavailable, keeping the human prompt: ${String(error)}`)
    return undefined
  }
}

export class AcpRuntime {
  private generation?: Generation
  private gate: Promise<void> = Promise.resolve()
  private disposed = false
  private working = 0
  private clock = 0
  private idle?: NodeJS.Timeout
  private cachedPromptCapabilities?: AcpPromptCapabilities
  private readonly pendingPrompts = new Set<ActivePrompt>()
  private readonly mcp: AcpMcpBridge

  constructor(
    private readonly spec: AcpBackendSpec,
    private readonly mappings: MappingStore,
    private readonly ctx: Context,
    private readonly evidence: WeakMap<ApprovalRequest, ExternalCommandApprovalEvidence>,
    attachments: () => AttachmentStore | undefined,
    private readonly catalogCache: CatalogCache,
  ) {
    this.mcp = new AcpMcpBridge(ctx, spec.tools ?? {}, attachments, () => this.supportsImage())
  }

  private supportsImage(): boolean {
    const capabilities = this.generation?.promptCapabilities ?? this.cachedPromptCapabilities
    return this.spec.capabilities?.image ?? capabilities?.image ?? false
  }

  async catalog(): Promise<AcpCatalog> {
    return this.work(() =>
      this.serial(async () => {
        const gen = this.generation
        if (!gen || gen.client.stopped) {
          const cached = await this.cachedCatalog()
          if (cached !== undefined) return cached
        }
        const connected = await this.connect()
        return withCapabilities(
          connected,
          connected.catalog ?? (await this.probeCatalog(connected)),
        )
      }),
    )
  }

  /**
   * Probe one throwaway session for the catalog and persist the result.
   * @param gen - the connected generation that needs a catalog.
   * @returns the catalog the backend advertised.
   */
  private async probeCatalog(gen: Generation): Promise<AcpCatalog> {
    const response = await this.newSession(gen.client, process.cwd())
    const id = sessionId(response)
    try {
      const catalog = await this.catalogOf(response, new SessionControls(response), gen.client, id)
      gen.catalog = catalog
      await this.rememberCatalog(withCapabilities(gen, catalog))
      return catalog
    } finally {
      await this.discardProbe(gen.client, id)
    }
  }

  /**
   * Close a throwaway probe session without condemning the shared process.
   * A failed cleanup leaks one server-side session; it must not stop the
   * process that carries the user's own sessions.
   * @param client - the connected client that owns the probe session.
   * @param id - the probe session to close.
   */
  private async discardProbe(client: AcpClient, id: string): Promise<void> {
    try {
      await client.request('session/close', { sessionId: id })
    } catch (cause) {
      this.ctx
        .logger('dsh-acp-provider')
        .warn(`Could not close the ACP probe session ${id}: ${String(cause)}`)
    }
  }

  /**
   * Refresh the catalog beside a resumed session so a real connection keeps the
   * persisted copy current; a probe failure never breaks the resume itself.
   * @param gen - the connected generation a session was just resumed on.
   */
  private async refreshCatalog(gen: Generation): Promise<void> {
    if (gen.catalog || gen.catalogUnavailable === true) return
    try {
      await this.probeCatalog(gen)
    } catch (cause) {
      gen.catalogUnavailable = true
      this.ctx
        .logger('dsh-acp-provider')
        .warn(`Could not refresh the catalog for ${this.spec.id}: ${String(cause)}`)
    }
  }

  private async cachedCatalog(): Promise<AcpCatalog | undefined> {
    try {
      const cached = await this.catalogCache.get(this.spec.id, this.spec.command, this.spec.args)
      this.cachedPromptCapabilities = cached?.promptCapabilities
      return cached
    } catch (cause) {
      this.ctx
        .logger('dsh-acp-provider')
        .warn(`Could not read the catalog cache for ${this.spec.id}: ${String(cause)}`)
      return undefined
    }
  }

  private async rememberCatalog(catalog: AcpCatalog): Promise<void> {
    this.cachedPromptCapabilities = catalog.promptCapabilities
    try {
      await this.catalogCache.put(this.spec.id, this.spec.command, this.spec.args, catalog)
    } catch (cause) {
      this.ctx
        .logger('dsh-acp-provider')
        .warn(`Could not cache the catalog for ${this.spec.id}: ${String(cause)}`)
    }
  }

  async prompt(turn: AcpTurn, update: (update: unknown) => void): Promise<unknown> {
    return this.work(async () => {
      let lease: Lease
      for (;;) {
        aborted(turn.signal)
        const next = await this.serial(() => this.acquire(turn))
        if (!('waiting' in next)) {
          lease = next
          break
        }
        await waitForSession(next.waiting, turn.signal)
      }
      const { prompts, id } = lease
      const abort = new AbortController()
      const journal = new AcpToolCallJournal(turn.agent.session, this.spec.dialect?.toolName)
      const publish = update
      const prompt: ActivePrompt = {
        turn: { ...turn, signal: abort.signal },
        update(delta) {
          journal.observe(delta)
          publish(delta)
        },
        abort,
        toolsSettled: Promise.resolve(),
      }
      let cancelTimer: NodeJS.Timeout | undefined
      const finish = (): void => {
        prompts.delete(id)
        abort.abort()
      }
      const cancel = (): void => {
        abort.abort(turn.signal.reason)
        lease.client.notify('session/cancel', { sessionId: id })
        cancelTimer = setTimeout(
          () => lease.client.stop(new LlmError('ACP cancellation timed out', 'TIMEOUT')),
          1_000,
        )
      }
      try {
        aborted(turn.signal)
        prompts.set(id, prompt)
        this.pendingPrompts.add(prompt)
        turn.signal.addEventListener('abort', cancel, { once: true })
        return await lease.client.request(
          'session/prompt',
          {
            sessionId: id,
            prompt: turn.prompt,
          },
          finish,
        )
      } finally {
        finish()
        turn.signal.removeEventListener('abort', cancel)
        clearTimeout(cancelTimer)
        await prompt.toolsSettled
        this.pendingPrompts.delete(prompt)
        lease.release()
        aborted(turn.signal)
      }
    })
  }

  async setMode(key: string, readMode: () => string): Promise<void> {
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
    await Promise.all([
      client?.closed,
      this.mcp.dispose(),
      ...Array.from(this.pendingPrompts, (prompt) => prompt.toolsSettled),
    ])
  }

  private async acquire(turn: AcpTurn): Promise<Lease | { waiting: Promise<void> }> {
    aborted(turn.signal)
    const gen = await this.connect()
    let session = gen.sessions.get(turn.sessionId)
    if (session?.busy) return { waiting: session.busy }
    if (session && session.mcp.servers.length === 0) {
      session = await this.attachMcp(gen, turn, session)
      gen.sessions.set(turn.sessionId, session)
    }
    if (!session) {
      if (gen.sessions.size >= (this.spec.maxActiveSessions ?? 7)) {
        const busy: Promise<void>[] = []
        let oldest: [string, Session] | undefined
        for (const entry of gen.sessions) {
          if (entry[1].busy) busy.push(entry[1].busy)
          else if (!oldest || entry[1].lastUsed < oldest[1].lastUsed) oldest = entry
        }
        if (!oldest) return { waiting: Promise.race(busy) }
        await this.closeSession(gen.client, oldest[1].id, oldest[1].mcp)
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
    return {
      client: gen.client,
      prompts: gen.prompts,
      id: session.id,
      release: () => {
        session.lastUsed = ++this.clock
        session.busy = undefined
        release()
      },
    }
  }

  private async attachMcp(gen: Generation, turn: AcpTurn, session: Session): Promise<Session> {
    const mcp = await gen.mcp.open(turn, () => gen.prompts.get(session.id))
    if (mcp.servers.length === 0) return session
    try {
      gen.sessions.delete(turn.sessionId)
      await this.closeSession(gen.client, session.id, session.mcp)
      return await this.resumeSession(gen, session.id, session.cwd, mcp)
    } catch (error) {
      mcp.revoke()
      throw error
    }
  }

  private async resumeSession(
    gen: Generation,
    id: string,
    cwd: string,
    mcp: McpSession,
  ): Promise<Session> {
    try {
      const response = await gen.client.request('session/resume', {
        sessionId: id,
        cwd,
        mcpServers: mcp.servers,
      })
      const controls = new SessionControls(response)
      await this.refreshCatalog(gen)
      return { id, cwd, lastUsed: ++this.clock, controls, mcp }
    } catch (cause) {
      throw new LlmError(
        `ACP session/resume failed for ${id}: ${String(cause)}. Start a new DSH session.`,
        'INVALID_REQUEST',
        { cause },
      )
    }
  }

  private async openSession(gen: Generation, turn: AcpTurn): Promise<Session> {
    const mapping = await this.mappings.get(this.spec.id, turn.sessionId)
    let id = mapping?.acpSessionId
    const mcp = await gen.mcp.open(turn, () => (id === undefined ? undefined : gen.prompts.get(id)))
    try {
      if (mapping) return await this.resumeSession(gen, mapping.acpSessionId, mapping.cwd, mcp)
      const response = await this.newSession(gen.client, turn.cwd, mcp.servers)
      id = sessionId(response)
      try {
        const controls = new SessionControls(response)
        if (!gen.catalog) {
          gen.catalog = await this.catalogOf(response, controls, gen.client, id)
          await this.rememberCatalog(withCapabilities(gen, gen.catalog))
        }
        await this.mappings.put(turn.sessionId, {
          backendId: this.spec.id,
          acpSessionId: id,
          cwd: turn.cwd,
          updatedAt: Date.now(),
        })
        return { id, cwd: turn.cwd, lastUsed: ++this.clock, controls, mcp }
      } catch (error) {
        await this.closeSession(gen.client, id, mcp)
        throw error
      }
    } catch (error) {
      mcp.revoke()
      throw error
    }
  }

  private newSession(
    client: AcpClient,
    cwd: string,
    mcpServers: McpSession['servers'] = [],
  ): Promise<unknown> {
    const append = this.spec.systemPromptAppend
    const meta = append && this.spec.dialect?.sessionNewMeta?.(append)
    return client.request('session/new', { cwd, mcpServers, ...(meta ? { _meta: meta } : {}) })
  }

  private async catalogOf(
    response: unknown,
    controls: SessionControls,
    client: AcpClient,
    id: string,
  ): Promise<AcpCatalog> {
    const probe: AcpCatalogProbe = {
      setModel: (modelId) => controls.set(client, id, 'model', modelId),
    }
    return (this.spec.dialect?.parseCatalog ?? parseCatalog)(response, probe)
  }

  private async closeSession(client: AcpClient, id: string, mcp?: McpSession): Promise<void> {
    mcp?.revoke()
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
    readMode: () => string,
  ): Promise<void> {
    let requested: string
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
      prompts: new Map(),
      mcp: this.mcp.generation(),
      client: new AcpClient(
        this.spec.command,
        this.spec.dialect?.spawnArgs?.(this.spec.args, this.spec.systemPromptAppend) ??
          this.spec.args,
        (id, update) => gen.prompts.get(id)?.update(update),
        (id, params) => {
          const turn = gen.prompts.get(id)?.turn
          const approval = this.ctx.get('approval')
          if (!turn || !approval) return 'unavailable'
          if (turn.signal.aborted) return 'cancelled'
          return requestPermission(params, {
            agent: turn.agent,
            signal: turn.signal,
            cwd: turn.cwd,
            backendCwd: gen.sessions.get(turn.sessionId)?.cwd,
            sandboxPolicy: sandboxPolicyOf(this.ctx, turn.agent.session),
            extractApproval: this.spec.dialect?.extractApproval,
            approval,
            evidence: this.evidence,
            logger: this.ctx.logger('dsh-acp-provider'),
          })
        },
        () => {
          gen.mcp.revokeAll()
          for (const prompt of gen.prompts.values()) prompt.abort.abort()
          gen.prompts.clear()
        },
      ),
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
      gen.promptCapabilities = promptCapabilities(initialized)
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
