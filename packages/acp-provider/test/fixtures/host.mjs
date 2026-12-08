import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage, projectFilesToText } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionStore } from '@deepseek-ai/dsh-session'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import { checkModelPolicy, exclusiveProviderIndex } from 'dsh-preset-kit'
import { z } from 'zod'

const fake = fileURLToPath(new URL('./fake-acp.mjs', import.meta.url))
const route = 'acp-antigravity'

/**
 * Structural AttachmentStore double: records request-image reads, serves
 * prepared bytes, and exposes configurable host paths.
 */
export function makeAttachmentStore() {
  return {
    imageLimits: {
      maxImageBytes: 2 ** 30,
      maxImagesPerMessage: 8,
      maxMessageImageBytes: 2 ** 31,
      maxImagePixels: 100_000_000,
      maxImageDimension: 16_384,
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    },
    imageRequests: [],
    nextResult: undefined,
    nextError: undefined,
    hideFiles: false,
    hideImages: false,
    async validateImage() {},
    async saveImage() {
      throw new Error('double store cannot save images')
    },
    async readImage() {
      throw new Error('double store cannot read images')
    },
    imageHostPath(ref) {
      return this.hideImages
        ? undefined
        : `/tmp/fake-images/${String(ref.attachmentId).replaceAll(':', '')}`
    },
    fileHostPath(ref) {
      return this.hideFiles
        ? undefined
        : `/tmp/fake-files/${String(ref.attachmentId).replaceAll(':', '')}/${ref.name}`
    },
    async readImageRequest(ref, target, signal) {
      this.imageRequests.push({ ref, target, signal, abortedAtRead: signal?.aborted === true })
      if (this.nextError) throw this.nextError
      const result = this.nextResult ?? {
        variantId: `variant:${ref.attachmentId}:1`,
        attachment: ref,
        data: Buffer.from(`png-bytes:${ref.attachmentId}`),
        mediaType: 'image/png',
        bytes: 20,
        width: target.width,
        height: target.height,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: false,
      }
      return structuredClone(result)
    },
  }
}

