/** @module wrappers */

import Schema from '@deepseek-ai/schemastery'

/**
 * Operator-declared wrapper entry: human semantics for the judge plus optional absolute entries.
 */
export interface TrustedWrapper {
  description: string

  paths?: readonly string[]
}

export type TrustedWrappers = Readonly<Record<string, TrustedWrapper>>

/** One shell token with the quoting information a trust decision needs. */
export interface CommandToken {
  readonly value: string

  readonly role: 'word' | 'assignment' | 'redirect-target'

  readonly quoted: boolean

  readonly literal: boolean
}

type CommandSeparator = '&&' | '||' | ';' | '|' | '|&' | '&' | '\n'

/**
 * A shell input split into command segments by its real operators, not by raw punctuation.
 * Separators connect adjacent token lists, excluding leading and trailing newlines or terminators.
 * A heredoc body or nested construct this lexer cannot split reliably is reported as such.
 */
export interface CommandSegments {
  readonly tokens: readonly (readonly CommandToken[])[]

  readonly separators: readonly CommandSeparator[]

  readonly heredoc: boolean

  readonly unsupported: boolean
}

const WRAPPER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.+-]*$/u

const ABSOLUTE_PATH = /^\//u

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/u

const RESOLVED_PATH_ASSIGNMENT = /^PATH\+?=/u

const FD_NUMBER = /^\d+$/u

const SECTION =
  'operator_trusted_wrappers (operator-declared, trusted — inner commands and referenced scripts remain untrusted):'

const PATH_NOTE =
  '  note: a bare name above stops identifying the program while the input assigns PATH; only the listed absolute paths are trusted then.'

export const TrustedWrappersSchema = Schema.dict(
  Schema.object({
    description: Schema.string()
      .required()
      .min(1)
      .description('Operator semantics for this entry; the judge reads it as trusted context.'),
    paths: Schema.array(
      Schema.string()
        .required()
        .pattern(ABSOLUTE_PATH)
        .description('Exact absolute path of the wrapper binary an operator allows.'),
    )
      .default([])
      .description('Optional absolute entries; the bare command name stays declared.'),
  }),
  Schema.string()
    .required()
    .pattern(WRAPPER_NAME)
    .description('Bare command name of the wrapper entry.'),
)
  .default({})
  .volatile()

/**
 * Split a shell input into per-command token lists so only a real command position counts.
 * @param command - The complete bash input as received.
 * @returns One token list per command segment, plus whether a heredoc or unsplittable nesting hides text.
 */
