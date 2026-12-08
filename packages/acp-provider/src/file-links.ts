/** @module dsh-acp-provider/file-links */

const BARE_TARGET = '](file:///'
const BARE_REPLACEMENT = '](/'
const ANGLE_TARGET = '](<file:///'
const ANGLE_REPLACEMENT = '](</'
const LONGEST_TARGET = ANGLE_TARGET.length
const CONTAINER_LIMIT = 64

type ScanState = 'text' | 'inline' | 'fence' | 'indented'
type FencePhase = 'prefix' | 'markers' | 'line'

interface LineContainer {
  readonly length: number
  readonly quotes: number
  readonly listed: boolean
  readonly indent: number
  readonly leading: number
}

type TargetScan =
  | { readonly kind: 'wait' }
  | { readonly kind: 'rewrite'; readonly text: string; readonly length: number }

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9'
}

/**
 * @param input - the streamed text.
 * @param at - index of the first character after the container prefix.
 * @param limit - end of the available text.
 * @returns the list marker length, 0 for none, or `wait` when a chunk ends inside one.
 */
function listMarker(input: string, at: number, limit: number): number | 'wait' {
  const ch = input.charAt(at)
  if (ch === '-' || ch === '*' || ch === '+') {
    if (at + 1 >= limit) return 'wait'
    const next = input.charAt(at + 1)
    return next === ' ' || next === '\t' ? 1 : 0
  }
  if (!isDigit(ch)) return 0
  let index = at
  while (index < limit && index - at < 10 && isDigit(input.charAt(index))) index++
  if (index - at >= 10) return 0
  if (index === limit) return 'wait'
  const delimiter = input.charAt(index)
  if (delimiter !== '.' && delimiter !== ')') return 0
  if (index + 1 >= limit) return 'wait'
  const next = input.charAt(index + 1)
  return next === ' ' || next === '\t' ? index + 1 - at : 0
}

/**
 * Rewrites `file:///` Markdown link targets into the absolute path form DSH opens, one streamed
 * chunk at a time, and leaves fenced blocks (including block quote and list containers) and
 * inline code untouched.
 */
export class FileLinkNormalizer {
  private pending = ''
  private mode: ScanState = 'text'
  private atLineStart = true
  private atBlockStart = true
  private lineContainer: LineContainer | undefined
  private listColumn = 0
  private fenceMarker = '`'
  private fenceRun = 0
  private fenceQuotes = 0
  private fenceColumn = 0
  private fenceIndent = 0
  private fencePhase: FencePhase = 'prefix'
  private lineMarkers = 0
  private opening = false
  private nearClose = false
  private escaped = false
  private opener = 0
  private ticks = 0

  /**
   * @param text - the next slice of the streamed Markdown text.
   * @returns the normalized prefix; a possible split target stays buffered.
   */
  push(text: string): string {
    this.pending += text
    return this.drain(false)
  }

  /** @returns the last buffered text, flushed verbatim. */
  end(): string {
    const out = this.drain(true)
    const rest = this.pending
    this.pending = ''
    return out + rest
  }

