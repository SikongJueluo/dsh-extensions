/**
 * The package's browser channel: one web-server prefix route speaking the connection RPC envelope, over which the Web half polls for a pending model pick and submits the answer.
 * @module dsh-handoff/channel
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PresetModelPolicyShim } from './shims.js'
import { PACKAGE_NAME, RPC_CHANNEL } from './identity.js'
import {
  coerceModelChoice,
  coercePresetChoice,
  isRecord,
  type ModelChoice,
  type PresetChoice,
} from './choice.js'

const ENDPOINT_PATTERN = /^[A-Za-z0-9_$.-]+$/u
const MAX_BODY_BYTES = 64 * 1024
const ATTACHED_WINDOW_MS = 8_000

/** One route the browser may show as a base option, with the effort in force. */
export interface RouteWire {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** One preset row the browser may offer. */
export interface PresetWire {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly broken?: string
  readonly models?: PresetModelPolicyShim
}

/** The preset block of a pending pick; absent when the composition has no registry. */
export interface PresetRequestWire {
  readonly inherited?: string
  readonly options: readonly PresetWire[]
  readonly exclusiveProviders?: Readonly<Record<string, readonly string[]>>
  readonly default: PresetChoice
  readonly defaultIssue?: string
}

/** One workspace row the browser may list (registry snapshot, command time). */
export interface WorkspaceWire {
  readonly id: string
  readonly title: string
  readonly path: string
  readonly missing: boolean
}

/** One selectable reasoning effort, as the model menu labels it. */
export interface EffortWire {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** One model the model menu may offer. */
export interface ModelWire {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: {
    readonly efforts: readonly EffortWire[]
    readonly defaultEffort?: string
  }
}

/** One provider group in the deployment catalog. */
export interface CatalogGroupWire {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelWire[]
}

/** One provider whose catalog lookup failed (its models are unknown, not gone). */
export interface CatalogFailureWire {
  readonly id: string
  readonly name: string
  readonly message: string
}

/** The deployment model catalog as the card's model and effort options render it, plus the host's verdict on the choice the card started from. */
export interface ChoiceModelsWire {
  readonly groups: readonly CatalogGroupWire[]
  readonly failures: readonly CatalogFailureWire[]
  readonly verdict?: ModelVerdictWire
}

/** Why the route the card started from cannot be used: the model itself is gone, or only its effort is. */
export interface ModelVerdictWire {
  readonly reason: 'model' | 'effort'
  readonly message: string
}

/** What the browser learns about one pending pick: cheap defaults only, plus the option flags whose data the card asks for separately. A retry's previous target rides along as a resolved row, so the card can name it without reading the roster. */
export interface ChoiceRequestWire {
  readonly id: string
  readonly sessionId: string
  readonly task: string
  readonly inherited?: RouteWire
  readonly fallback?: RouteWire
  readonly defaultChoice?: ModelChoice
  readonly defaultChoiceIssue?: string
  readonly preset?: PresetRequestWire
  readonly origin?: WorkspaceWire
  readonly switchWorkspace?: boolean
  readonly createWorkspace?: boolean
  readonly deliveryAvailable?: boolean
  readonly modelFixed?: boolean
  readonly fixedModel?: RouteWire
  readonly fixedWorkspace?: WorkspaceWire
  readonly previous?: {
    readonly workspaceId?: WorkspacePick
    readonly workspace?: WorkspaceWire
  }
  readonly review?: {
    readonly defaultRounds: number
    readonly enabled?: boolean
    readonly fixed?: boolean
  }
  readonly agency?: {
    readonly team?: boolean
    readonly goal?: boolean
  }
  readonly agencyOn?: {
    readonly team?: boolean
    readonly goal?: boolean
  }
}

/** The on-demand answers one pending pick serves. Each is called at most once per handoff: the card's option and the host's submit-time check share the answer. */
export interface ChoiceLoaders {
  readonly workspaces?: () => Promise<readonly WorkspaceWire[]>
  readonly createWorkspace?: (path: string) => Promise<TargetCreateWire | undefined>
  readonly sessions?: () => Promise<readonly DeliverySessionWire[] | undefined>
  readonly models?: () => Promise<ChoiceModelsWire | undefined>
}

/** One existing session the card may offer as a delivery target. */
export interface DeliverySessionWire {
  readonly id: string
  readonly title?: string
  readonly updatedAt: number
  readonly running: boolean
  readonly live: boolean
  readonly blank: boolean
  readonly cwd?: string
}

/** One baseline the card may offer when creating a workspace. */
export interface WorkspaceBaselineWire {
  readonly label: string
  readonly from?: string
}

/** What one target directory supports for a fresh workspace; its absence hides the option there. */
export interface TargetCreateWire {
  readonly baselines: readonly WorkspaceBaselineWire[]
  readonly git: boolean
  readonly blocked?: string
}

/** The delivery roster as one submit check sees it. */
interface DeliveryRequestWire {
  readonly sessions: readonly DeliverySessionWire[]
}

/** The workspace verdict riding a choice: `'origin'` (the literal the callers compare against) or a registry id. */
export type WorkspacePick = string

/** The auto-review verdict riding a choice. */
export interface ReviewPick {
  readonly enabled: boolean
  readonly rounds: number
}

/** The user's verdict on one pending pick. */
export type ChoiceOutcome =
  | {
      kind: 'choice'
      choice?: ModelChoice
      workspace: WorkspacePick
      preset?: PresetChoice
      review?: ReviewPick
      team: boolean
      goal: boolean
      delivery?: { readonly sessionId: string }
      createWorkspace?: { readonly name?: string; readonly from?: string }
    }
  | { kind: 'cancel' }

interface PendingChoice extends ChoiceRequestWire {
  readonly loaders?: ChoiceLoaders
  settle: (outcome: ChoiceOutcome) => void
}
/** The package's browser-facing pick channel. */
export interface HandoffChannel {
  /**
   * Publish one pending pick and await the browser's answer.
   * @param input - the cheap defaults the card needs to be confirmable.
   * @param timeoutMs - how long the browser may take before the command stops waiting.
   * @param loaders - the expensive answers the card fetches per option.
   * @returns the outcome, or `undefined` when nobody answered in time.
   */
  request(
    input: Omit<ChoiceRequestWire, 'id'>,
    timeoutMs: number,
    loaders?: ChoiceLoaders,
  ): Promise<ChoiceOutcome | undefined>
  /** Whether a browser has polled recently enough to be worth waiting for. */
  clientAttached(): boolean
}

/** Narrow the model part of an untrusted browser payload. */
function parseModelChoice(record: Record<string, unknown>): ModelChoice | undefined {
  return coerceModelChoice(record)
}

/** Narrow the preset verdict of an untrusted browser payload. The caller has already treated an absent field as "no opinion"; an explicit id here must be one the host actually offered. */
function parsePresetChoice(
  value: unknown,
  block: PresetRequestWire | undefined,
): PresetChoice | undefined {
  const parsed = coercePresetChoice(value)
  if (parsed === undefined) return undefined
  if (
    parsed.kind === 'preset' &&
    (block === undefined || !block.options.some((option) => option.id === parsed.id))
  ) {
    return undefined
  }
  return parsed
}

/** Narrow the review verdict of an untrusted browser payload: absent means "not offered / left off". */
function parseReview(value: unknown, defaultRounds: number): ReviewPick | undefined {
  if (!isRecord(value)) return undefined
  const record = value
  if (typeof record.enabled !== 'boolean') return undefined
  const rounds = record.rounds === undefined ? defaultRounds : record.rounds
  if (typeof rounds !== 'number' || !Number.isInteger(rounds) || rounds < 1 || rounds > 50)
    return undefined
  return { enabled: record.enabled, rounds }
}

/** Narrow untrusted browser payloads into a choice plus its workspace and preset verdicts. An absent workspace field means `'origin'` (single-workspace deployments and flag-resolved targets never run the browser step). */
function parseChoice(
  value: unknown,
  defaultReviewRounds: number | undefined,
  presetBlock: PresetRequestWire | undefined,
  deliveryBlock: DeliveryRequestWire | undefined,
):
  | {
      choice?: ModelChoice
      workspace: WorkspacePick
      preset?: PresetChoice
      review?: ReviewPick
      team: boolean
      goal: boolean
      delivery?: { sessionId: string }
      createWorkspace?: { name?: string; from?: string }
    }
  | undefined {
  if (!isRecord(value)) return undefined
  const record = value
  if (record.mode === 'session') {
    const sessionId = record.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    if (deliveryBlock === undefined || !deliveryBlock.sessions.some((row) => row.id === sessionId))
      return undefined
    return { workspace: 'origin', team: false, goal: false, delivery: { sessionId } }
  }
  const choice = parseModelChoice(record)
  if (choice === undefined) return undefined
  let preset: PresetChoice | undefined
  if (record.preset !== undefined) {
    preset = parsePresetChoice(record.preset, presetBlock)
    if (preset === undefined) return undefined
  }
  const raw = record.workspace
  if (raw !== undefined && (typeof raw !== 'string' || raw.length === 0)) return undefined
  let createWorkspace: { name?: string; from?: string } | undefined
  if (record.createWorkspace !== undefined) {
    if (!isRecord(record.createWorkspace)) return undefined
    const picked = record.createWorkspace
    const name = picked.name
    const from = picked.from
    if (name !== undefined && (typeof name !== 'string' || name.length === 0)) return undefined
    if (from !== undefined && (typeof from !== 'string' || from.length === 0)) return undefined
    createWorkspace = {
      ...(name === undefined ? {} : { name }),
      ...(from === undefined ? {} : { from }),
    }
  }
  const review =
    record.review === undefined || defaultReviewRounds === undefined
      ? undefined
      : parseReview(record.review, defaultReviewRounds)
  if (record.review !== undefined && defaultReviewRounds !== undefined && review === undefined)
    return undefined
  return {
    choice,
    workspace: raw ?? 'origin',
    ...(preset === undefined ? {} : { preset }),
    ...(review === undefined ? {} : { review }),
    ...(createWorkspace === undefined ? {} : { createWorkspace }),
    team: record.team === true,
    goal: record.goal === true,
  }
}

/** Register the channel route (when a connection service and a web server are composed) and return the host-side handle the command uses. */
export function registerHandoffChannel(ctx: Context): HandoffChannel {
  const pending = new Map<string, PendingChoice>()
  let lastPollAt = 0

  const settlePending = (id: string, outcome: ChoiceOutcome): boolean => {
    const entry = pending.get(id)
    if (entry === undefined) return false
    pending.delete(id)
    entry.settle(outcome)
    return true
  }

  const handler = async (
    svcCtx: Context,
    endpoint: string,
    payload: Record<string, unknown>,
  ): Promise<unknown> => {
    lastPollAt = Date.now()
    /** The pending pick one on-demand endpoint or submit belongs to. */
    const entryFor = (): PendingChoice | undefined => {
      const id = payload.requestId
      return typeof id === 'string' ? pending.get(id) : undefined
    }
    switch (endpoint) {
      case 'pending': {
        const requests: ChoiceRequestWire[] = []
        for (const entry of pending.values()) {
          requests.push({
            id: entry.id,
            sessionId: entry.sessionId,
            task: entry.task,
            ...(entry.inherited === undefined ? {} : { inherited: entry.inherited }),
            ...(entry.fallback === undefined ? {} : { fallback: entry.fallback }),
            ...(entry.defaultChoice === undefined ? {} : { defaultChoice: entry.defaultChoice }),
            ...(entry.defaultChoiceIssue === undefined
              ? {}
              : { defaultChoiceIssue: entry.defaultChoiceIssue }),
            ...(entry.preset === undefined ? {} : { preset: entry.preset }),
            ...(entry.origin === undefined ? {} : { origin: entry.origin }),
            ...(entry.switchWorkspace === undefined
              ? {}
              : { switchWorkspace: entry.switchWorkspace }),
            ...(entry.createWorkspace === undefined
              ? {}
              : { createWorkspace: entry.createWorkspace }),
            ...(entry.deliveryAvailable === undefined
              ? {}
              : { deliveryAvailable: entry.deliveryAvailable }),
            ...(entry.modelFixed === undefined ? {} : { modelFixed: entry.modelFixed }),
            ...(entry.fixedModel === undefined ? {} : { fixedModel: entry.fixedModel }),
            ...(entry.fixedWorkspace === undefined ? {} : { fixedWorkspace: entry.fixedWorkspace }),
            ...(entry.previous === undefined ? {} : { previous: entry.previous }),
            ...(entry.review === undefined ? {} : { review: entry.review }),
            ...(entry.agency === undefined ? {} : { agency: entry.agency }),
            ...(entry.agencyOn === undefined ? {} : { agencyOn: entry.agencyOn }),
          })
        }
        return { requests }
      }
      case 'workspaces': {
        const entry = entryFor()
        if (entry?.loaders?.workspaces === undefined)
          return { ok: false, message: '当前交接没有可切换的工作区。' }
        return { ok: true, workspaces: await entry.loaders.workspaces() }
      }
      case 'create': {
        const entry = entryFor()
        if (entry?.loaders?.createWorkspace === undefined)
          return { ok: false, message: '当前交接不提供新建工作区。' }
        const path = payload.path
        if (typeof path !== 'string' || path.length === 0)
          return { ok: false, message: 'missing path' }
        const create = await entry.loaders.createWorkspace(path)
        return create === undefined ? { ok: true } : { ok: true, create }
      }
      case 'sessions': {
        const entry = entryFor()
        if (entry?.loaders?.sessions === undefined)
          return { ok: false, message: '宿主没有可用的会话列表，无法投递到已有会话。' }
        const sessions = await entry.loaders.sessions()
        if (sessions === undefined)
          return { ok: false, message: '宿主没有可用的会话列表，无法投递到已有会话。' }
        return { ok: true, sessions }
      }
      case 'models': {
        const entry = entryFor()
        if (entry?.loaders?.models === undefined)
          return { ok: false, message: '当前交接没有模型目录。' }
        const models = await entry.loaders.models()
        if (models === undefined) return { ok: false, message: '模型目录加载失败' }
        return { ok: true, ...models }
      }
      case 'choose': {
        const id = payload.requestId
        if (typeof id !== 'string') return { ok: false, message: 'missing requestId' }
        const entry = pending.get(id)
        const wantsDelivery = isRecord(payload.choice) && payload.choice.mode === 'session'
        const delivery =
          wantsDelivery &&
          entry?.deliveryAvailable === true &&
          entry.loaders?.sessions !== undefined
            ? { sessions: (await entry.loaders.sessions()) ?? [] }
            : undefined
        const parsed = parseChoice(
          payload.choice,
          entry?.review?.defaultRounds,
          entry?.preset,
          delivery,
        )
        if (parsed === undefined) return { ok: false, message: 'invalid choice' }
        const settled = settlePending(id, {
          kind: 'choice',
          ...(parsed.choice === undefined ? {} : { choice: parsed.choice }),
          workspace: parsed.workspace,
          ...(parsed.preset === undefined ? {} : { preset: parsed.preset }),
          ...(parsed.review === undefined ? {} : { review: parsed.review }),
          team: parsed.team,
          goal: parsed.goal,
          ...(parsed.delivery === undefined ? {} : { delivery: parsed.delivery }),
          ...(parsed.createWorkspace === undefined
            ? {}
            : { createWorkspace: parsed.createWorkspace }),
        })
        return settled ? { ok: true } : { ok: false, message: 'request is no longer pending' }
      }
      case 'cancel': {
        const id = payload.requestId
        if (typeof id !== 'string') return { ok: false, message: 'missing requestId' }
        const settled = settlePending(id, { kind: 'cancel' })
        return settled ? { ok: true } : { ok: false, message: 'request is no longer pending' }
      }
      default:
        return { ok: false, message: `unknown endpoint "${endpoint}"` }
    }
  }

  /** Serve one channel request: the same client-request / server-response envelope the connection RPC carriers use, on this package's own web-server prefix route. */
  const serve = async (
    svcCtx: Context,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const rejection = svcCtx.connection.requestRejection(req)
    if (rejection !== undefined) {
      res.writeHead(rejection)
      res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
      return
    }
    const respond = (status: number, body: string): void => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(body)
    }
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const endpoint = url.pathname.slice(RPC_CHANNEL.length + 1)
    if (req.method !== 'POST' || !ENDPOINT_PATTERN.test(endpoint)) {
      respond(404, '{}')
      return
    }
    if (
      (req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase() !==
      'application/json'
    ) {
      respond(415, '{}')
      return
    }
    const chunks: Buffer[] = []
    let received = 0
    for await (const chunk of req) {
      if (!Buffer.isBuffer(chunk)) {
        respond(400, '{}')
        req.destroy()
        return
      }
      received += chunk.byteLength
      if (received > MAX_BODY_BYTES) {
        respond(413, '{}')
        req.destroy()
        return
      }
      chunks.push(chunk)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      respond(400, '{}')
      return
    }
    if (
      !isRecord(parsed) ||
      parsed.type !== 'client-request' ||
      typeof parsed.rpcId !== 'string' ||
      parsed.rpcId.length === 0 ||
      parsed.method !== endpoint ||
      !isRecord(parsed.payload)
    ) {
      respond(400, '{}')
      return
    }
    const result = await handler(svcCtx, endpoint, parsed.payload)
    respond(200, JSON.stringify({ type: 'server-response', rpcId: parsed.rpcId, result }))
  }

  ctx.inject(['connection', 'webServer'], (svcCtx) => {
    svcCtx.effect(
      () =>
        svcCtx.webServer.register({
          kind: 'prefix',
          path: RPC_CHANNEL,
          handler: (req, res) => serve(svcCtx, req, res),
        }),
      `${RPC_CHANNEL} handoff channel`,
    )
  })

  return {
    clientAttached(): boolean {
      return Date.now() - lastPollAt < ATTACHED_WINDOW_MS
    },
    request(input, timeoutMs, loaders): Promise<ChoiceOutcome | undefined> {
      const id = crypto.randomUUID()
      return new Promise<ChoiceOutcome | undefined>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          ctx
            .logger(PACKAGE_NAME)
            .warn('model pick timed out; no browser answer', { requestId: id })
          resolve(undefined)
        }, timeoutMs)
        pending.set(id, {
          id,
          ...input,
          ...(loaders === undefined ? {} : { loaders }),
          settle: (outcome) => {
            clearTimeout(timer)
            resolve(outcome)
          },
        })
      })
    },
  }
}
