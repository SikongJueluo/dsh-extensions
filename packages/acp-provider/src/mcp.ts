import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import {
  fileHandleText,
  offloadedImageText,
  requestImageHandleText,
  textOnlyImageText,
  ToolCallId,
  type ContentBlock,
} from '@deepseek-ai/dsh-llm'
import type { ToolsService } from '@deepseek-ai/dsh-tools'
import { executeToolBatch, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js'
import { imageAccess, imageRequestTarget } from './media.js'
import type { AcpToolsConfig, AcpTurn, ActivePrompt } from './types.js'

type ToolTurn = Pick<AcpTurn, 'agent' | 'signal' | 'toolSet'>

interface McpSession {
  readonly servers: readonly {
    readonly type: 'http'
    readonly name: string
    readonly url: string
    readonly headers: readonly { readonly name: string; readonly value: string }[]
  }[]
  revoke(): void
}

const EMPTY_MCP_SESSION: McpSession = { servers: [], revoke() {} }
const CONFLICTS = new Set(['bash', 'read', 'write', 'edit', 'glob', 'grep', 'plugin_manager'])

function toolError(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true }
}

interface MediaSources {
  readonly attachments: AttachmentStore | undefined
  readonly supportsImage: boolean
  readonly signal: AbortSignal
}

async function toolContent(
  block: ContentBlock,
  { attachments, supportsImage, signal }: MediaSources,
): Promise<CallToolResult['content']> {
  switch (block.type) {
    case 'text':
    case 'reasoning':
      return [{ type: 'text', text: block.text }]
    case 'image': {
      const ref = block.attachment
      const access = attachments ? imageAccess(attachments, ref) : undefined
      if (block.offloaded === true) return [{ type: 'text', text: offloadedImageText(ref, access) }]
      if (!attachments || !supportsImage) return [{ type: 'text', text: textOnlyImageText(ref) }]
      const version = await attachments.readImageRequest(ref, imageRequestTarget(ref), signal)
      return [
        { type: 'text', text: requestImageHandleText(ref, version, access) },
        {
          type: 'image',
          data: Buffer.from(version.data).toString('base64'),
          mimeType: version.mediaType,
        },
      ]
    }
    case 'file': {
      const ref = block.attachment
      const hostPath = attachments?.fileHostPath(ref)
      if (hostPath === undefined) return [{ type: 'text', text: fileHandleText(ref, undefined) }]
      return [
        { type: 'resource_link', uri: pathToFileURL(hostPath).href, name: ref.name },
        { type: 'text', text: fileHandleText(ref, hostPath) },
      ]
    }
    case 'tool-call':
    case 'tool-addition':
    case 'tool-removal':
      return []
  }
  return []
}

class McpGeneration {
  private readonly sessions = new Map<
    string,
    (req: IncomingMessage, res: ServerResponse) => Promise<void>
  >()
  private readonly listener = createServer((req, res) => {
    void this.handleRequest(req, res).catch((error: unknown) => {
      this.report(error)
      if (res.headersSent) res.destroy()
      else res.writeHead(500).end()
    })
  })
  private endpoint?: Promise<string>
  private stopped = false

  constructor(
    private readonly ctx: Context,
    private readonly config: AcpToolsConfig,
    private readonly readPipeline: () => ToolExecutionPipeline | undefined,
    private readonly attachments: () => AttachmentStore | undefined,
    private readonly supportsImage: () => boolean,
  ) {}

