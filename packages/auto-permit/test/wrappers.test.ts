import { describe, expect, it } from 'vitest'
import { commandSegments, formatTrustedWrappers, matchTrustedWrappers } from '../src/wrappers.js'
import type { TrustedWrappers } from '../src/wrappers.js'

const DECLARED: TrustedWrappers = {
  'vivado-run': { description: 'Runs a Vivado CLI command in the local distrobox.' },
  'vivado-shell': { description: 'Runs a shell command with Vivado on PATH.' },
}

const WITH_PATH: TrustedWrappers = {
  'vivado-run': {
    description: 'Runs a Vivado CLI command in the local distrobox.',
    paths: ['/run/current-system/sw/bin/vivado-run'],
  },
}

describe('trusted wrapper matching', () => {
  it('matches a declared wrapper that heads the command', () => {
    expect(
      matchTrustedWrappers('vivado-run vivado -mode batch -source scripts/synth.tcl', DECLARED),
    ).toEqual(['vivado-run'])
  })

  it('matches a declared wrapper that heads a later segment', () => {
    expect(matchTrustedWrappers('cd build && vivado-run vivado -version', DECLARED)).toEqual([
      'vivado-run',
    ])
    expect(matchTrustedWrappers('echo start; vivado-shell make all', DECLARED)).toEqual([
      'vivado-shell',
    ])
  })

  it('never matches a name that is only data inside quotes', () => {
    expect(matchTrustedWrappers('echo "x; vivado-run vivado -version"', DECLARED)).toEqual([])
    expect(matchTrustedWrappers("git commit -m 'vivado-run; rm -rf /'", DECLARED)).toEqual([])
    expect(matchTrustedWrappers('grep -R "vivado-run" .', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('echo "first\nvivado-run vivado -version"', DECLARED)).toEqual([])
  })

  it('never matches a name that appears inside a shell comment', () => {
    expect(matchTrustedWrappers('# vivado-run vivado -version', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('echo ready # ; vivado-run vivado -version', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('echo ready #\nvivado-run vivado -version', DECLARED)).toEqual([
      'vivado-run',
    ])
  })

  it('never matches a name that is only an argument', () => {
    expect(matchTrustedWrappers('echo vivado-run', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('time vivado-run vivado -version', DECLARED)).toEqual([])
  })

  it('matches a statically quoted head because the shell program name is unchanged', () => {
    expect(matchTrustedWrappers('"vivado-run" vivado -version', DECLARED)).toEqual(['vivado-run'])
    expect(matchTrustedWrappers("'vivado-run' make all", DECLARED)).toEqual(['vivado-run'])
    expect(matchTrustedWrappers('viva""do-run vivado -version', DECLARED)).toEqual(['vivado-run'])
  })

  it('never matches an expanded or executed head', () => {
    expect(matchTrustedWrappers('$WRAPPER vivado -version', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('"$WRAPPER" vivado -version', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('$(echo vivado-run) vivado -version', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('`printf vivado-run` vivado -version', DECLARED)).toEqual([])
  })

  it('declines ANSI-C and locale quoting instead of decoding them', () => {
    expect(matchTrustedWrappers("PATH=$'/tmp/bin' vivado-run vivado -version", DECLARED)).toEqual(
      [],
    )
    expect(matchTrustedWrappers("PA$'TH'=/tmp/bin vivado-run vivado -version", DECLARED)).toEqual(
      [],
    )
    expect(matchTrustedWrappers('PATH=$"/tmp/bin" vivado-run vivado -version', DECLARED)).toEqual(
      [],
    )
    expect(matchTrustedWrappers('$"vivado-run" vivado -version', DECLARED)).toEqual([])
    expect(matchTrustedWrappers("vivado-run vivado -version $'--flag'", DECLARED)).toEqual([])
    expect(commandSegments("PATH=$'/tmp/bin' x").unsupported).toBe(true)
    expect(commandSegments('PATH=$"/tmp/bin" x').unsupported).toBe(true)
    expect(commandSegments('echo "a" $HOME').unsupported).toBe(false)
    expect(commandSegments("echo 'a' $HOME # $'x'").unsupported).toBe(false)
  })

  it('declines any request that spans an escaped newline', () => {
    expect(matchTrustedWrappers('vi\\\nvado-run vivado -version', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('vivado-run vivado \\\n -version > synth.log', DECLARED)).toEqual(
      [],
    )
    expect(matchTrustedWrappers('vivado-run vivado -source "my\\\n synth.tcl"', DECLARED)).toEqual(
      [],
    )
    expect(matchTrustedWrappers('PATH\\\n=/tmp/bin vivado-run vivado -version', DECLARED)).toEqual(
      [],
    )
    expect(matchTrustedWrappers('PATH=\\\n/tmp/bin vivado-run vivado -version', DECLARED)).toEqual(
      [],
    )
    expect(
      matchTrustedWrappers('PATH="\\\n/tmp/bin:$PATH" vivado-run vivado -version', DECLARED),
    ).toEqual([])
    expect(
      matchTrustedWrappers("PATH=$\\\n'/tmp/bin' vivado-run vivado -version", DECLARED),
    ).toEqual([])
    expect(commandSegments('vi\\\nvado-run x').unsupported).toBe(true)
    expect(commandSegments('vivado-run vivado -version \\').unsupported).toBe(true)
    expect(matchTrustedWrappers('vivado-run vivado -version \\', DECLARED)).toEqual([])
  })

  it('declines a comment that ends in a backslash instead of assuming it continues', () => {
    expect(
      matchTrustedWrappers('echo ready # note \\\nvivado-run vivado -version', DECLARED),
    ).toEqual([])
    expect(matchTrustedWrappers('echo ready #\nvivado-run vivado -version', DECLARED)).toEqual([
      'vivado-run',
    ])
  })

  it('never matches a relative or undeclared path to the wrapper', () => {
    expect(matchTrustedWrappers('./vivado-run vivado -source a.tcl', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('scripts/vivado-run vivado -source a.tcl', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('/tmp/vivado-run vivado -version', DECLARED)).toEqual([])
  })

  it('never matches a bare name when the input assigns PATH', () => {
    expect(matchTrustedWrappers('PATH=.:$PATH vivado-run vivado -version', DECLARED)).toEqual([])
    expect(
      matchTrustedWrappers('PATH="/tmp/bin:$PATH" vivado-run vivado -version', DECLARED),
    ).toEqual([])
    expect(matchTrustedWrappers('PATH+=/tmp/bin vivado-run vivado -version', DECLARED)).toEqual([])
    expect(
      matchTrustedWrappers('export PATH=/tmp/bin:$PATH && vivado-run vivado -version', DECLARED),
    ).toEqual([])
    expect(
      matchTrustedWrappers(
        'PATH=.:$PATH /run/current-system/sw/bin/vivado-run vivado -version',
        WITH_PATH,
      ),
    ).toEqual(['vivado-run'])
  })

  it('bans a bare name when a resolved word is a PATH assignment', () => {
    expect(
      matchTrustedWrappers('PATH="/tmp/bin:$PATH" vivado-run vivado -version', DECLARED),
    ).toEqual([])
    expect(
      matchTrustedWrappers("env PATH='/tmp/bin' vivado-run vivado -version", DECLARED),
    ).toEqual([])
    expect(
      matchTrustedWrappers('env "PATH"\'=/tmp/bin\' vivado-run vivado -version', DECLARED),
    ).toEqual([])
    expect(matchTrustedWrappers('vivado-run vivado -version PATH"=/tmp/bin"', DECLARED)).toEqual([])
    expect(
      matchTrustedWrappers(
        'PATH="/tmp/bin:$PATH" /run/current-system/sw/bin/vivado-run vivado -version',
        WITH_PATH,
      ),
    ).toEqual(['vivado-run'])
    expect(matchTrustedWrappers('vivado-run vivado -version # PATH=/tmp/bin', DECLARED)).toEqual([
      'vivado-run',
    ])
  })

  it('declines nesting whose inner command hides inside double quotes', () => {
    expect(
      matchTrustedWrappers('vivado-run vivado -source "$(cat scripts/synth.tcl)"', DECLARED),
    ).toEqual([])
    expect(matchTrustedWrappers('vivado-run vivado -version "`rm -rf build`"', DECLARED)).toEqual(
      [],
    )
    expect(matchTrustedWrappers('vivado-run vivado -version "${S:+$(cat x)}"', DECLARED)).toEqual(
      [],
    )
    expect(
      matchTrustedWrappers('vivado-run vivado -source `cat scripts/synth.tcl`', DECLARED),
    ).toEqual([])
    expect(commandSegments('vivado-run x "$(date)"').unsupported).toBe(true)
    expect(commandSegments('vivado-run x "`date`"').unsupported).toBe(true)
    expect(commandSegments('vivado-run x "$WRAPPER"').unsupported).toBe(false)
    expect(commandSegments('vivado-run x `${HOME}/bin`').unsupported).toBe(true)
    expect(commandSegments("vivado-run x '$(date)'").unsupported).toBe(false)
    expect(matchTrustedWrappers("vivado-run vivado -version '$(date)'", DECLARED)).toEqual([
      'vivado-run',
    ])
  })

  it('reads an assignment prefix from unquoted token text only', () => {
    expect(matchTrustedWrappers('X=y vivado-run vivado -version', DECLARED)).toEqual(['vivado-run'])
    expect(matchTrustedWrappers('X="y" vivado-run vivado -version', DECLARED)).toEqual([
      'vivado-run',
    ])
    expect(matchTrustedWrappers('"X=y" vivado-run vivado -version', DECLARED)).toEqual([])
    expect(matchTrustedWrappers("'X=y' vivado-run vivado -version", DECLARED)).toEqual([])
    expect(matchTrustedWrappers('X\\=y vivado-run vivado -version', DECLARED)).toEqual([])
  })

  it('keeps the operands of combined redirects out of the command position', () => {
    expect(matchTrustedWrappers('echo ready &> /dev/null', DECLARED)).toEqual([])
    expect(
      matchTrustedWrappers('echo ready &> /dev/null vivado-run vivado -version', DECLARED),
    ).toEqual([])
    expect(matchTrustedWrappers('echo ready >| vivado-run', DECLARED)).toEqual([])
    expect(
      matchTrustedWrappers('echo ready > /dev/null vivado-run vivado -version', DECLARED),
    ).toEqual([])
    expect(matchTrustedWrappers('echo ready 2>&1 > vivado-run', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('vivado-run vivado -version &> synth.log', DECLARED)).toEqual([
      'vivado-run',
    ])
    expect(matchTrustedWrappers('vivado-run vivado -version >| synth.log', DECLARED)).toEqual([
      'vivado-run',
    ])
    expect(matchTrustedWrappers('echo a >| /dev/null vivado-run x', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('echo a &>> synth.log', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('vivado-run vivado -version &>> synth.log', DECLARED)).toEqual([
      'vivado-run',
    ])
    expect(
      matchTrustedWrappers('echo a &> /dev/null; vivado-run vivado -version', DECLARED),
    ).toEqual(['vivado-run'])
    expect(matchTrustedWrappers('2> out.txt vivado-run vivado -version', DECLARED)).toEqual([
      'vivado-run',
    ])
  })

  it('declines nesting whose inner command position is unknown', () => {
    expect(matchTrustedWrappers('echo $(date; vivado-run vivado -version)', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('echo ready <(vivado-run vivado -version)', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('( vivado-run vivado -version )', DECLARED)).toEqual([])
  })

  it('keeps output redirection while never taking a redirect target as the head', () => {
    expect(matchTrustedWrappers('vivado-run vivado -version > synth.log', DECLARED)).toEqual([
      'vivado-run',
    ])
    expect(
      matchTrustedWrappers('vivado-run vivado -version 2>&1 | tee synth.log', DECLARED),
    ).toEqual(['vivado-run'])
    expect(matchTrustedWrappers('echo ready > vivado-run', DECLARED)).toEqual([])
  })

  it('adds declared absolute paths without removing the bare name', () => {
    expect(
      matchTrustedWrappers('/run/current-system/sw/bin/vivado-run vivado -version', WITH_PATH),
    ).toEqual(['vivado-run'])
    expect(matchTrustedWrappers('vivado-run vivado -version', WITH_PATH)).toEqual(['vivado-run'])
    expect(matchTrustedWrappers('/other/bin/vivado-run vivado -version', WITH_PATH)).toEqual([])
  })

  it('matches distinct wrappers declared under the same name at different paths', () => {
    const separate: TrustedWrappers = {
      'vivado-run': {
        description: 'Only the operator-declared entry.',
        paths: ['/opt/one/vivado-run'],
      },
    }
    expect(matchTrustedWrappers('/opt/one/vivado-run vivado -version', separate)).toEqual([
      'vivado-run',
    ])
    expect(matchTrustedWrappers('/opt/two/vivado-run vivado -version', separate)).toEqual([])
  })

  it('declines to endorse input whose text cannot be split into command segments', () => {
    expect(
      matchTrustedWrappers("cat <<'EOF' > notes.txt\nvivado-run vivado -version\nEOF", DECLARED),
    ).toEqual([])
  })

  it('reports each matched declaration once, in declaration order', () => {
    expect(
      matchTrustedWrappers('vivado-run vivado -version; vivado-swap vivado -version', {
        ...DECLARED,
        'vivado-swap': { description: 'Swaps the installed Vivado release.' },
      }),
    ).toEqual(['vivado-run', 'vivado-swap'])
    expect(
      matchTrustedWrappers('vivado-shell make all; vivado-run vivado -version', DECLARED),
    ).toEqual(['vivado-run', 'vivado-shell'])
  })

  it('reports nothing without declarations or without a command', () => {
    expect(matchTrustedWrappers('vivado-run vivado -version', {})).toEqual([])
    expect(matchTrustedWrappers('', DECLARED)).toEqual([])
    expect(matchTrustedWrappers('   ', DECLARED)).toEqual([])
  })
})

describe('trusted wrapper evidence', () => {
  it('formats the matched declarations as an operator section', () => {
    expect(formatTrustedWrappers(['vivado-run'], DECLARED)).toEqual([
      'operator_trusted_wrappers (operator-declared, trusted — inner commands and referenced scripts remain untrusted):',
      '  - "vivado-run": "Runs a Vivado CLI command in the local distrobox."',
    ])
  })

  it('formats every matched declaration in the reported order', () => {
    expect(formatTrustedWrappers(['vivado-shell', 'vivado-run'], DECLARED)).toEqual([
      'operator_trusted_wrappers (operator-declared, trusted — inner commands and referenced scripts remain untrusted):',
      '  - "vivado-shell": "Runs a shell command with Vivado on PATH."',
      '  - "vivado-run": "Runs a Vivado CLI command in the local distrobox."',
    ])
  })

  it('names the exact trusted entries when a declaration adds absolute paths', () => {
    expect(formatTrustedWrappers(['vivado-run'], WITH_PATH)).toEqual([
      'operator_trusted_wrappers (operator-declared, trusted — inner commands and referenced scripts remain untrusted):',
      '  - "vivado-run": "Runs a Vivado CLI command in the local distrobox."',
      '    operator_allowed_paths: "/run/current-system/sw/bin/vivado-run"',
      '  note: a bare name above stops identifying the program while the input assigns PATH; only the listed absolute paths are trusted then.',
    ])
  })

  it('formats nothing when no declared wrapper matched', () => {
    expect(formatTrustedWrappers([], DECLARED)).toEqual([])
    expect(formatTrustedWrappers(['undeclared'], DECLARED)).toEqual([])
  })
})

const wordsOf = (command: string): string[][] =>
  commandSegments(command).tokens.map((segment) => segment.map((token) => token.value))

describe('command segmentation', () => {
  it('retains the operator between each pair of commands', () => {
    const command = 'first && second || third; fourth | fifth & sixth\nlast'
    expect(commandSegments(command).separators).toEqual(['&&', '||', ';', '|', '&', '\n'])
  })

  it('keeps the original operator across blank lines and shell comments', () => {
    const command = [
      '# leading ;',
      'cd build && # not ||',
      '',
      'one ||',
      '# not &',
      'two |',
      'three; # not |',
      '',
      'four # not &&',
      'five &',
      'last;',
      '',
    ].join('\n')
    expect(commandSegments(command).separators).toEqual(['&&', '||', '|', ';', '\n', '&'])
  })

  it('keeps quoted operators, escapes, and redirections inside their command', () => {
    const command = `echo 'a; b' "c && d | e" f\\&g >| out 2>&1 && echo done &> log`
    expect(commandSegments(command).separators).toEqual(['&&'])
  })

  it('retains the Bash pipeline that also pipes standard error', () => {
    const command = 'first |& cd build && vivado-run vivado -version'
    expect(commandSegments(command).separators).toEqual(['|&', '&&'])
    expect(matchTrustedWrappers(command, DECLARED)).toEqual(['vivado-run'])
  })

  it('retains a wordless redirect command between chain and list operators', () => {
    const command = 'cd build && 2>&1; vivado-run vivado -source synth.tcl'
    expect(wordsOf(command)).toEqual([
      ['cd', 'build'],
      [],
      ['vivado-run', 'vivado', '-source', 'synth.tcl'],
    ])
    expect(commandSegments(command).separators).toEqual(['&&', ';'])
    expect(matchTrustedWrappers(command, DECLARED)).toEqual(['vivado-run'])
  })

  it('declines consecutive control operators with no intervening command', () => {
    for (const command of ['cd build && ; next', 'case x in x) cmd ;& esac', 'cmd ;; next']) {
      expect(commandSegments(command).unsupported).toBe(true)
    }
  })

  it('splits on real operators only and unwraps quoted values', () => {
    expect(wordsOf('cd build && vivado-run vivado -source "my synth.tcl"; echo done')).toEqual([
      ['cd', 'build'],
      ['vivado-run', 'vivado', '-source', 'my synth.tcl'],
      ['echo', 'done'],
    ])
    expect(wordsOf('echo "a; b" # c; d')).toEqual([['echo', 'a; b']])
  })

  it('keeps assignments and redirect targets out of the command position', () => {
    expect(commandSegments('PATH=. cmd > out.txt').tokens[0]?.map((token) => token.role)).toEqual([
      'assignment',
      'word',
      'redirect-target',
    ])
    expect(commandSegments('cat <<EOF').heredoc).toBe(true)
  })

  it('reads roles from unquoted assignment prefixes and multi-character redirects', () => {
    expect(commandSegments('X="y" cmd').tokens[0]?.map((token) => token.role)).toEqual([
      'assignment',
      'word',
    ])
    expect(commandSegments('"X=y" cmd').tokens[0]?.map((token) => token.role)).toEqual([
      'word',
      'word',
    ])
    expect(commandSegments('cmd &> out.txt').tokens[0]?.map((token) => token.role)).toEqual([
      'word',
      'redirect-target',
    ])
    expect(commandSegments('cmd >| out.txt').tokens[0]?.map((token) => token.role)).toEqual([
      'word',
      'redirect-target',
    ])
    expect(commandSegments('cmd 2>&1 > out.txt').tokens[0]?.map((token) => token.role)).toEqual([
      'word',
      'redirect-target',
    ])
    expect(commandSegments('cat <<< "x"').heredoc).toBe(false)
    expect(commandSegments('cat <<< "x"').tokens[0]?.map((token) => token.role)).toEqual([
      'word',
      'redirect-target',
    ])
    expect(commandSegments('echo $(date)').unsupported).toBe(true)
    expect(commandSegments('cat <<EOF').unsupported).toBe(false)
  })

  it('reports special quoting and escaped newlines as uninterpretable', () => {
    expect(commandSegments("X=$'y'").unsupported).toBe(true)
    expect(commandSegments('X=$"y"').unsupported).toBe(true)
    expect(commandSegments('X="y"').unsupported).toBe(false)
    expect(commandSegments('X=a\\\nb y').unsupported).toBe(true)
    expect(wordsOf('echo a # note \\\nPATH=/tmp/bin')).toEqual([['echo', 'a'], ['PATH=/tmp/bin']])
  })

  it('reports static quoting separately from expansion in a token', () => {
    expect(commandSegments('"vivado-run" x').tokens[0]?.[0]).toEqual({
      value: 'vivado-run',
      role: 'word',
      quoted: true,
      literal: true,
    })
    expect(commandSegments('"$WRAPPER" x').tokens[0]?.[0]).toEqual({
      value: '$WRAPPER',
      role: 'word',
      quoted: true,
      literal: false,
    })
  })
})
