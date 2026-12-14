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

/** Throwaway DSH home; an optional parent directory keeps it inside a caller's run root. */
export async function testHome(parent) {
  const home = await mkdtemp(
    parent === undefined ? join(tmpdir(), 'reme-accept-') : join(parent, 'dsh-home-'),
  )
  const shipped = join(homedir(), '.dsh', 'more-providers.yaml')
  if (existsSync(shipped)) await copyFile(shipped, join(home, 'more-providers.yaml'))
  return home
}

/** Kill a detached child and its process group; false when it already exited. */
function killTree(child) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return false
  try {
    if (process.platform === 'win32') child.kill('SIGKILL')
    else process.kill(-child.pid, 'SIGKILL')
    return true
  } catch {
    return false
  }
}

/** Run one headless turn with a plugin patch applied, in `cwd`, capturing the two streams. */
export async function runHeadless(options) {
  const env = {
    ...(await secretsEnv()),
    DSH_HOME: options.home,
    no_proxy: PROXY_BYPASS,
    NO_PROXY: PROXY_BYPASS,
  }
  const child = spawn('dsh', ['headless', '--patch', options.patch, options.prompt], {
    cwd: options.cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  let stdout = ''
  let stderr = ''
  let timedOut = false
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk)
  })
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
  })
  const timer =
    options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true
          killTree(child)
        }, options.timeoutMs)
  const code = await new Promise((resolve) => {
    child.on('close', (exit) => resolve(exit))
    child.on('error', () => resolve(1))
  })
  if (timer !== undefined) clearTimeout(timer)
  return { code, stdout, stderr, timedOut }
}
