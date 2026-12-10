#!/usr/bin/env node
/** @module scripts/story-shot */

import { spawn, spawnSync } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, normalize, resolve } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const STATIC = join(ROOT, 'storybook-static')
const CHROMIUM_CANDIDATES = ['chromium', 'chromium-browser', 'google-chrome-stable']
const CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.woff2', 'font/woff2'],
])

/** Parse `--name value` pairs and one positional story id. */
function parseArgs(argv) {
  const options = {
    story: undefined,
    out: undefined,
    width: 760,
    height: 720,
    budget: 5000,
    theme: undefined,
  }
  const rest = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--out') options.out = argv[++index]
    else if (arg === '--size') {
      const [width, height] = String(argv[++index] ?? '').split('x')
      options.width = Number(width)
      options.height = Number(height)
    } else if (arg === '--budget') options.budget = Number(argv[++index])
    else if (arg === '--theme') options.theme = argv[++index]
    else if (arg === '--no-build') options.build = false
    else rest.push(arg)
  }
  options.story = rest[0]
  return options
}

function chrommiumBinary() {
  for (const name of CHROMIUM_CANDIDATES) {
    const probe = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' })
    if (probe.status === 0 && probe.stdout.trim() !== '') return probe.stdout.trim()
  }
  return undefined
}

/** Answer one static request, keeping every path inside the build directory. */
async function respond(directory, request, response) {
  const path = normalize(decodeURIComponent(String(request.url ?? '/').split('?')[0]))
  const file = join(directory, path === '/' ? 'index.html' : path)
  if (!file.startsWith(directory) || !existsSync(file)) {
    response.writeHead(404).end('not found')
    return
  }
  const info = await stat(file)
  const target = info.isDirectory() ? join(file, 'index.html') : file
  response.writeHead(200, {
    'content-type': CONTENT_TYPES.get(extname(target)) ?? 'application/octet-stream',
  })
  createReadStream(target).pipe(response)
}

/** Serve the static Storybook build so the iframe can load its bundles over http. */
function serve(directory) {
  const server = createServer((request, response) => {
    void respond(directory, request, response).catch(() => response.destroy())
  })
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => done(server))
  })
}

/** Capture the page; the server runs in this process, so the browser must be awaited, not blocked on. */
function screenshot(chromium, url, out, options, profile) {
  return new Promise((done, fail) => {
    const browser = spawn(
      chromium,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--hide-scrollbars',
        `--user-data-dir=${profile}`,
        '--force-device-scale-factor=2',
        `--window-size=${options.width},${options.height}`,
        `--virtual-time-budget=${options.budget}`,
        `--screenshot=${out}`,
        url,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )
    let stderr = ''
    browser.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    browser.on('error', fail)
    browser.on('close', (code) => {
      if (existsSync(out)) {
        done()
        return
      }
      fail(new Error(`chromium wrote no screenshot (exit ${String(code)}): ${stderr.trim()}`))
    })
  })
}

/** Storybook's static build carries the story index; a fresh build keeps stories and screenshots in step. */
async function ensureBuild(rebuild) {
  if (!rebuild && existsSync(join(STATIC, 'index.json'))) return
  console.log('story-shot: building storybook-static')
  const built = spawnSync('pnpm', ['run', 'build:storybook'], { cwd: ROOT, stdio: 'inherit' })
  if (built.status !== 0) throw new Error('storybook build failed')
}

/** Fail early on a story id the build does not contain, instead of screenshotting an error page. */
async function assertStory(story) {
  const index = JSON.parse(await readFile(join(STATIC, 'index.json'), 'utf8'))
  const entries = index.entries ?? {}
  const match = Object.entries(entries).find(
    ([id, entry]) => id === story || entry.id === story || entry.name === story,
  )
  if (match !== undefined) return match[0]
  const near = Object.keys(entries)
    .filter((id) => id.includes('handoff') || id.includes(story.split('--')[0]))
    .slice(0, 8)
  throw new Error(`unknown story "${story}"; maybe: ${near.join(', ') || '(none)'}`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.story === undefined) {
    console.error(
      'usage: pnpm shot <story-id> [--out path.png] [--size 760x720] [--theme light] [--no-build]',
    )
    process.exit(2)
  }
  const chromium = chrommiumBinary()
  if (chromium === undefined)
    throw new Error('no chromium binary found; install chromium or set PATH')
  await ensureBuild(options.build)
  const story = await assertStory(options.story)
  const shots = join(ROOT, '.tmp', 'shots')
  const out = resolve(options.out ?? join(shots, `${story}.png`))
  await mkdir(join(out, '..'), { recursive: true })

  const server = await serve(STATIC)
  const { port } = server.address()
  const theme = options.theme === undefined ? '' : `&globals=theme:${options.theme}`
  const url = `http://127.0.0.1:${port}/iframe.html?id=${encodeURIComponent(story)}${theme}`
  const profile = join(scratch, 'story-shot-profile')
  try {
    await screenshot(chromium, url, out, options, profile)
  } finally {
    server.close()
  }
  console.log(out)
}

await main()