  async open(turn: ToolTurn, activePrompt: () => ActivePrompt | undefined): Promise<McpSession> {
    const tools = this.ctx.get('tools')
    if (this.config.enabled === false || !tools) return EMPTY_MCP_SESSION
    const initialTools = this.schemas(tools, turn)
    if (initialTools.length === 0) return EMPTY_MCP_SESSION
    const estimate = Math.ceil(JSON.stringify(initialTools).length / 4)
    const threshold = this.config.warnTokenThreshold ?? 16_000
    if (estimate > threshold) {
      this.ctx
        .logger('dsh-acp-provider')
        .warn(
          `MCP tool schemas estimate ${estimate} tokens; configured warning threshold is ${threshold}`,
        )
    }
    const url = await (this.endpoint ??= this.listen())
    if (this.stopped) throw new Error('ACP MCP process generation is stopped')
    const bearer = `Bearer ${randomBytes(32).toString('base64url')}`
    const responses = new Set<ServerResponse>()
    const revoke = () => {
      this.sessions.delete(bearer)
      for (const response of responses) response.destroy()
    }
    this.sessions.set(bearer, async (req, res) => {
      const prompt = activePrompt()
      const { server } = new McpServer(
        { name: this.config.serverName ?? 'dsh', version: '1.0.0' },
        { capabilities: { tools: {} } },
      )
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      })
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: prompt ? this.schemas(tools, prompt.turn) : initialTools,
      }))
      server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
        if (!prompt || prompt.turn.signal.aborted) {
          return toolError('ACP MCP tool requires an active prompt')
        }
        const result = prompt.toolsSettled.then(() => {
          if (prompt.turn.signal.aborted || !this.sessions.has(bearer)) {
            return toolError('ACP MCP tool requires an active prompt')
          }
          if (!this.allows(params.name)) return toolError(`MCP tool is not exposed: ${params.name}`)
          return this.call(prompt.turn, params.name, params.arguments)
        })
        prompt.toolsSettled = result.then(
          () => undefined,
          () => undefined,
        )
        return result
      })
      responses.add(res)
      res.once('close', () => {
        responses.delete(res)
        void server.close().catch((error: unknown) => this.report(error))
      })
      await server.connect(transport)
      await transport.handleRequest(req, res)
    })
    return {
      servers: [
        {
          type: 'http',
          name: this.config.serverName ?? 'dsh',
          url,
          headers: [{ name: 'Authorization', value: bearer }],
        },
      ],
      revoke,
    }
  }

  revokeAll(): void {
    if (this.stopped) return
    this.stopped = true
    this.sessions.clear()
    this.listener.closeAllConnections()
  }

  async dispose(): Promise<void> {
    this.revokeAll()
    await this.endpoint?.catch(() => undefined)
    if (!this.listener.listening) return
    await new Promise<void>((resolve, reject) => {
      this.listener.close((error) => {
        if (error) reject(error)
        else resolve()
      })
      this.listener.closeAllConnections()
    })
  }

  private async listen(): Promise<string> {
    const ready = once(this.listener, 'listening')
    this.listener.listen(0, '127.0.0.1')
    await ready
    this.listener.on('error', (error) => this.report(error))
    const address = this.listener.address()
    if (!address || typeof address === 'string') throw new Error('ACP MCP requires a TCP listener')
    return `http://127.0.0.1:${address.port}/mcp`
  }

  private report(error: unknown): void {
    this.ctx.logger('dsh-acp-provider').warn('MCP HTTP error: %o', error)
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.url !== '/mcp') {
      res.writeHead(404).end()
      return
    }
    const session = req.headers.authorization && this.sessions.get(req.headers.authorization)
    if (!session) {
      res.writeHead(401).end()
      return
    }
    await session(req, res)
  }

  private allows(name: string): boolean {
    return (
      !CONFLICTS.has(name) &&
      !name.startsWith('spine_') &&
      !this.config.deny?.includes(name) &&
      (this.config.allow?.includes(name) ?? true)
    )
  }

  private schemas(tools: ToolsService, { agent, toolSet }: ToolTurn) {
    return tools
      .schemas(agent, toolSet)
      .filter(
        ({ name }) => this.allows(name) && (toolSet !== undefined || tools.executable(name, agent)),
      )
      .map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters }))
  }

  private async call(
    { agent, signal, toolSet }: ToolTurn,
    name: string,
    args: Record<string, unknown> | undefined,
  ): Promise<CallToolResult> {
    const pipeline = this.readPipeline()
    if (!pipeline) return toolError('DSH tool service is unavailable')
    const { results } = await executeToolBatch(
      {
        agent,
        signal,
        toolSet,
        calls: [
          {
            type: 'tool-call',
            id: ToolCallId(randomUUID()),
            name,
            arguments: JSON.stringify(args ?? {}),
          },
        ],
      },
      pipeline,
      () => 1,
    )
    const result = results[0]?.result
    if (!result) throw new Error(`DSH tool batch returned no result for ${name}`)
    const media: MediaSources = {
      attachments: this.attachments(),
      supportsImage: this.supportsImage(),
      signal,
    }
    try {
      const content = await Promise.all(result.content.map((block) => toolContent(block, media)))
      return { content: content.flat(), isError: result.isError }
    } catch (error) {
      return toolError(error instanceof Error ? error.message : String(error))
    }
  }
}

export class AcpMcpBridge {
  private current?: McpGeneration
  private previous?: McpGeneration
  private pipeline?: ToolExecutionPipeline
  private readonly pipelineScope

  constructor(
    private readonly ctx: Context,
    private readonly config: AcpToolsConfig,
    private readonly attachments: () => AttachmentStore | undefined,
    private readonly supportsImage: () => boolean,
  ) {
    this.pipelineScope = ctx.inject(['tools'], (scope) => {
      this.pipeline = new ToolExecutionPipeline(scope)
      return () => {
        this.pipeline = undefined
      }
    })
  }

  generation(): McpGeneration {
    const old = this.previous
    this.previous = this.current
    this.previous?.revokeAll()
    this.current = new McpGeneration(
      this.ctx,
      this.config,
      () => this.pipeline,
      this.attachments,
      this.supportsImage,
    )
    if (old) {
      void old.dispose().catch((error: unknown) => {
        this.ctx.logger('dsh-acp-provider').warn('Could not close retired MCP listener: %o', error)
      })
    }
    return this.current
  }

  async dispose(): Promise<void> {
    await Promise.all([
      this.current?.dispose(),
      this.previous?.dispose(),
      this.pipelineScope.dispose(),
    ])
  }
}
