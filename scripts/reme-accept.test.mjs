// @vitest-environment node
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import {
  buildRecallPrompt,
  buildWritePrompt,
  candidateRelativePath,
  cleanupProbes,
  compositionTarget,
  hasPathSpan,
  parseArgs,
  parseEndpoint,
  removeWorkspaceFile,
  requireSearchHits,
  sanitizeText,
  scanWorkspaceForMarkers,
  unitCompositionTarget,
  workspaceFileExists,
  workspacePath,
} from './reme-accept.mjs'

const SCRIPT = join(import.meta.dirname, 'reme-accept.mjs')
const digest = (eventId) => createHash('sha256').update(eventId).digest('hex').slice(0, 16)
const UNIT = `[Service]
ExecStart=/nix/store/x-node/bin/node --expose-internals /nix/store/y-compose/dsh-compose.mjs /nix/store/z-declaration/dsh-declaration.json --no-open --host 127.0.0.1 --port 3080
`

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 30_000 })
}

async function startSearchStub(responder) {
  const requests = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += String(chunk)
    })
    request.on('end', () => {
      requests.push({ url: request.url, body })
      const payload = responder(requests.length, body)
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
      response.end(JSON.stringify(payload))
    })
  })
  await new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('test search stub failed to bind')
  }
  return {
    endpoint: `http://127.0.0.1:${String(address.port)}`,
    requests,
    close: () =>
      new Promise((resolveClose) => {
        server.closeIdleConnections?.()
        server.closeAllConnections?.()
        server.close(() => {
          resolveClose()
        })
      }),
  }
}

function cleanupMarkers(tag) {
  const label = `test-${tag}`
  const tokenA = `TOKEN-A-${tag}`
  const tokenB = `TOKEN-B-${tag}`
  const stubToken = `STUB-${tag}`
  return {
    label,
    tokenA,
    tokenB,
    stubToken,
    stubPath: `digest/stub-${tag}.md`,
    answerTokens: [tokenA, tokenB, stubToken],
    artifactMarkers: [label, tokenA, tokenB, stubToken],
  }
}

function cleanupState(workspace, endpoint, markers, expectedEvents = 0) {
  return {
    workspace,
    endpoint,
    expectedEvents,
    config: { workspace, dailyDir: 'daily', metadataDir: 'metadata', timezone: 'UTC' },
    markers,
    candidatePaths: new Set(),
  }
}

async function writeProbeArtifacts(workspace, markers, eventId, token) {
  const receivedAt = new Date().toISOString()
  const evidencePath = join(
    workspace,
    'metadata',
    'formem',
    'events',
    `${eventId.replaceAll(':', '_')}.json`,
  )
  await mkdir(join(workspace, 'metadata', 'formem', 'events'), { recursive: true })
  await writeFile(
    evidencePath,
    JSON.stringify({
      schema_version: 1,
      event_id: eventId,
      received_at: receivedAt,
      request: {
        v: 1,
        session_id: eventId.split(':')[0],
        turn: 1,
        cwd: '/tmp/probe-repo',
        messages: [{ role: 'user', text: `${markers.label} ${token}` }],
      },
    }),
  )
  const candidateRel = candidateRelativePath({
    eventId,
    receivedAt,
    dailyDir: 'daily',
    timezone: 'UTC',
  })
  const candidatePath = join(workspace, candidateRel)
  await mkdir(join(workspace, candidateRel.slice(0, candidateRel.lastIndexOf('/'))), {
    recursive: true,
  })
  await writeFile(
    candidatePath,
    `---\nname: probe\nkind: episode\nworkspace: /tmp/probe-repo\n---\n\n${markers.label} ${token}\n`,
  )
  return { evidencePath, candidatePath, candidateRel }
}

describe('sanitizeText', () => {
  it('removes userinfo from URLs in free text', () => {
    assert.equal(
      sanitizeText('fetch http://user:secret@host:1/x failed'),
      'fetch http://host:1/x failed',
    )
  })

  it('leaves ordinary text alone', () => {
    assert.equal(
      sanitizeText('connect ECONNREFUSED 127.0.0.1:1'),
      'connect ECONNREFUSED 127.0.0.1:1',
    )
  })
})

describe('parseEndpoint', () => {
  it('accepts a plain http URL', () => {
    assert.equal(parseEndpoint('http://127.0.0.1:2333'), 'http://127.0.0.1:2333')
  })

  it('rejects credentials in either the user or password position', () => {
    assert.throws(() => parseEndpoint('http://user:secret@127.0.0.1:2333'), /credentials/u)
    assert.throws(() => parseEndpoint('http://user@127.0.0.1:2333'), /credentials/u)
    assert.throws(() => parseEndpoint('http://us%20er:secret@127.0.0.1:2333'), /credentials/u)
  })

  it('rejects non-http and relative values', () => {
    assert.throws(() => parseEndpoint('ftp://127.0.0.1:2333'), /absolute http/u)
    assert.throws(() => parseEndpoint('127.0.0.1:2333'), /absolute http/u)
  })
})

