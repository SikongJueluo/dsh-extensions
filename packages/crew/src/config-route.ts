/**
 * Read and compare-and-swap write of the delegation policy file.
 * @module dsh-crew/config-route
 */
import { createHash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { access, lstat, readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { ConfigStore } from '@dsh-extensions/config'
import { parse, stringify } from 'yaml'
import { parseCrewPolicy } from './policy.js'
import {
  CONFIG_PATH,
  type ConfigConflictView,
  type ConfigReadOnlyReason,
  type ConfigReadView,
  type ConfigWriteView,
  type CrewPolicy,
} from './protocol.js'

const MAX_BODY_BYTES = 64 * 1024
const ERROR_TEXT_LIMIT = 500
const POLICY_HEADER = '# crew 委派路由；由 dsh-crew 设置页生成，手工编辑请保持结构。\n'

/** One policy write attempt: the committed view or the refusal the page renders. */
export type ConfigWriteOutcome =
  | { status: 200; body: ConfigWriteView }
  | { status: 400; body: { error: string } }
  | { status: 403; body: { error: 'read-only'; reason: ConfigReadOnlyReason } }
  | { status: 404; body: { error: string } }
  | { status: 409; body: ConfigConflictView }

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const single = message.replaceAll(/\s+/gu, ' ').trim()
  return single.length > ERROR_TEXT_LIMIT ? `${single.slice(0, ERROR_TEXT_LIMIT - 1)}…` : single
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function revisionOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function statOrUndefined(file: string): Promise<Stats | undefined> {
  try {
    return await lstat(file)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

async function writable(file: string): Promise<boolean> {
  try {
    await access(file, constants.W_OK)
    return true
  } catch {
    return false
  }
}

function readOnlyReason(symlink: boolean, canWrite: boolean): ConfigReadOnlyReason | undefined {
  if (symlink) return 'symlink'
  return canWrite ? undefined : 'permissions'
}

export async function readConfigView(file: string): Promise<ConfigReadView> {
  const stats = await statOrUndefined(file)
  if (stats === undefined) return { file, exists: false, writable: false }
  const symlink = stats.isSymbolicLink()
  const canWrite = symlink ? false : await writable(file)
  const reason = readOnlyReason(symlink, canWrite)
  let bytes: Buffer
  try {
    bytes = await readFile(file)
  } catch (error) {
    return {
      file,
      exists: true,
      writable: canWrite,
      ...(reason === undefined ? {} : { reason }),
      error: describe(error),
    }
  }
  const revision = revisionOf(bytes)
  let policy: CrewPolicy | undefined
  let error: string | undefined
  try {
    policy = parseCrewPolicy(parse(bytes.toString('utf8')))
  } catch (failure) {
    error = describe(failure)
  }
  if (policy === undefined) {
    return {
      file,
      exists: true,
      writable: canWrite,
      ...(reason === undefined ? {} : { reason }),
      revision,
      ...(error === undefined ? {} : { error }),
    }
  }
  return {
    file,
    exists: true,
    writable: canWrite,
    ...(reason === undefined ? {} : { reason }),
    revision,
    policy,
  }
}

function conflictView(latest: string, bytes: Buffer): ConfigConflictView {
  let policy: CrewPolicy | undefined
  try {
    policy = parseCrewPolicy(parse(bytes.toString('utf8')))
  } catch {
    policy = undefined
  }
  return { error: 'conflict', revision: latest, ...(policy === undefined ? {} : { policy }) }
}

interface FileIdentity {
  dev: number
  ino: number
}

async function identityOf(file: string): Promise<FileIdentity | undefined> {
  const stats = await statOrUndefined(file)
  return stats === undefined ? undefined : { dev: stats.dev, ino: stats.ino }
}

async function conflictOutcome(file: string): Promise<ConfigWriteOutcome> {
  try {
    const bytes = await readFile(file)
    return { status: 409, body: conflictView(revisionOf(bytes), bytes) }
  } catch (error) {
    return { status: 404, body: { error: describe(error) } }
  }
}

async function refusalForTarget(file: string): Promise<ConfigWriteOutcome | undefined> {
  const stats = await statOrUndefined(file)
  if (stats === undefined) {
    return { status: 404, body: { error: 'the configuration file does not exist' } }
  }
  if (stats.isSymbolicLink())
    return { status: 403, body: { error: 'read-only', reason: 'symlink' } }
  if (!stats.isFile() || !(await writable(file))) {
    return { status: 403, body: { error: 'read-only', reason: 'permissions' } }
  }
  return undefined
}

export async function writeConfigView(file: string, request: unknown): Promise<ConfigWriteOutcome> {
  if (
    typeof request !== 'object' ||
    request === null ||
    !('revision' in request) ||
    typeof request.revision !== 'string' ||
    !('policy' in request)
  ) {
    return { status: 400, body: { error: 'expected {"revision":"<sha256>","policy":{...}}' } }
  }
  const early = await refusalForTarget(file)
  if (early !== undefined) return early
  const revision = request.revision
  const document = request.policy
  return withFileLock(file, async (): Promise<ConfigWriteOutcome> => {
    const acquired = await refusalForTarget(file)
    if (acquired !== undefined) return acquired
    const readIdentity = await identityOf(file)
    let current: Buffer
    try {
      current = await readFile(file)
    } catch (error) {
      return { status: 404, body: { error: describe(error) } }
    }
    const latest = revisionOf(current)
    if (latest !== revision) return { status: 409, body: conflictView(latest, current) }
    let policy: CrewPolicy
    try {
      policy = parseCrewPolicy(document)
    } catch (error) {
      return { status: 400, body: { error: describe(error) } }
    }
    const final = await refusalForTarget(file)
    if (final !== undefined) return final
    const writeIdentity = await identityOf(file)
    if (
      readIdentity === undefined ||
      writeIdentity === undefined ||
      readIdentity.dev !== writeIdentity.dev ||
      readIdentity.ino !== writeIdentity.ino
    ) {
      return conflictOutcome(file)
    }
    const text = `${POLICY_HEADER}${stringify({ routes: policy.routes }, { lineWidth: 0 })}`
    await writeFileAtomic(file, text, { mode: 0o600 })
    return { status: 200, body: { revision: revisionOf(Buffer.from(text)), policy } }
  })
}

class BodyTooLargeError extends Error {}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let received = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    received += buffer.byteLength
    if (received > MAX_BODY_BYTES) throw new BodyTooLargeError()
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function rejectUnwantedMethod(res: ServerResponse, allow: string): void {
  res.writeHead(405, {
    allow,
    'content-type': 'text/plain',
    'cache-control': 'no-store',
  })
  res.end('method not allowed')
}

async function serveConfig(
  ctx: Context,
  store: ConfigStore<CrewPolicy>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const rejection = ctx.connection.requestRejection(req)
  if (rejection !== undefined) {
    res.writeHead(rejection, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
    res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
    return
  }
  if (req.method === 'GET') {
    send(res, 200, await readConfigView(store.file))
    return
  }
  if (req.method !== 'PUT') {
    rejectUnwantedMethod(res, 'GET, PUT')
    return
  }
  let text: string
  try {
    text = await readBody(req)
  } catch (error) {
    if (!(error instanceof BodyTooLargeError)) throw error
    send(res, 413, { error: 'request body is too large' })
    req.destroy()
    return
  }
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch {
    send(res, 400, { error: 'the request body is not valid JSON' })
    return
  }
  const outcome = await writeConfigView(store.file, document)
  if (outcome.status !== 200) {
    send(res, outcome.status, outcome.body)
    return
  }
  const committed = await commitConfigView(store, outcome.body)
  send(res, committed.status, committed.body)
}

/** One post-write verification: the reloaded store agrees with the bytes just committed. */
export type ConfigCommitOutcome =
  | { status: 200; body: ConfigWriteView }
  | { status: 409; body: ConfigConflictView }
  | { status: 500; body: { error: string } }

export async function commitConfigView(
  store: ConfigStore<CrewPolicy>,
  written: ConfigWriteView,
): Promise<ConfigCommitOutcome> {
  const state = await store.reload()
  if (state.value === undefined) {
    return {
      status: 500,
      body: { error: `the written policy did not load: ${state.error ?? 'unknown error'}` },
    }
  }
  if (JSON.stringify(state.value) === JSON.stringify(written.policy)) {
    return { status: 200, body: written }
  }
  const view = await readConfigView(store.file)
  return {
    status: 409,
    body: {
      error: 'conflict',
      ...(view.revision === undefined ? {} : { revision: view.revision }),
      ...(view.policy === undefined ? {} : { policy: view.policy }),
    },
  }
}

/** Serve `GET`/`PUT /dsh-crew/config` while the connection and web server services are live. */
export function registerCrewRoutes(
  ctx: Context,
  options: { store: ConfigStore<CrewPolicy> },
): void {
  ctx.inject(['connection', 'webServer'], (svcCtx) => {
    svcCtx.effect(
      () =>
        svcCtx.webServer.register({
          kind: 'exact',
          path: CONFIG_PATH,
          handler: (req, res) => serveConfig(svcCtx, options.store, req, res),
        }),
      `${CONFIG_PATH} route`,
    )
  })
}