async function readJournal(path) {
  let contents
  try {
    contents = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  return contents
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function catalogCacheKey(backendId, command, args) {
  return JSON.stringify([backendId, command, args])
}

/** In-memory CatalogCache double keyed by backend, command, and argv. */
export function makeCatalogCache() {
  const rows = new Map()
  return {
    rows,
    failReads: false,
    failWrites: false,
    async get(backendId, command, args) {
      if (this.failReads) throw new Error('catalog cache read failed')
      return this.rows.get(catalogCacheKey(backendId, command, args))
    },
    async put(backendId, command, args, catalog) {
      if (this.failWrites) throw new Error('catalog cache write failed')
      this.rows.set(catalogCacheKey(backendId, command, args), structuredClone(catalog))
    },
  }
}

export async function makeHost(plugin, options = {}) {
  const base = await realpath(tmpdir())
  const directory = await mkdtemp(join(base, 'dsh-acp-test-'))
  const journal = join(directory, 'wire.ndjson')
  const qoderJournal = join(directory, 'wire-qoder.ndjson')
  const args = [fake, journal, ...(options.fixtureBehavior ? [options.fixtureBehavior] : [])]
  const backend = {
    command: process.execPath,
    args,
    idleShutdownMs: 0,
    systemPromptAppend: 'Fixture appendix',
    ...options.backend,
  }
  const backends = { antigravity: backend }
  if (!options.omitQoder) backends.qoder = { enabled: false }
  if (options.qoder)
    backends.qoder = {
      enabled: true,
      command: process.execPath,
      args: [fake, qoderJournal, 'qoder'],
      idleShutdownMs: 0,
      systemPromptAppend: 'Fixture appendix',
      ...options.qoderBackend,
    }
  const journals = { antigravity: journal, qoder: qoderJournal }
  const attachments = options.attachments ?? makeAttachmentStore()
  const adapters = new Map()
  const presets = new Map()
  const agents = new Map()
  const rows = new Map([
    ['acp_provider', new Map()],
    ['acp_provider_catalog', new Map()],
  ])
  const root = new Context()
  root.provide('llm', {
    resolveCallConfig: async (request) => {
      const info = await adapters
        .get(request.provider)
        .resolveModel(request.provider, request.model)
      return {
        ...request,
        ...(info.reasoning?.defaultEffort && { reasoningEffort: info.reasoning.defaultEffort }),
      }
    },
    registerAdapter(providers, adapter) {
      for (const provider of providers) adapters.set(provider, adapter)
      return () => {
        for (const provider of providers) adapters.delete(provider)
      }
    },
  })
  root.provide('presetKit', {
    async definePreset(definition) {
      presets.set(definition.id, definition)
      return async () => presets.delete(definition.id)
    },
    presetForAgent: (agent) => agent.session.header.agentPreset,
    policyFor: (id) => presets.get(id)?.policy ?? {},
    checkModel(id, selection) {
      const policies = Object.fromEntries(
        [...presets].map(([key, definition]) => [key, definition.policy]),
      )
      return checkModelPolicy(id, selection, policies, exclusiveProviderIndex(policies))
    },
  })
  root.provide('agents', {
    get: (id) => agents.get(id),
    turnBoundaryOf(session) {
      const start = session.snapshotEvents().findLast(({ type }) => type === 'turn/start')
      const end = session.snapshotEvents().findLast(({ type }) => type === 'turn/end')
      return {
        openTurnStartSeq: start && (!end || start.seq > end.seq) ? start.seq : null,
        lastTurn: start?.data.turn ?? 0,
      }
    },
  })
  if (options.attachments !== null) root.provide('attachments', attachments)
  root.provide('storageDomain', {
    open: async (spec) => {
      if (options.catalogDomainUnavailable === true && spec.name === 'acp_provider_catalog') {
        throw new Error('catalog cache disk read failed')
      }
      const domainRows = rows.get(spec.name)
      assert.ok(domainRows, `unexpected storage domain ${spec.name}`)
      return {
        table: (name) => {
          assert.ok(Object.hasOwn(spec.tables, name))
          return {
            get: (key) => domainRows.get(key),
            put: async (key, value) => {
              domainRows.set(key, structuredClone(value))
            },
          }
        },
        close: async () => {},
      }
    },
  })
  const routes = []
  if (options.webServer)
    root.provide('webServer', {
      register(mounted) {
        routes.push(mounted)
        return () => {
          const at = routes.indexOf(mounted)
          if (at >= 0) routes.splice(at, 1)
        }
      },
    })
  const auditJournal = join(directory, 'audit.ndjson')
  root.on('session/event', (session, event) => {
    if (event.type === 'approval/asked' || event.type === 'approval/decided') {
      appendFileSync(auditJournal, `${JSON.stringify({ sessionId: session.id, ...event })}\n`)
    }
  })
  let fiber
  const mount = async () => {
    fiber = await root.plugin(plugin, { backends })
    assert.ok(adapters.has(route), 'built-in ACP adapter must be registered')
    if (options.qoder) assert.ok(adapters.has('acp-qoder'), 'qoder adapter must be registered')
  }
  const cleanup = async () => {
    try {
      await fiber?.dispose()
      await root.fiber.dispose()
    } finally {
      const target = await realpath(directory)
      assert.equal(dirname(target), base)
      assert.ok(basename(target).startsWith('dsh-acp-test-'))
      await rm(target, { recursive: true })
    }
  }
  try {
    await root.plugin(SessionStore)
    await root.plugin(SessionProjectionRegistry)
    await root.sessionProjections.register({
      key: 'permissions',
      stateVersion: 1,
      stateSchema: z.string().nullable(),
      init: () => null,
      apply: (state, event) => (event.type === 'permission/preset' ? event.data.preset : state),
      wire: {
        viewSchema: z.object({ currentValue: z.string().nullable() }),
        view: (currentValue) => ({ currentValue }),
      },
    })
    if (options.tools || options.approval) {
      root.provide('systemPrompt', { tools() {}, context() {}, getContextOrder: () => 0 })
    }
    if (options.tools) await root.plugin(ToolsService)
    if (options.workingDirectory)
      root.provide('workingDirectory', { get: options.workingDirectory.get })
    if (options.approval && options.sandboxPolicy !== false) {
      root.provide('sandboxPolicy', {
        resolve: ({ session }) => {
          if (options.sandboxPolicyError === true) throw new Error('sandbox policy unavailable')
          return {
            mode: root.sessionProjections.snapshot(session, ['permissions']).values.permissions
              .currentValue,
            workspaceRoot: options.workspaceRoot ?? directory,
            ...(options.additionalWritableRoots === undefined
              ? {}
              : { additionalWritableRoots: options.additionalWritableRoots }),
          }
        },
      })
    }
    if (options.approval) await root.plugin(ApprovalService, { policy: 'ask' })
    await mount()
  } catch (error) {
    await cleanup()
    throw error
  }
  const trace = (id = 'antigravity') => readJournal(journals[id])
  return {
    root,
    adapters,
    presets,
    directory,
    backend,
    attachments,
    trace,
    routes,
    audit: () => readJournal(auditJournal),
    storageRows: (name) => [...(rows.get(name) ?? new Map()).entries()],
    cleanup,
    async remount() {
      await fiber.dispose()
      await mount()
    },
    async waitWire(predicate, id = 'antigravity') {
      const deadline = Date.now() + 3000
      do {
        const entry = (await trace(id)).find((row, index) => predicate(row, index))
        if (entry !== undefined) return entry
        await delay(10)
      } while (Date.now() < deadline)
      throw new Error(`Missing wire event; observed ${JSON.stringify(await trace(id))}`)
    },
    addSession(id, permission = 'workspace-write', preset = 'acp', agentOptions = {}) {
      const selections = []
      const session = root.sessions.create(id, { meta: { cwd: directory, agentPreset: preset } })
      session.append('permission/preset', { preset: permission })
      const agent = {
        id,
        session,
        options: agentOptions,
        model: {
          select: (selection) => selections.push(selection),
          current: () =>
            selections.at(-1) ??
            (agentOptions.model && agentOptions.provider ? agentOptions : undefined),
        },
      }
      agent.ctx = createScope(root, agent).ctx
      agents.set(id, agent)
      return { agent, selections }
    },
    async changePermission(id, permission) {
      const session = agents.get(id).session
      session.append('permission/preset', { preset: permission })
    },
    get adapter() {
      return adapters.get(route)
    },
    adapterFor(provider) {
      return adapters.get(provider)
    },
    async turn(sessionId, text, overrides = {}) {
      const agent = agents.get(sessionId)
      const { projectFiles = false, ...selected } = {
        provider: route,
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        ...overrides,
      }
      const requestMessages = () => {
        const messages = agent.session.deriveMessages()
        return projectFiles
          ? projectFilesToText(messages, (ref) => attachments.fileHostPath(ref))
          : messages
      }
      const { session } = agent
      const position = { turn: root.agents.turnBoundaryOf(session).lastTurn + 1, step: 1 }
      session.append('turn/start', { turn: position.turn })
      session.append('step/start', position)
      const signal = selected.signal ?? new AbortController().signal
      let toolSet
      let reason = { kind: 'interrupted' }
      try {
        for (const part of Array.isArray(text) ? text : [text]) {
          const content = typeof part === 'string' ? [{ type: 'text', text: part }] : part
          const message = createUserMessage({
            content,
            source: { kind: 'user' },
          })
          session.append('user/message', message, { surfaceOp: 'append' })
        }
        if (options.tools) {
          toolSet = await root.tools.resolve({ agent, signal, modelSelection: selected })
          await root.waterfall(
            'system-prompt/assemble',
            {},
            { agent, modelSelection: selected, signal, toolSet },
            () => ({}),
          )
        }
        const chunks = []
        for await (const chunk of adapters.get(selected.provider).stream({
          ...selected,
          signal,
          sessionId,
          messages: requestMessages(),
        }))
          chunks.push(chunk)
        reason = chunks.at(-1)?.reason ?? reason
        if (reason.kind === 'stop') {
          const message = createAssistantMessage({
            content: chunks.filter(({ type }) => type === 'block-end').map(({ block }) => block),
            source: { provider: selected.provider, model: selected.model },
          })
          session.append(
            'assistant/message',
            { ...position, message, stream: chunks },
            { surfaceOp: 'append' },
          )
        }
        return chunks
      } finally {
        toolSet?.dispose()
        session.append('step/end', position)
        session.append('turn/end', { turn: position.turn, reason })
      }
    },
  }
}
