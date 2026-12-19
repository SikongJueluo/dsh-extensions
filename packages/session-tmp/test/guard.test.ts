// @vitest-environment node
/**
 * Behavior contracts of the file-tool /tmp refusal: which calls it denies, which it leaves alone, and the
 * path it points the model at.
 * @module dsh-session-tmp/guard.test
 */
import { describe, expect, it } from 'vitest'
import type { ScratchCall, ScratchGuardContext } from '../src/index.js'
import { scratchWriteDenial } from '../src/index.js'

const SCRATCH = '/home/user/.dsh/scratch/session-0123456789ab'

function context(overrides: Partial<ScratchGuardContext> = {}): ScratchGuardContext {
  return {
    active: () => true,
    hostTmp: '/tmp',
    scratchDir: () => SCRATCH,
    cwd: () => '/ws',
    ...overrides,
  }
}

function call(name: string, args: unknown): ScratchCall {
  return { name, arguments: args, session: undefined }
}

describe('scratchWriteDenial', () => {
  it('denies a write under /tmp and names both paths in the reason', () => {
    const denial = scratchWriteDenial(call('write', { file_path: '/tmp/probe.txt' }), context())
    expect(denial?.reason).toContain('/tmp/probe.txt')
    expect(denial?.reason).toContain(SCRATCH)
    expect(denial?.info.code).toBe('SESSION_TMP_USE_DSH_SCRATCH')
    expect(denial?.info.name).toBe('session-tmp')
  })

  it('denies an edit under /tmp', () => {
    const denial = scratchWriteDenial(
      call('edit', { file_path: '/tmp/probe.txt', old_string: 'a', new_string: 'b' }),
      context(),
    )
    expect(denial).toBeDefined()
  })

  it('denies a patch that touches /tmp and accepts one that does not', () => {
    const dirty = '*** Begin Patch\n*** Add File: /tmp/added.txt\n+body\n*** End Patch'
    expect(scratchWriteDenial(call('apply_patch', { input: dirty }), context())).toBeDefined()
    const clean = '*** Begin Patch\n*** Add File: notes/added.txt\n+body\n*** End Patch'
    expect(scratchWriteDenial(call('apply_patch', { input: clean }), context())).toBeUndefined()
  })

  it('denies str_replace_editor mutations but leaves its view command alone', () => {
    expect(
      scratchWriteDenial(
        call('str_replace_editor', { command: 'create', path: '/tmp/a.ts' }),
        context(),
      ),
    ).toBeDefined()
    expect(
      scratchWriteDenial(
        call('str_replace_editor', { command: 'view', path: '/tmp/a.ts' }),
        context(),
      ),
    ).toBeUndefined()
  })

  it('denies the /tmp directory itself', () => {
    expect(scratchWriteDenial(call('write', { file_path: '/tmp' }), context())).toBeDefined()
  })

  it('allows a write under the session scratch directory', () => {
    const target = `${SCRATCH}/notes.md`
    expect(scratchWriteDenial(call('write', { file_path: target }), context())).toBeUndefined()
  })

  it('still allows the scratch directory when the root itself sits under /tmp', () => {
    const legacy = '/tmp/dsh-scratch/session-0123456789ab'
    const rootUnderTmp = context({ scratchDir: () => legacy })
    expect(
      scratchWriteDenial(call('write', { file_path: `${legacy}/notes.md` }), rootUnderTmp),
    ).toBeUndefined()
    expect(
      scratchWriteDenial(call('write', { file_path: '/tmp/elsewhere.md' }), rootUnderTmp),
    ).toBeDefined()
  })

  it('allows writes outside /tmp', () => {
    expect(
      scratchWriteDenial(call('write', { file_path: '/ws/notes.md' }), context()),
    ).toBeUndefined()
    expect(
      scratchWriteDenial(call('write', { file_path: '/tmpfoo/notes.md' }), context()),
    ).toBeUndefined()
  })

  it('resolves relative arguments against the session cwd', () => {
    const denial = scratchWriteDenial(call('write', { file_path: '../../tmp/notes.md' }), context())
    expect(denial).toBeDefined()
    expect(scratchWriteDenial(call('write', { file_path: 'notes.md' }), context())).toBeUndefined()
  })

  it('leaves reads and unrelated tools alone', () => {
    for (const name of ['read', 'glob', 'grep', 'bash', 'present']) {
      expect(
        scratchWriteDenial(call(name, { file_path: '/tmp/probe.txt' }), context()),
      ).toBeUndefined()
    }
  })

  it('leaves the call alone when the scratch mount is not in effect', () => {
    const inactive = context({ active: () => false })
    expect(
      scratchWriteDenial(call('write', { file_path: '/tmp/probe.txt' }), inactive),
    ).toBeUndefined()
  })

  it('leaves the call alone when the session has no scratch directory', () => {
    const missing = context({ scratchDir: () => undefined })
    expect(
      scratchWriteDenial(call('write', { file_path: '/tmp/probe.txt' }), missing),
    ).toBeUndefined()
  })

  it('ignores arguments that carry no usable path', () => {
    expect(scratchWriteDenial(call('write', {}), context())).toBeUndefined()
    expect(scratchWriteDenial(call('write', { file_path: '   ' }), context())).toBeUndefined()
    expect(scratchWriteDenial(call('write', null), context())).toBeUndefined()
  })
})
