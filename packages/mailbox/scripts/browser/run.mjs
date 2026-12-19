import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import { build } from 'vite'

const work = await mkdtemp(join(tmpdir(), 'mailbox-ui-'))
const outDir = join(work, 'dist')

async function verify(size, touch) {
  const url = pathToFileURL(join(outDir, 'index.html'))
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--allow-file-access-from-files',
    '--no-first-run',
    `--user-data-dir=${join(work, size)}`,
    `--window-size=${size}`,
    '--virtual-time-budget=8000',
    '--dump-dom',
  ]
  if (touch) {
    args.push('--touch-events=enabled')
    url.searchParams.set('touch', '1')
  }
  args.push(url.href)
  const browser = spawn(process.env.CHROMIUM_PATH ?? 'chromium', args, { timeout: 30000 })
  let dom = ''
  let diagnostics = ''
  browser.stdout.on('data', (chunk) => {
    dom += String(chunk)
  })
  browser.stderr.on('data', (chunk) => {
    diagnostics += String(chunk)
  })
  const code = await new Promise((resolve, reject) => {
    browser.once('error', reject)
    browser.once('close', resolve)
  })
  if (code !== 0 || !dom.includes('data-check="passed"')) {
    throw new Error(`${size}: ${dom.slice(0, 1500)} ${diagnostics.slice(-800)}`)
  }
  console.log(`Mailbox: ${size} passed`)
}

try {
  await build({
    root: import.meta.dirname,
    configFile: false,
    logLevel: 'error',
    base: './',
    plugins: [tailwindcss()],
    esbuild: { jsx: 'automatic' },
    build: { outDir },
  })
  await verify('1120,780', false)
  await verify('360,640', true)
} finally {
  await rm(work, { recursive: true, force: true })
}
