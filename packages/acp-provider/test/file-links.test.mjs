import assert from 'node:assert/strict'
import { it } from 'vitest'
import { FileLinkNormalizer } from '../src/file-links.js'

function normalize(...chunks) {
  const normalizer = new FileLinkNormalizer()
  let out = ''
  for (const chunk of chunks) out += normalizer.push(chunk)
  return out + normalizer.end()
}

it('rewrites bare and angle-bracketed file targets while keeping line anchors', () => {
  assert.equal(
    normalize('看 [adapter.ts](file:///home/u/adapter.ts#L10-L20)'),
    '看 [adapter.ts](/home/u/adapter.ts#L10-L20)',
  )
  assert.equal(normalize('[a b.md](<file:///home/u/a b.md>)'), '[a b.md](</home/u/a b.md>)')
  assert.equal(
    normalize('one [a](file:///a.md) two [b](file:///b.md) three'),
    'one [a](/a.md) two [b](/b.md) three',
  )
})

it('joins a target split at every chunk boundary without losing or duplicating text', () => {
  const source = '看 [adapter.ts](file:///home/u/adapter.ts#L10-L20) 与 [b](file:///b.md)'
  const expected = '看 [adapter.ts](/home/u/adapter.ts#L10-L20) 与 [b](/b.md)'
  for (let cut = 0; cut <= source.length; cut++) {
    assert.equal(normalize(source.slice(0, cut), source.slice(cut)), expected, `cut ${cut}`)
  }
  for (const size of [1, 2, 3, 5, 7, 11]) {
    const chunks = []
    for (let at = 0; at < source.length; at += size) chunks.push(source.slice(at, at + size))
    assert.equal(normalize(...chunks), expected, `size ${size}`)
  }
  assert.equal(normalize('[a](file:/', '//home/u/a.md)'), '[a](/home/u/a.md)')
})

it('leaves inline code spans, https links, and file URLs with a host untouched', () => {
  const source =
    '`[a](file:///home/u/a.md)` 和 ``[b](file:///b.md)`` 和 [c](https://x/y) 和 [d](file://host/a.md)'
  assert.equal(normalize(source), source)
  assert.equal(normalize('[e](file:///e.md) `[f](file:///f.md)`'), '[e](/e.md) `[f](file:///f.md)`')
})

it('leaves fenced blocks untouched for both marker styles and any info string', () => {
  const source = [
    '```markdown',
    '[a](file:///a.md)',
    '```',
    '~~~~',
    '[b](file:///b.md)',
    '~~~',
    '[c](file:///c.md)',
    '~~~~',
    '[d](file:///d.md)',
  ].join('\n')
  const expected = source.replaceAll('[d](file:///d.md)', '[d](/d.md)')
  assert.equal(normalize(source), expected)
  assert.equal(normalize(...source.split(/(?<=\n)/u)), expected)
})

it('does not close a fence on a marker run that carries trailing text', () => {
  const source = ['```', '```js', '[a](file:///a.md)', '```', '[b](file:///b.md)'].join('\n')
  assert.equal(normalize(source), source.replace('[b](file:///b.md)', '[b](/b.md)'))
})

it('requires the closing fence to be indented by at most three spaces', () => {
  const source = ['```', '    ```', '[a](file:///a.md)', '   ```', '[b](file:///b.md)'].join('\n')
  assert.equal(normalize(source), source.replace('[b](file:///b.md)', '[b](/b.md)'))
})

it('keeps an inline code span intact when a pending backtick run precedes the target', () => {
  assert.equal(normalize('`](file:///a)`'), '`](file:///a)`')
  assert.equal(normalize('`a`](file:///b)'), '`a`](/b)')
  assert.equal(normalize('`.md](file:///c)` [d](file:///d)'), '`.md](file:///c)` [d](/d)')
})

it('closes a fence on a CRLF line ending', () => {
  const source = ['```md', '[a](file:///a.md)', '```', '[b](file:///b.md)'].join('\r\n')
  assert.equal(normalize(source), source.replace('[b](file:///b.md)', '[b](/b.md)'))
})

it('streams trailing whitespace after a closing fence without unbounded buffering', () => {
  const normalizer = new FileLinkNormalizer()
  let out = normalizer.push('```\n[a](file:///a.md)\n```')
  let emitted = 0
  for (let at = 0; at < 4000; at++) {
    const chunk = normalizer.push(' '.repeat(100))
    emitted += chunk.length
    out += chunk
  }
  assert.ok(emitted > 390_000, `expected streamed whitespace, got ${emitted}`)
  out += normalizer.push('\n[b](file:///b.md)')
  out += normalizer.end()
  assert.equal(out, `\`\`\`\n[a](file:///a.md)\n\`\`\`${' '.repeat(400_000)}\n[b](/b.md)`)
})