describe('parseArgs', () => {
  it('accepts both separated and inline values', () => {
    assert.equal(
      parseArgs(['--endpoint', 'http://127.0.0.1:2333']).endpoint,
      'http://127.0.0.1:2333',
    )
    assert.equal(parseArgs(['--endpoint=http://127.0.0.1:2333']).endpoint, 'http://127.0.0.1:2333')
  })

  it('rejects credential endpoints in both forms', () => {
    assert.throws(
      () => parseArgs(['--endpoint', 'http://user:secret@127.0.0.1:2333']),
      /credentials/u,
    )
    const inline = (() => {
      try {
        parseArgs(['--endpoint=http://user:secret@127.0.0.1:2333'])
        return ''
      } catch (error) {
        return String(error.message)
      }
    })()
    assert.match(inline, /credentials/u)
    assert.doesNotMatch(inline, /secret/u)
  })

  it('keeps rejecting the same credential endpoint across calls', () => {
    const credential = 'http://user:secret@127.0.0.1:2333'
    assert.throws(() => parseArgs(['--endpoint', credential]), /credentials/u)
    assert.throws(() => parseArgs(['--endpoint', credential]), /credentials/u)
  })

  it('requires a value for every value flag', () => {
    for (const flag of ['--endpoint', '--declaration', '--launcher']) {
      assert.throws(() => parseArgs([flag]), /requires a value/u)
    }
  })

  it('refuses to swallow a following option as a value', () => {
    for (const flag of ['--endpoint', '--declaration', '--launcher']) {
      assert.throws(() => parseArgs([flag, '--skip-llm']), /requires a value/u)
    }
    assert.throws(() => parseArgs(['--launcher', '--skip-composition']), /requires a value/u)
  })

  it('does not echo an unknown argument', () => {
    const leaked = (() => {
      try {
        parseArgs(['--bogus=SECRET-VALUE'])
        return ''
      } catch (error) {
        return String(error.message)
      }
    })()
    assert.doesNotMatch(leaked, /SECRET-VALUE/u)
  })
})

describe('run markers', () => {
  it('keeps the answer out of the recall prompt', () => {
    const label = 'reme-probe-abc'
    const prompt = buildRecallPrompt(label)
    assert.match(prompt, /reme-probe-abc/u)
    assert.doesNotMatch(prompt, /TOKEN/u)
    assert.match(buildWritePrompt(label, 'REME-TOKEN-A-1'), /REME-TOKEN-A-1/u)
  })

  it('starts its own isolated service unless --endpoint is given', () => {
    const defaults = parseArgs([])
    assert.equal(defaults.endpoint, undefined)
    assert.equal(defaults.skipLlm, false)
    assert.equal(defaults.skipComposition, false)
  })
})

describe('candidateRelativePath', () => {
  it('partitions by the local day in the configured timezone', () => {
    const eventId = 'session-probe:1'
    assert.equal(
      candidateRelativePath({
        eventId,
        receivedAt: '2026-12-14T23:30:00-05:00',
        dailyDir: 'daily',
        timezone: 'UTC',
      }),
      `daily/2026-12-15/episode-${digest(eventId)}.md`,
    )
    assert.equal(
      candidateRelativePath({
        eventId,
        receivedAt: '2026-12-14T20:00:00Z',
        dailyDir: 'daily',
        timezone: 'Asia/Shanghai',
      }),
      `daily/2026-12-15/episode-${digest(eventId)}.md`,
    )
    assert.equal(
      candidateRelativePath({
        eventId,
        receivedAt: '2026-12-14T20:00:00Z',
        dailyDir: '/custom/',
        timezone: 'UTC',
      }),
      `custom/2026-12-14/episode-${digest(eventId)}.md`,
    )
  })
})

describe('hasPathSpan', () => {
  it('requires the path followed by a line span', () => {
    const path = 'daily/2026-12-14/episode-abc.md'
    assert.equal(hasPathSpan(`- ${path}:11-20\ntext`, path), true)
    assert.equal(hasPathSpan(`- ${path}:11-20\ntext`, 'daily/2026-12-14/episode-other.md'), false)
    assert.equal(hasPathSpan(`${path} has no span`, path), false)
    assert.equal(hasPathSpan('digest/a.b+c.md:1-2', 'digest/a.b+c.md'), true)
  })
})

