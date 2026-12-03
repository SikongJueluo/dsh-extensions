import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { LlmError } from '@deepseek-ai/dsh-llm'

const CONTROL_TIMEOUT_MS = 60_000

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  timer?: NodeJS.Timeout
}

function rejectPermission(params: unknown) {
  const options: unknown[] = isRecord(params) && Array.isArray(params.options) ? params.options : []
  for (const option of options) {
    if (isRecord(option) && option.kind === 'reject_once' && typeof option.optionId === 'string') {
      return { outcome: { outcome: 'selected', optionId: option.optionId } }
    }
  }
  return { outcome: { outcome: 'cancelled' } }
}

export class AcpClient {
  private readonly child
  private readonly pending = new Map<number, Pending>()
  private sequence = 0
  private failure?: Error
  readonly closed: Promise<void>

  constructor(
    command: string,
    args: readonly string[],
    onUpdate: (id: string, update: unknown) => void,
  ) {
    this.child = spawn(command, [...args], { stdio: ['pipe', 'pipe', 'ignore'] })
    this.closed = new Promise((resolve) => {
      this.child.once('close', (code, signal) => {
        this.invalidate(
          new LlmError(`ACP process stopped (${signal ?? String(code)})`, 'TRANSPORT'),
        )
        resolve()
      })
    })
    const failed = (cause: Error): void => {
      this.stop(new LlmError(`ACP transport failed: ${cause.message}`, 'TRANSPORT', { cause }))
    }
    this.child.once('error', failed)
    this.child.stdin.on('error', failed)
    this.child.stdout.on('error', failed)
    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity })
    lines.on('error', failed)
    lines.on('line', (line) => {
      if (this.failure !== undefined) return
      try {
        const message: unknown = JSON.parse(line)
        this.receive(message, onUpdate)
      } catch (cause) {
        this.stop(
          new LlmError(`Invalid ACP message: ${String(cause)}`, 'MALFORMED_RESPONSE', { cause }),
        )
      }
    })
    lines.once('close', () => this.stop(new LlmError('ACP stdout ended', 'TRANSPORT')))
  }

  get stopped(): boolean {
    return this.failure !== undefined
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.failure !== undefined) return Promise.reject(this.failure)
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timer =
        method === 'session/prompt'
          ? undefined
          : setTimeout(() => {
              this.stop(new LlmError(`ACP ${method} timed out`, 'TIMEOUT'))
            }, CONTROL_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })
      this.send({ id, method, params })
    })
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (!this.stopped) this.send({ method, params })
  }

  stop(error = new LlmError('ACP process closed', 'TRANSPORT')): void {
    if (this.stopped) return
    this.invalidate(error)
    this.child.kill('SIGTERM')
    const timer = setTimeout(() => {
      this.child.kill('SIGKILL')
    }, 1_000)
    timer.unref()
    this.child.once('close', () => clearTimeout(timer))
  }

  private send(message: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }

  private invalidate(error: Error): void {
    this.failure ??= error
    for (const item of this.pending.values()) {
      clearTimeout(item.timer)
      item.reject(this.failure)
    }
    this.pending.clear()
  }

  private receive(message: unknown, onUpdate: (id: string, update: unknown) => void): void {
    if (!isRecord(message) || message.jsonrpc !== '2.0') throw new Error('Expected JSON-RPC 2.0')
    if (typeof message.method === 'string') {
      if (typeof message.id === 'string' || typeof message.id === 'number') {
        const reply =
          message.method === 'session/request_permission'
            ? { result: rejectPermission(message.params) }
            : { error: { code: -32601, message: 'Method not supported' } }
        this.send({ id: message.id, ...reply })
      } else if (
        message.method === 'session/update' &&
        isRecord(message.params) &&
        typeof message.params.sessionId === 'string'
      ) {
        onUpdate(message.params.sessionId, message.params.update)
      }
      return
    }
    if (typeof message.id !== 'number') throw new TypeError('Unexpected response id')
    const pending = this.pending.get(message.id)
    if (!pending) throw new Error(`Unknown response id ${message.id}`)
    if (
      !('result' in message) &&
      !(isRecord(message.error) && typeof message.error.message === 'string')
    ) {
      throw new Error('Response missing result or error')
    }
    this.pending.delete(message.id)
    clearTimeout(pending.timer)
    if (isRecord(message.error)) {
      pending.reject(
        new LlmError(`ACP request failed: ${String(message.error.message)}`, 'INVALID_REQUEST'),
      )
    } else {
      pending.resolve(message.result)
    }
  }
}