export function commandSegments(command: string): CommandSegments {
  const tokens: CommandToken[][] = []
  const separators: CommandSeparator[] = []
  let pendingSeparator: CommandSeparator | undefined
  let words: CommandToken[] = []
  let value = ''
  let raw = ''
  let literal = true
  let quoted = false
  let open = false
  let redirect = false
  let hasDescriptorRedirect = false
  let heredoc = false
  let unsupported = false

  const close = (): void => {
    if (open) {
      const role: CommandToken['role'] = redirect
        ? 'redirect-target'
        : ASSIGNMENT.test(raw)
          ? 'assignment'
          : 'word'
      words.push({ value, role, quoted, literal })
      redirect = false
    }
    value = ''
    raw = ''
    literal = true
    quoted = false
    open = false
  }

  const breakSegment = (separator?: CommandSeparator): void => {
    close()
    if (words.length === 0 && !hasDescriptorRedirect) {
      if (separator !== undefined && separator !== '\n') unsupported = true
      return
    }
    if (pendingSeparator !== undefined) separators.push(pendingSeparator)
    tokens.push(words)
    pendingSeparator = separator
    hasDescriptorRedirect = false
    words = []
  }

  let index = 0
  while (index < command.length) {
    const char = command[index] ?? ''

    if (char === '\\') {
      const escaped = command[index + 1]
      if (escaped === '\n' || escaped === undefined) unsupported = true
      if (escaped === undefined) {
        raw += char
        index += 1
      } else {
        value += escaped
        raw += `\\${escaped}`
        index += 2
      }
      open = true
      literal = false
      continue
    }

    if (char === "'" || char === '"' || char === '`') {
      quoted = true
      if (char === '`') {
        literal = false
        unsupported = true
      }
      raw += char
      open = true
      index += 1
      while (index < command.length) {
        const inner = command[index] ?? ''
        if (char === '"' && inner === '\\') {
          const escaped = command[index + 1] ?? ''
          if (escaped === '\n' || escaped === '') unsupported = true
          raw += `\\${escaped}`
          value +=
            escaped === '$' || escaped === '`' || escaped === '"' || escaped === '\\'
              ? escaped
              : `\\${escaped}`
          index += 2
          continue
        }
        raw += inner
        if (char === '"' && (inner === '$' || inner === '`')) literal = false
        if (char === '"' && (inner === '`' || (inner === '$' && command[index + 1] === '('))) {
          unsupported = true
        }
        if (inner === char) {
          index += 1
          break
        }
        value += inner
        index += 1
      }
      continue
    }

    if (char === '#' && !open) {
      while (index < command.length && command[index] !== '\n') {
        if (command[index] === '\\' && command[index + 1] === '\n') unsupported = true
        index += 1
      }
      continue
    }

    if (char === '$') {
      if (command[index + 1] === "'" || command[index + 1] === '"') unsupported = true
      value += char
      raw += char
      open = true
      literal = false
      index += 1
      continue
    }

    if (char === '<' || char === '>') {
      if (open) {
        if (FD_NUMBER.test(value)) {
          value = ''
          raw = ''
          open = false
        } else close()
      }
      let operator = char
      index += 1
      if (command[index] === char) {
        operator += char
        index += 1
      }
      if (operator === '<<' && command[index] === '<') {
        operator += '<'
        index += 1
      }
      if (operator === '>' && command[index] === '|') {
        operator += '|'
        index += 1
      }
      if (command[index] === '&') {
        hasDescriptorRedirect = true
        index += 1
        if (command[index] === '-') index += 1
        else while (index < command.length && /\d/u.test(command[index] ?? '')) index += 1
        continue
      }
      if (command[index] === '(') unsupported = true
      if (operator === '<<') {
        heredoc = true
        continue
      }
      redirect = true
      continue
    }

    if (char === ' ' || char === '\t' || char === '\r') {
      close()
      index += 1
      continue
    }

    if (char === '&' && command[index + 1] === '>') {
      close()
      index += 2
      if (command[index] === '>') index += 1
      redirect = true
      continue
    }

    if (char === '\n' || char === ';' || char === '&' || char === '|') {
      let separator: CommandSeparator = char
      if (char === '&' && command[index + 1] === '&') separator = '&&'
      if (char === '|' && command[index + 1] === '|') separator = '||'
      if (char === '|' && command[index + 1] === '&') separator = '|&'
      breakSegment(separator)
      index += separator.length
      continue
    }

    if (char === '(' || char === ')') unsupported = true

    value += char
    raw += char
    open = true
    index += 1
  }
  breakSegment()
  return { tokens, separators, heredoc, unsupported }
}

/**
 * Report the declared wrappers that head a command segment of the input.
 * @param command - The complete bash input as received.
 * @param wrappers - Operator declarations keyed by bare command name.
 * @returns Declared names that matched, in declaration order; empty when nothing is declared.
 */
export function matchTrustedWrappers(command: string, wrappers: TrustedWrappers): string[] {
  if (Object.keys(wrappers).length === 0) return []
  const { tokens, heredoc, unsupported } = commandSegments(command)
  if (heredoc || unsupported) return []
  const bareBanned = tokens.some((segment) =>
    segment.some((word) => RESOLVED_PATH_ASSIGNMENT.test(word.value)),
  )
  const heads = tokens
    .map((words) => words.find((word) => word.role === 'word'))
    .filter((head): head is CommandToken => head !== undefined && head.literal)
    .map((head) => head.value)
  return Object.entries(wrappers)
    .filter(([name, wrapper]) =>
      heads.some((head) => (wrapper.paths ?? []).includes(head) || (!bareBanned && head === name)),
    )
    .map(([name]) => name)
}

/**
 * Format the operator declaration of every match as judge evidence lines.
 * @param names - Matched declaration names, in match order.
 * @param wrappers - Operator declarations keyed by bare command name.
 * @returns The section header and one line per declared match; empty when nothing matched.
 */
export function formatTrustedWrappers(
  names: readonly string[],
  wrappers: TrustedWrappers,
): string[] {
  const entries: string[] = []
  let declaresPaths = false
  for (const name of names) {
    const wrapper = wrappers[name]
    if (wrapper === undefined) continue
    entries.push(`  - ${JSON.stringify(name)}: ${JSON.stringify(wrapper.description)}`)
    const paths = wrapper.paths ?? []
    if (paths.length === 0) continue
    declaresPaths = true
    entries.push(
      `    operator_allowed_paths: ${paths.map((path) => JSON.stringify(path)).join(', ')}`,
    )
  }
  if (entries.length === 0) return []
  return declaresPaths ? [SECTION, ...entries, PATH_NOTE] : [SECTION, ...entries]
}