it('protects fenced blocks nested in block quotes and list items', () => {
  const quoted = ['> ~~~', '> [a](file:///a)', '> ~~~', '[b](file:///b)'].join('\n')
  assert.equal(normalize(quoted), quoted.replace('[b](file:///b)', '[b](/b)'))
  const listed = ['- ~~~', '  [a](file:///a)', '  ~~~', '[b](file:///b)'].join('\n')
  assert.equal(normalize(listed), listed.replace('[b](file:///b)', '[b](/b)'))
  const nested = ['  - ~~~', '    [a](file:///a)', '    ~~~', '[b](file:///b)'].join('\n')
  assert.equal(normalize(nested), nested.replace('[b](file:///b)', '[b](/b)'))
  const numbered = ['1. ~~~', '   [a](file:///a)', '   ~~~', '[b](file:///b)'].join('\n')
  assert.equal(normalize(numbered), numbered.replace('[b](file:///b)', '[b](/b)'))
})

it('keeps a fence open for content and a closer indented less than the opening fence', () => {
  const source = ['   ~~~', '[a](file:///a)', '~~~', '[b](file:///b)'].join('\n')
  assert.equal(normalize(source), source.replace('[b](file:///b)', '[b](/b)'))
  const list = ['- ~~~', '  [a](file:///a)', '    ~~~', '[b](file:///b)'].join('\n')
  assert.equal(normalize(list), list.replace('[b](file:///b)', '[b](/b)'))
})

it('ends a nested fence when its container ends', () => {
  const quoted = ['> ~~~', '> [a](file:///a)', '[b](file:///b)'].join('\n')
  assert.equal(normalize(quoted), quoted.replace('[b](file:///b)', '[b](/b)'))
  const listed = ['- ~~~', '  [a](file:///a)', '[b](file:///b)'].join('\n')
  assert.equal(normalize(listed), listed.replace('[b](file:///b)', '[b](/b)'))
})

it('keeps fenced blocks of any marker length intact', () => {
  const long = '~'.repeat(33)
  const source = [long, '[a](file:///a)', '~~~', long, '[b](file:///b)'].join('\n')
  assert.equal(normalize(source), [long, '[a](file:///a)', '~~~', long, '[b](/b)'].join('\n'))
})

it('protects indented code blocks that start a block or follow a blank line', () => {
  const afterBlank = ['text', '', '    [a](file:///a)', '[b](file:///b)'].join('\n')
  assert.equal(normalize(afterBlank), afterBlank.replace('[b](file:///b)', '[b](/b)'))
  const atStart = ['    [a](file:///a)', '    [c](file:///c)', '[b](file:///b)'].join('\n')
  assert.equal(
    normalize(atStart),
    ['    [a](file:///a)', '    [c](file:///c)', '[b](/b)'].join('\n'),
  )
  const paragraph = ['para', '    [a](file:///a)'].join('\n')
  assert.equal(normalize(paragraph), ['para', '    [a](/a)'].join('\n'))
})

it('treats tab indentation and a bullet behind four spaces as code', () => {
  assert.equal(normalize('\t[a](file:///a)'), '\t[a](file:///a)')
  assert.equal(
    normalize(['\t[a](file:///a)', '[b](file:///b)'].join('\n')),
    ['\t[a](file:///a)', '[b](/b)'].join('\n'),
  )
  assert.equal(normalize('    - [a](file:///a)'), '    - [a](file:///a)')
  assert.equal(normalize('   - [a](file:///a)'), '   - [a](/a)')
  assert.equal(normalize('>     [a](file:///a)'), '>     [a](file:///a)')
})

it('normalizes links in a list paragraph that continues after a blank line', () => {
  const source = ['- item', '', '    [a](file:///a)', '[b](file:///b)'].join('\n')
  assert.equal(normalize(source), ['- item', '', '    [a](/a)', '[b](/b)'].join('\n'))
  const deep = ['- item', '', '      [a](file:///a)', '[b](file:///b)'].join('\n')
  assert.equal(normalize(deep), ['- item', '', '      [a](file:///a)', '[b](/b)'].join('\n'))
})

it('ends a quoted fence when an unquoted blank line closes the quote', () => {
  const source = ['> ~~~', '  ', '> [a](file:///a)', '> ~~~'].join('\n')
  assert.equal(normalize(source), source.replace('[a](file:///a)', '[a](/a)'))
  const kept = ['> ~~~', '> [a](file:///a)', '> ~~~', '[b](file:///b)'].join('\n')
  assert.equal(normalize(kept), kept.replace('[b](file:///b)', '[b](/b)'))
})

it('leaves tilde runs shorter than a fence as ordinary text', () => {
  assert.equal(normalize('~ note [a](file:///a)'), '~ note [a](/a)')
  assert.equal(normalize('~~strike~~ [a](file:///a)'), '~~strike~~ [a](/a)')
})

it('flushes a partial target held at the end of the stream verbatim', () => {
  assert.equal(normalize('[a](file://'), '[a](file://')
  assert.equal(normalize('[a](file:'), '[a](file:')
  assert.equal(normalize('[a]('), '[a](')
  assert.equal(normalize('plain text'), 'plain text')
})
