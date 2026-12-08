#!/usr/bin/env node
/**
 * Query this machine's stored DSH sessions without writing throwaway scripts.
 * Sessions live at `$DSH_HOME/sessions/<project>/<session>/session.v4.jsonl.zstd`.
 * @module scripts/session-log
 */
import { createReadStream } from 'node:fs'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { createInterface } from 'node:readline'
import { createZstdDecompress } from 'node:zlib'

const USAGE = `usage: node scripts/session-log.mjs [options]

  --project <substr>   project directory name contains this (repeatable)
  --session <substr>   session directory name contains this (repeatable)
  --type <event>       event type equals this (repeatable)
  --match <regex>      raw JSON line matches this regular expression
  --since <time>       ISO timestamp or relative window such as 30m, 12h, 3d
  --until <time>       same forms as --since
  --recent <days>      only sessions modified within this many days (default 7)
  --limit <n>          stop after this many matching events (default 200)
  --quiet              print the event line only, without the session header
  --help               print this text`

function parseArgs(argv) {
  const options = {
    projects: [],
    sessions: [],
    types: [],
    match: undefined,
    since: undefined,
    until: undefined,
    recentDays: 7,
    limit: 200,
    quiet: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (next === undefined) throw new TypeError(`${flag} expects a value`)
      index += 1
      return next
    }
    switch (flag) {
      case '--project':
        options.projects.push(value())
        break
      case '--session':
        options.sessions.push(value())
        break
      case '--type':
        options.types.push(value())
        break
      case '--match':
        options.match = new RegExp(value(), 'u')
        break
      case '--since':
        options.since = parseTime(value(), Date.now())
        break
      case '--until':
        options.until = parseTime(value(), Date.now())
        break
      case '--recent':
        options.recentDays = Number(value())
        break
      case '--limit':
        options.limit = Number(value())
        break
      case '--quiet':
        options.quiet = true
        break
      case '--help':
      case '-h':
        console.log(USAGE)
        process.exit(0)
        break
      default:
        throw new Error(`unknown option ${flag}\n\n${USAGE}`)
    }
  }
  return options
}

function parseTime(text, now) {
  const window = /^(\d+)([mhd])$/u.exec(text)
  if (window !== null) {
    const amount = Number(window[1])
    const unit = window[2]
    const scale = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000
    return now - amount * scale
  }
  const parsed = Date.parse(text)
  if (Number.isNaN(parsed)) throw new TypeError(`cannot parse time ${JSON.stringify(text)}`)
  return parsed
}

function sessionsRoot() {
  const home = process.env.DSH_HOME?.trim()
  return join(home === undefined || home === '' ? join(homedir(), '.dsh') : home, 'sessions')
}

async function collectSessionFiles(root, recentDays) {
  const cutoff = Date.now() - recentDays * 86_400_000
  const found = []
  let projects
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch {
    return found
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const projectPath = join(root, project.name)
    let sessions
    try {
      sessions = await readdir(projectPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const file = join(projectPath, session.name, 'session.v4.jsonl.zstd')
      try {
        const info = await stat(file)
        if (info.mtimeMs < cutoff) continue
        found.push({ project: project.name, session: session.name, file, mtime: info.mtimeMs })
      } catch {
        continue
      }
    }
  }
  found.sort((left, right) => right.mtime - left.mtime)
  return found
}

function formatTime(value) {
  return new Date(value).toISOString()
}

function preview(text, max) {
  const flat = text.replaceAll('\n', ' ')
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`
}

async function scanSession(entry, options, emit) {
  const input = createReadStream(entry.file).pipe(createZstdDecompress())
  const lines = createInterface({ input, crlfDelay: Infinity })
  let header
  for await (const line of lines) {
    if (line === '') continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === 'session') {
      header = event
      continue
    }
    const time = typeof event.time === 'number' ? event.time : undefined
    if (options.since !== undefined && (time === undefined || time < options.since)) continue
    if (options.until !== undefined && (time === undefined || time > options.until)) continue
    if (options.types.length > 0 && !options.types.includes(String(event.type))) continue
    if (options.match !== undefined && !options.match.test(line)) continue
    if (emit(entry, header, event) === false) break
  }
}

function createPrinter(options) {
  let printed = 0
  return {
    count: () => printed,
    emit(entry, header, event) {
      if (!options.quiet && printed === 0) {
        console.log(
          `# ${entry.session} project=${entry.project} cwd=${String(header?.cwd)} createdAt=${formatTime(header?.createdAt ?? 0)}`,
        )
      }
      console.log(
        [
          entry.session,
          String(event.seq),
          formatTime(event.time ?? 0),
          String(event.type),
          preview(JSON.stringify(event.data ?? {}), 240),
        ].join('\t'),
      )
      printed += 1
      return printed < options.limit
    },
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const root = sessionsRoot()
  await mkdir(root, { recursive: true })
  const files = await collectSessionFiles(root, options.recentDays)
  const wanted = files.filter((entry) => {
    if (
      options.projects.length > 0 &&
      !options.projects.some((part) => entry.project.includes(part))
    )
      return false
    if (
      options.sessions.length > 0 &&
      !options.sessions.some((part) => entry.session.includes(part))
    )
      return false
    return true
  })
  const printer = createPrinter(options)
  for (const entry of wanted) {
    await scanSession(entry, options, printer.emit)
    if (printer.count() >= options.limit) break
  }
  if (printer.count() === 0) {
    console.error(`no matching events under ${relative(process.cwd(), root) || root}`)
  } else if (printer.count() >= options.limit) {
    console.error(`stopped at --limit ${options.limit}`)
  }
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
