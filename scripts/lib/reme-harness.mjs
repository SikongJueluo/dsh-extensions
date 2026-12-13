/** @module scripts/lib/reme-harness */

import { spawn } from 'node:child_process'
import { copyFile, mkdtemp, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const SECRETS = `/run/user/${String(process.getuid?.() ?? 0)}/dsh-secrets/env`
const PROXY_BYPASS = 'localhost,127.0.0.1,::1'

/** Environment for a headless run: dsh secrets plus the proxy bypass httpx and fetch need. */
async function secretsEnv() {
  const env = { ...process.env }
  if (!existsSync(SECRETS)) return env
  const lines = await readFile(SECRETS, 'utf8')
  for (const line of lines.split('\n')) {
    const at = line.indexOf('=')
    if (at > 0) env[line.slice(0, at)] = line.slice(at + 1)
  }
  return env
}

/** Throwaway DSH home with the real provider registry but its own sessions. */
export async function testHome() {
  const home = await mkdtemp(join(tmpdir(), 'reme-accept-'))
  const shipped = join(homedir(), '.dsh', 'more-providers.yaml')
  if (existsSync(shipped)) await copyFile(shipped, join(home, 'more-providers.yaml'))
  return home
}

/** Run one headless turn with a plugin patch applied, capturing the two streams separately. */
export async function runHeadless(options) {
  const env = {
    ...(await secretsEnv()),
    DSH_HOME: options.home,
    no_proxy: PROXY_BYPASS,
    NO_PROXY: PROXY_BYPASS,
  }
  const child = spawn('dsh', ['headless', '--patch', options.patch, options.prompt], {
    env,
    timeout: options.timeoutMs,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk)
  })
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
  })
  const code = await new Promise((resolve) => {
    child.on('close', resolve)
  })
  return { code, stdout, stderr }
}
