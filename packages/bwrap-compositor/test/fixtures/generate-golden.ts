/**
 * Regenerates `golden-argv.ts` from the archived pre-compositor splice.
 * Run `node packages/bwrap-compositor/test/fixtures/generate-golden.ts` (needs `jj` and the pinned revision).
 * @module dsh-bwrap-compositor/generate-golden
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const SOURCE_REVISION = 'svulwwkzpzkm'
const SOURCE_PATH = 'packages/toolchain-access/src/bwrap.ts'
const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..')
const SCRATCH = join(REPO_ROOT, '.tmp', 'golden-generator')

/** One input combination: everything the archived splice needs except its own output. */
interface GoldenInput {
  name: string
  policy: { mode: 'workspace-write' | 'read-only'; workspaceRoot: string }
  command: string[]
  mounts: { source: string; target: string }[]
}

/** The surface the archived module exposes to this generator. */
interface ArchivedSplice {
  expectedStockProfileArgs(policy: GoldenInput['policy']): string[]
  insertGrantBinds(
    confined: readonly string[],
    original: readonly string[],
    policy: GoldenInput['policy'],
    binds: readonly { source: string; destination: string }[],
  ): string[]
}

/** One generated fixture entry. */
interface GoldenOutput extends GoldenInput {
  expectedArgv: string[]
}

const INPUTS: readonly GoldenInput[] = [
  {
    name: 'workspace-write cache and shadow mounts',
    policy: { mode: 'workspace-write', workspaceRoot: '/ws/proj' },
    command: ['cargo', 'build', '--release'],
    mounts: [
      { source: '/home/u/.cache/uv', target: '/home/u/.cache/uv' },
      { source: '/home/u/.cache/semgrep-state', target: '/home/u/.semgrep' },
    ],
  },
  {
    name: 'read-only with a caller separator',
    policy: { mode: 'read-only', workspaceRoot: '/ws/proj' },
    command: ['printf', '--', '--ro-bind', '/etc', '/etc'],
    mounts: [{ source: '/home/u/.cache/nix', target: '/home/u/.cache/nix' }],
  },
  {
    name: 'workspace-write without mounts',
    policy: { mode: 'workspace-write', workspaceRoot: '/ws/proj' },
    command: ['true'],
    mounts: [],
  },
]

const HEADER = `/**
 * Frozen gold standard for the splice layer: generated from \`${SOURCE_PATH}\` at the pinned pre-compositor
 * change-id \`${SOURCE_REVISION}\`; regenerate with \`test/fixtures/generate-golden.ts\`, never edit by hand.
 * @module dsh-bwrap-compositor/golden-argv
 */

/** One policy/command/mount combination and the argv the archived implementation produced for it. */
export interface GoldenCase {
  name: string
  policy: { mode: 'workspace-write' | 'read-only'; workspaceRoot: string }
  command: string[]
  mounts: { source: string; target: string }[]
  expectedArgv: string[]
}

export const GOLDEN_CASES: readonly GoldenCase[] = `

const source = execFileSync('jj', ['file', 'show', '-r', SOURCE_REVISION, SOURCE_PATH], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
})
mkdirSync(SCRATCH, { recursive: true })
const extracted = join(SCRATCH, 'bwrap-old.ts')
writeFileSync(extracted, source)
/**
 * Test whether a loaded module really is the archived splice.
 * @param value - the module namespace produced by a dynamic import.
 * @returns whether it exposes the two functions this generator calls.
 */
function isArchivedSplice(value: unknown): value is ArchivedSplice {
  if (typeof value !== 'object' || value === null) return false
  return (
    typeof Reflect.get(value, 'insertGrantBinds') === 'function' &&
    typeof Reflect.get(value, 'expectedStockProfileArgs') === 'function'
  )
}

const imported: unknown = await import(pathToFileURL(extracted).href)
if (!isArchivedSplice(imported)) {
  throw new Error(`the archived module at ${extracted} does not expose the splice functions`)
}
const archived = imported

const cases: GoldenOutput[] = []
for (const input of INPUTS) {
  const confined = [
    'bwrap',
    ...archived.expectedStockProfileArgs(input.policy),
    '--',
    ...input.command,
  ]
  const binds = []
  for (const mount of input.mounts) {
    binds.push({ source: mount.source, destination: mount.target })
  }
  cases.push({
    name: input.name,
    policy: input.policy,
    command: input.command,
    mounts: input.mounts,
    expectedArgv: archived.insertGrantBinds(confined, input.command, input.policy, binds),
  })
}

writeFileSync(
  join(import.meta.dirname, 'golden-argv.ts'),
  `${HEADER}${JSON.stringify(cases, null, 2)}\n`,
)
rmSync(SCRATCH, { recursive: true, force: true })
console.log(
  `golden-argv.ts regenerated from ${SOURCE_PATH} at ${SOURCE_REVISION} (${cases.length} cases)`,
)