  private drain(final: boolean): string {
    const input = this.pending
    const limit = input.length
    let out = ''
    let at = 0
    while (at < limit) {
      const ch = input.charAt(at)
      if (this.mode === 'fence') {
        if (this.opening) {
          if (ch === this.fenceMarker) {
            this.fenceRun++
            this.lineMarkers++
            out += ch
            at++
            continue
          }
          this.opening = false
          this.fencePhase = 'line'
        }
        if (this.fencePhase === 'prefix') {
          const container = this.containerPrefix(input, at, limit, final)
          if (container === 'wait') break
          out += input.slice(at, at + container.length)
          at += container.length
          const blank = input.charAt(at) === '\n'
          const outside =
            container.quotes < this.fenceQuotes ||
            container.length < this.fenceColumn - this.fenceIndent
          if (outside && (!blank || container.quotes < this.fenceQuotes)) {
            this.mode = 'text'
            this.atLineStart = true
            this.nearClose = false
            continue
          }
          this.lineMarkers = 0
          this.nearClose = false
          const closing =
            container.quotes === this.fenceQuotes &&
            (container.indent <= 3 || container.length === this.fenceColumn)
          this.fencePhase = closing ? 'markers' : 'line'
          continue
        }
        out += ch
        at++
        if (ch === '\n') {
          if (this.nearClose) {
            this.mode = 'text'
            this.atLineStart = true
          }
          this.fencePhase = 'prefix'
          this.lineMarkers = 0
          this.nearClose = false
          continue
        }
        if (this.fencePhase === 'markers') {
          if (ch === this.fenceMarker) {
            this.lineMarkers++
            if (this.lineMarkers >= this.fenceRun) this.nearClose = true
            continue
          }
          this.fencePhase = 'line'
          if (this.nearClose && (ch === ' ' || ch === '\t' || ch === '\r')) continue
          this.nearClose = false
          continue
        }
        if (this.nearClose && ch !== ' ' && ch !== '\t' && ch !== '\r') this.nearClose = false
        continue
      }
      if (this.mode === 'indented') {
        if (!this.atLineStart) {
          out += ch
          at++
          if (ch === '\n') this.atLineStart = true
          continue
        }
        const container = this.containerPrefix(input, at, limit, final)
        if (container === 'wait') break
        if (input.charAt(at + container.length) === '' && !final) break
        const code = container.leading >= 4 || container.indent >= 4
        if (code || input.charAt(at + container.length) === '\n') {
          out += input.slice(at, at + container.length)
          at += container.length
          this.atLineStart = false
          continue
        }
        this.mode = 'text'
        this.atLineStart = true
        continue
      }
      if (this.atLineStart && this.mode === 'text') {
        const container = this.containerPrefix(input, at, limit, final)
        if (container === 'wait') break
        const next = input.charAt(at + container.length)
        if (next === '' && !final) break
        out += input.slice(at, at + container.length)
        at += container.length
        this.atLineStart = false
        if (next === '\n') {
          this.atBlockStart = true
          continue
        }
        const depth = this.listColumn > 0 ? container.leading - this.listColumn : container.leading
        const code = depth >= 4 || (this.listColumn === 0 && container.indent >= 4)
        if (this.atBlockStart && code) {
          this.mode = 'indented'
          continue
        }
        this.atBlockStart = false
        if (container.listed) this.listColumn = container.length
        else if (container.length < this.listColumn) this.listColumn = 0
        this.lineContainer = container
        continue
      }
      if (this.lineContainer !== undefined) {
        const container = this.lineContainer
        if (ch === '`' || ch === '~') {
          let run = at
          while (run < limit && input.charAt(run) === ch) run++
          const count = run - at
          if (count >= 3) {
            if (container.listed || container.quotes > 0 || container.indent <= 3) {
              this.lineContainer = undefined
              this.mode = 'fence'
              this.fenceMarker = ch
              this.fenceRun = count
              this.fenceQuotes = container.quotes
              this.fenceColumn = container.length
              this.fenceIndent = container.indent
              this.lineMarkers = count
              this.opening = true
              this.fencePhase = 'line'
              this.nearClose = false
              out += input.slice(at, run)
              at = run
              continue
            }
          } else if (run === limit && !final) {
            break
          }
        }
        this.lineContainer = undefined
      }
      const target =
        this.mode === 'text' && this.ticks === 0 && !this.escaped && ch === ']'
          ? this.target(input, at, limit, final)
          : undefined
      if (target?.kind === 'wait') break
      if (target !== undefined) {
        out += target.text
        at += target.length
        continue
      }
      if (this.consume(ch)) {
        out += ch
        at++
      }
    }
    this.pending = input.slice(at)
    return out
  }

  private containerPrefix(
    input: string,
    at: number,
    limit: number,
    final: boolean,
  ): LineContainer | 'wait' {
    let index = at
    let quotes = 0
    let listed = false
    let indent = 0
    let leading = 0
    for (;;) {
      if (index - at >= CONTAINER_LIMIT) break
      if (index >= limit) {
        if (final) break
        return 'wait'
      }
      const ch = input.charAt(index)
      if (ch !== '>' && !listed && quotes === 0) leading = indent
      if (ch === '>') {
        quotes++
        indent = 0
        index++
        if (input.charAt(index) === ' ') index++
        continue
      }
      if (ch === ' ' || ch === '\t') {
        indent += ch === '\t' ? 4 : 1
        index++
        continue
      }
      const marker = listMarker(input, index, limit)
      if (marker === 'wait') {
        if (final) break
        return 'wait'
      }
      if (marker === 0) break
      listed = true
      indent = 0
      index += marker
      continue
    }
    return { length: index - at, quotes, listed, indent, leading }
  }

  private target(input: string, at: number, limit: number, final: boolean): TargetScan | undefined {
    if (at + 1 === limit) return final ? undefined : { kind: 'wait' }
    if (input[at + 1] !== '(') return undefined
    if (input.startsWith(BARE_TARGET, at))
      return { kind: 'rewrite', text: BARE_REPLACEMENT, length: BARE_TARGET.length }
    if (input.startsWith(ANGLE_TARGET, at))
      return { kind: 'rewrite', text: ANGLE_REPLACEMENT, length: ANGLE_TARGET.length }
    if (final || limit - at >= LONGEST_TARGET) return undefined
    const rest = input.slice(at)
    return BARE_TARGET.startsWith(rest) || ANGLE_TARGET.startsWith(rest)
      ? { kind: 'wait' }
      : undefined
  }

  private consume(ch: string): boolean {
    if (this.mode === 'inline') {
      if (ch === '`') {
        this.ticks++
        return true
      }
      if (this.ticks === 0) return true
      if (this.ticks !== this.opener) {
        this.ticks = 0
        return true
      }
      this.mode = 'text'
      this.ticks = 0
      this.atLineStart = false
      return false
    }
    if (this.ticks > 0 && ch !== '`') {
      this.opener = this.ticks
      this.ticks = 0
      this.mode = 'inline'
      return false
    }
    if (this.escaped) {
      this.escaped = false
      this.atLineStart = ch === '\n'
      return true
    }
    if (ch === '\\') {
      this.escaped = true
      this.atLineStart = false
      return true
    }
    if (ch === '`') {
      this.ticks++
      return true
    }
    this.atLineStart = ch === '\n'
    return true
  }
}