describe('workspace-scoped cleanup paths', () => {
  it('removes a candidate under the service workspace, not the launch directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'reme-accept-paths-'))
    const launch = join(root, 'launch')
    const workspace = join(root, 'workspace')
    const relative = 'daily/2026-12-14/episode-dup.md'
    await mkdir(join(launch, 'daily', '2026-12-14'), { recursive: true })
    await mkdir(join(workspace, 'daily', '2026-12-14'), { recursive: true })
    await writeFile(join(launch, relative), 'launch copy')
    await writeFile(join(workspace, relative), 'workspace copy')
    const previous = process.cwd()
    try {
      process.chdir(launch)
      const state = { workspace }
      assert.equal(workspacePath(state, relative), join(workspace, relative))
      assert.equal(workspaceFileExists(state, relative), true)
      assert.equal(await removeWorkspaceFile(state, relative), true)
      assert.equal(workspaceFileExists(state, relative), false)
      assert.equal(existsSync(join(launch, relative)), true)
      assert.equal(await readFile(join(launch, relative), 'utf8'), 'launch copy')
      assert.equal(await removeWorkspaceFile(state, relative), false)
    } finally {
      process.chdir(previous)
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('requireSearchHits', () => {
  const hit = { path: 'daily/x.md', text: 'probe', start_line: 1, end_line: 2 }

  it('accepts a complete search envelope', () => {
    assert.deepEqual(
      requireSearchHits({ success: true, metadata: { results: [hit] } }, 'cleanup'),
      [hit],
    )
  })

  it('rejects a success envelope without metadata.results', () => {
    for (const response of [
      { success: true },
      { success: true, metadata: {} },
      { success: true, metadata: { results: 'none' } },
    ]) {
      assert.throws(() => requireSearchHits(response, 'cleanup'), /metadata\.results/u)
    }
  })

  it('rejects unrecognisable hits', () => {
    assert.throws(
      () => requireSearchHits({ success: true, metadata: { results: ['bad'] } }, 'cleanup'),
      /hit 0/u,
    )
    assert.throws(
      () => requireSearchHits({ success: true, metadata: { results: [{ text: 'x' }] } }, 'cleanup'),
      /no path/u,
    )
    assert.throws(
      () =>
        requireSearchHits(
          { success: true, metadata: { results: [{ path: 'daily/x.md' }] } },
          'cleanup',
        ),
      /no text/u,
    )
  })

  it('rejects a failed search envelope', () => {
    assert.throws(
      () => requireSearchHits({ success: false, metadata: { results: [] } }, 'cleanup'),
      /did not report success/u,
    )
  })
})

describe('scanWorkspaceForMarkers', () => {
  it('rejects a zstd snapshot it cannot decompress', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'reme-accept-scan-'))
    try {
      await writeFile(join(workspace, 'file_chunks.jsonl.zst'), 'not zstd')
      await assert.rejects(
        () => scanWorkspaceForMarkers(workspace, ['PROBE']),
        /cannot decompress/u,
      )
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('finds markers inside a decompressed snapshot', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'reme-accept-scan-'))
    const marker = 'REME-PROBE-SCAN'
    try {
      const file = join(workspace, 'file_chunks.jsonl.zst')
      await writeFile(file, zstdCompressSync(Buffer.from(`{"text":"${marker}"}\n`)))
      const found = await scanWorkspaceForMarkers(workspace, [marker])
      assert.equal(found.length, 1)
      assert.equal(found[0].path, 'file_chunks.jsonl.zst')
      await rm(file)
      assert.deepEqual(await scanWorkspaceForMarkers(workspace, [marker]), [])
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('fails on unreadable files instead of skipping them', async (context) => {
    if (process.getuid?.() === 0) {
      context.skip('root can read mode 000 files')
      return
    }
    const workspace = await mkdtemp(join(tmpdir(), 'reme-accept-scan-'))
    const file = join(workspace, 'locked.md')
    try {
      await writeFile(file, 'PROBE-SECRET')
      await chmod(file, 0o000)
      await assert.rejects(() => scanWorkspaceForMarkers(workspace, ['PROBE']), /cannot read/u)
    } finally {
      await chmod(file, 0o644).catch(() => undefined)
      await rm(workspace, { recursive: true, force: true })
    }
  })
})

describe('cleanupProbes', () => {
  it('deletes only the workspace candidate when launch and service directories share a name', async () => {
    const root = await mkdtemp(join(tmpdir(), 'reme-accept-cleanup-'))
    const launch = join(root, 'launch')
    const workspace = join(root, 'workspace')
    const relative = 'daily/2026-12-14/episode-dup.md'
    const markers = cleanupMarkers('paths')
    await mkdir(join(launch, 'daily', '2026-12-14'), { recursive: true })
    await mkdir(join(workspace, 'daily', '2026-12-14'), { recursive: true })
    const content = `---\nkind: episode\n---\n\n${markers.label} ${markers.tokenA}\n`
    await writeFile(join(launch, relative), content)
    await writeFile(join(workspace, relative), content)
    const stub = await startSearchStub(() => ({ success: true, metadata: { results: [] } }))
    const previous = process.cwd()
    try {
      process.chdir(launch)
      const state = cleanupState(workspace, stub.endpoint, markers)
      state.candidatePaths.add(relative)
      await cleanupProbes(state)
      assert.equal(existsSync(join(workspace, relative)), false)
      assert.equal(existsSync(join(launch, relative)), true)
      assert.equal(await readFile(join(launch, relative), 'utf8'), content)
      assert.equal(state.cleanup.removedCandidates, 1)
    } finally {
      process.chdir(previous)
      await stub.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('removes late evidence that arrives after index verification starts', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'reme-accept-cleanup-'))
    const markers = cleanupMarkers('late')
    let lateWritten = false
    const stub = await startSearchStub(() => {
      if (lateWritten) return { success: true, metadata: { results: [] } }
      return {
        success: true,
        metadata: {
          results: [
            {
              path: 'daily/2026-12-14/episode-late.md',
              text: markers.label,
              start_line: 1,
              end_line: 1,
            },
          ],
        },
      }
    })
    const early = await writeProbeArtifacts(workspace, markers, 'early-session:1', markers.tokenA)
    const latePromise = new Promise((resolveLate, rejectLate) => {
      setTimeout(() => {
        writeProbeArtifacts(workspace, markers, 'late-session:1', markers.tokenB)
          .then((late) => {
            lateWritten = true
            resolveLate(late)
            return late
          })
          .catch(rejectLate)
      }, 500)
    })
    try {
      const state = cleanupState(workspace, stub.endpoint, markers, 1)
      await cleanupProbes(state)
      const late = await latePromise
      assert.equal(state.cleanup.observed, 2)
      assert.deepEqual(
        new Set(state.cleanup.removedEventIds),
        new Set(['early-session:1', 'late-session:1']),
      )
      assert.equal(existsSync(early.evidencePath), false)
      assert.equal(existsSync(early.candidatePath), false)
      assert.equal(existsSync(late.evidencePath), false)
      assert.equal(existsSync(late.candidatePath), false)
      assert.equal(state.cleanup.diskResiduals, 0)
      assert.equal(state.cleanup.indexClean, true)
    } finally {
      await latePromise.catch(() => undefined)
      await stub.close()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('fails cleanup when the index envelope omits metadata.results', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'reme-accept-cleanup-'))
    const markers = cleanupMarkers('bad-index')
    const stub = await startSearchStub(() => ({ success: true, metadata: {} }))
    try {
      const state = cleanupState(workspace, stub.endpoint, markers)
      await assert.rejects(() => cleanupProbes(state), /metadata\.results/u)
    } finally {
      await stub.close()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('fails cleanup when a zstd snapshot cannot be decompressed', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'reme-accept-cleanup-'))
    const markers = cleanupMarkers('bad-zst')
    try {
      await writeFile(join(workspace, 'file_chunks.jsonl.zst'), 'not zstd')
      const state = cleanupState(workspace, 'http://127.0.0.1:1', markers)
      await assert.rejects(() => cleanupProbes(state), /cannot decompress/u)
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })
})

describe('unitCompositionTarget', () => {
  it('reads the launcher and declaration out of the unit', () => {
    assert.deepEqual(unitCompositionTarget(UNIT), {
      launcher: '/nix/store/y-compose/dsh-compose.mjs',
      declaration: '/nix/store/z-declaration/dsh-declaration.json',
    })
  })

  it('reports a unit without the compose launcher', () => {
    assert.throws(() => unitCompositionTarget('[Service]\nExecStart=/bin/true\n'), /does not name/u)
  })
})

describe('compositionTarget', () => {
  it('requires the pair of overrides', () => {
    assert.throws(() => compositionTarget({ declaration: '/tmp/other.json' }), /both/u)
    assert.throws(() => compositionTarget({ launcher: '/tmp/other.mjs' }), /both/u)
  })

  it('uses explicit overrides when both are given', () => {
    assert.deepEqual(
      compositionTarget({ declaration: '/tmp/other.json', launcher: '/tmp/other.mjs' }),
      { launcher: '/tmp/other.mjs', declaration: '/tmp/other.json' },
    )
  })
})

describe('cli error output', () => {
  it('never starts a paid run when a value flag is malformed', () => {
    const result = runCli(['--launcher', '--skip-llm'])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /--launcher requires a value/u)
    assert.doesNotMatch(result.stdout, /headless|service at/u)
  })

  it('never echoes endpoint credentials', () => {
    const result = runCli(['--endpoint=http://tester:FAKE-CLI-SECRET@127.0.0.1:1'])
    assert.notEqual(result.status, 0)
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /FAKE-CLI-SECRET/u)
    assert.match(result.stderr, /credentials/u)
  })
})
