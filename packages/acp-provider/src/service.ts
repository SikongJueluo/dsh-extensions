import type { IncomingMessage, ServerResponse } from 'node:http'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import type { ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from 'dsh-preset-kit'
import { AcpLlmAdapter } from './adapter.js'
import { approvalTargetOf } from './approval.js'
import { Config, resolveBackends, type AcpBackendStatus } from './config.js'
import { appendApprovalDecision } from './decision-records.js'
import { bindDefaultModel } from './default-model.js'
import { AcpRuntime } from './runtime.js'
import { NO_CATALOG_CACHE, openCatalogCache, openMappings, type CatalogCache } from './storage.js'
import type {
  AcpBackendSpec,
  ExternalApprovalDecision,
  ExternalCommandApprovalEvidence,
  MappingStore,
} from './types.js'

const STATUS_PATH = '/dsh-acp-provider'

function defaultModeFor(preset?: string): string {
  if (preset === 'danger-full-access') return 'auto'
  if (preset === 'workspace-write') return 'default'
  return 'plan'
}

export class AcpProviderService extends Service {
  static Config = Config
  static inject = ['llm', 'presetKit', 'agents', 'sessionProjections', 'storageDomain']
  private mappings?: MappingStore
  private catalogs: CatalogCache = NO_CATALOG_CACHE
  private statuses: AcpBackendStatus[] = []
  private readonly evidence = new WeakMap<ApprovalRequest, ExternalCommandApprovalEvidence>()

  constructor(
    ctx: Context,
    private readonly config: Config,
  ) {
    super(ctx, 'acpProvider')
  }

  protected async [Service.init](): Promise<void> {
    this.mappings = await openMappings(this.ctx)
    try {
      this.catalogs = await openCatalogCache(this.ctx)
    } catch (error) {
      this.ctx
        .logger('dsh-acp-provider')
        .warn(`ACP catalog cache unavailable, probing live instead: ${String(error)}`)
    }
    const resolved = resolveBackends(this.config)
    this.statuses = resolved.map(({ status }) => status)
    for (const { spec } of resolved) if (spec !== undefined) await this.registerBackend(spec)
    const missing = this.statuses.filter(({ status }) => status === 'skipped').map(({ id }) => id)
    if (missing.length > 0)
      this.ctx
        .logger('dsh-acp-provider')
        .info(
          `builtin ACP backends not registered, command not found on PATH: ${missing.join(', ')}`,
        )
    this.registerStatusRoute()
  }

  approvalEvidence(req: ApprovalRequest): ExternalCommandApprovalEvidence | undefined {
    return this.evidence.get(req)
  }

  /**
   * Persist the verdict an external answerer reached for one ACP approval request.
   * @param req - the approval request the answerer decided.
   * @param decision - bounded verdict payload; unknown values are dropped.
   */
  recordApprovalDecision(req: ApprovalRequest, decision: ExternalApprovalDecision): void {
    const target = approvalTargetOf(req)
    if (target === undefined) return
    appendApprovalDecision(target, decision, this.ctx.logger('dsh-acp-provider'))
  }

  private registerStatusRoute(): void {
    this.ctx.inject(['webServer'], (scope) => {
      scope.effect(
        () =>
          scope.webServer.register({
            kind: 'prefix',
            path: STATUS_PATH,
            handler: (req, res) => this.serveStatus(req, res),
          }),
        `${STATUS_PATH} status`,
      )
    })
  }

  private serveStatus(req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end()
      return
    }
    if ((req.url ?? '').split('?')[0] !== `${STATUS_PATH}/status`) {
      res.writeHead(404).end()
      return
    }
    const body = JSON.stringify({ backends: this.statuses })
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    })
    res.end(req.method === 'HEAD' ? undefined : body)
  }

  async registerBackend(spec: AcpBackendSpec): Promise<() => Promise<void>> {
    const ctx = this.ctx
    if (!spec.id.trim() || !spec.command.trim())
      throw new TypeError('ACP backend id and command must not be empty')
    if (
      spec.maxActiveSessions !== undefined &&
      (!Number.isSafeInteger(spec.maxActiveSessions) || spec.maxActiveSessions < 1)
    )
      throw new RangeError('maxActiveSessions must be a positive integer')
    if (
      spec.idleShutdownMs !== undefined &&
      (!Number.isInteger(spec.idleShutdownMs) ||
        spec.idleShutdownMs < 0 ||
        spec.idleShutdownMs > 2147483647)
    )
      throw new RangeError('idleShutdownMs must fit a non-negative timer duration')
    const mappings = this.mappings
    if (!mappings) throw new Error('ACP session storage is not ready')
    const provider = `acp-${spec.id}`
    const presetId = spec.presetId ?? provider
    const attachments = () => ctx.get('attachments') satisfies AttachmentStore | undefined
    const runtime = new AcpRuntime(spec, mappings, ctx, this.evidence, attachments, this.catalogs)
    const stepInputs = new WeakMap<Agent['session'], Map<string, UserMessage>>()
    const stepTools = new WeakMap<Agent['session'], { signal: AbortSignal; set: ResolvedToolSet }>()
    const modeFor = spec.dialect?.modeFor ?? defaultModeFor
    const readMode = (session: Agent['session']) =>
      modeFor(
        ctx.sessionProjections.snapshot(session, ['permissions']).values.permissions?.currentValue,
      )
    const adapter = new AcpLlmAdapter(
      spec,
      runtime,
      (id, signal) => {
        const agent = ctx.agents.get(id)
        if (!agent) throw new LlmError(`No live DSH session ${id}`, 'INVALID_REQUEST')
        if (ctx.presetKit.presetForAgent(agent) !== presetId)
          throw new LlmError(`Provider ${provider} requires preset ${presetId}`, 'INVALID_REQUEST')
        const { session } = agent
        const cwd = ctx.get('workingDirectory')?.get(session) ?? session.header.cwd
        if (!cwd) throw new LlmError('ACP requires a session working directory', 'INVALID_REQUEST')
        const step = stepTools.get(session)
        return {
          agent,
          cwd,
          mode: readMode(session),
          inputs: stepInputs.get(session),
          toolSet: step && step.signal === signal ? step.set : undefined,
        }
      },
      attachments,
    )
    const skillPlugin =
      spec.skills?.enabled === false
        ? []
        : [
            {
              id: 'skill-filesystem',
              name: '@deepseek-ai/dsh-skill-filesystem',
              ...(spec.skills?.customSkillDirs?.length
                ? { config: { customSkillDirs: [...spec.skills.customSkillDirs] } }
                : {}),
            },
          ]
    return ctx.effect(async function* () {
      yield () => runtime.dispose()
      yield await ctx.presetKit.definePreset({
        id: presetId,
        name: spec.displayName,
        plugins: skillPlugin,
        policy: {
          models: { allowProviders: [provider], exclusive: true },
          features: {
            writeAccessUi: false,
            handoffDefaultPreset: spec.handoffDefaultPreset ?? 'personal',
          },
        },
      })
      yield ctx.llm.registerAdapter([provider], adapter)
      yield ctx.on('system-prompt/assemble', (_assembly, context, next) => {
        const { agent, modelSelection, signal, toolSet } = context
        if (agent && modelSelection?.provider === provider && signal && toolSet) {
          stepTools.set(agent.session, { signal, set: toolSet })
        }
        return next()
      })
      yield ctx.on('session/event', (session, event) => {
        if (event.type === 'step/start') {
          const agent = ctx.agents.get(session.id)
          if (agent?.session === session && ctx.presetKit.presetForAgent(agent) === presetId)
            stepInputs.set(session, new Map())
        } else if (event.type === 'step/end' || event.type === 'turn/end') {
          stepInputs.delete(session)
          stepTools.delete(session)
        } else if (event.type === 'user/message' && event.surfaceOp === 'append') {
          const inputs = stepInputs.get(session)
          if (inputs !== undefined) inputs.set(event.data.id, event.data)
        } else if (
          event.type === 'permission/preset' ||
          event.type === 'sandbox/mode' ||
          event.type === 'approval/policy'
        ) {
          void runtime
            .setMode(session.id, () => readMode(session))
            .catch((error: unknown) => {
              ctx
                .logger('dsh-acp-provider')
                .warn(`Could not synchronize ACP mode for ${session.id}: ${String(error)}`)
            })
        }
      })
      yield bindDefaultModel(ctx, spec, runtime)
    }, `ACP backend ${spec.id}`)
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    acpProvider: AcpProviderService
  }
}
