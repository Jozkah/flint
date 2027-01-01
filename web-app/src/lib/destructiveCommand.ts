/**
 * Destructive shell command detection, run before `bash` executes.
 *
 * A match does not refuse the command: it forces the approval prompt even when
 * the session would otherwise run it unasked (auto mode, a standing grant), so
 * a person sees `rm -rf ~` before it runs rather than after. False positives
 * cost one click. A command the checker cannot see through -- an unbalanced
 * quote, `eval`, `Invoke-Expression`, a PowerShell `-EncodedCommand`,
 * `xargs rm` -- is asked about too, never silently allowed.
 *
 * Port of `src-tauri/src/core/agent/destructive.rs`. The rule data and the
 * shared test vectors live in `destructiveCommandRules.json`, which the Rust
 * side includes as well; both runtimes run every vector in it, so the two
 * cannot drift without a test failing.
 */

import rules from './destructiveCommandRules.json'

type Rules = {
  wrappers: string[]
  wrapperValueOptions: Record<string, string[]>
  wrapperPositional: Record<string, number>
  inlineShells: string[]
  powershells: string[]
  /** Interpreters and the options that run code given on the command line. */
  inlineInterpreters: Record<string, string[]>
  uncertainCommands: Record<string, string>
  alwaysAskCommands: Record<string, string>
  /** Shell words a command may stand behind: `then rm x`, `do rm x`. */
  keywords: string[]
  /** What deletes files in code given on the command line. */
  inlineDeletes: string[]
  deleteCommands: string[]
  /** Folders that programs fill by themselves and fill again when they are gone. */
  cacheFolders: string[]
  sqlPhrases: string[]
}

const RULES = rules as unknown as Rules

/** How deep `bash -c`, `cmd /c` and `$(...)` may nest before we give up. */
const MAX_DEPTH = 4
/** How deep `{...}` and `(...)` may nest. */
const MAX_BLOCKS = 50
const TOO_DEEP = 'nests shells too deeply to check'

const isDrive = (a: string) => /^[a-zA-Z]:$/.test(a)

/** One simple command; `piped` when a single `|` fed it. */
type Seg = { words: string[]; piped: boolean }
type Parsed = {
  segments: Seg[]
  substitutions: string[]
  /** What stands in `{...}` and `(...)`, and the segment it stands in. */
  groups: { body: string; at: number }[]
}

/**
 * What a line does not say about itself: whether a backslash (POSIX) or a
 * backtick (PowerShell) takes the meaning from the character behind it.
 */
type Reading = 'plain' | 'posix' | 'powershell'
const ESCAPE: Record<Reading, string> = {
  plain: '',
  posix: '\\',
  powershell: '`',
}

/** Whether a word can begin at `at`, so that a `#` there begins a comment. */
const startsWord = (command: string, at: number) =>
  at === 0 || /[\s;|&(){}]/.test(command[at - 1])

/** The end of the line `at` is in: its newline, or the end of the text. */
function lineEnd(command: string, at: number): number {
  const nl = command.indexOf('\n', at)
  return nl === -1 ? command.length : nl
}

type Heredoc = { end: string; literal: boolean; tabs: boolean }
const HEREDOC =
  /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\?)([A-Za-z_][\w.-]*))/y

/** The here-document announced at `at` (`<<EOF`, `<<-'EOF'`), if one is. */
function heredocAt(
  command: string,
  at: number
): (Heredoc & { length: number }) | null {
  if (command[at] !== '<' || command[at - 1] === '<') return null
  HEREDOC.lastIndex = at
  const m = HEREDOC.exec(command)
  if (!m) return null
  return {
    end: m[2] ?? m[3] ?? m[5],
    literal: !m[5] || !!m[4],
    tabs: !!m[1],
    length: m[0].length,
  }
}

/**
 * The bodies of `docs`, which begin behind the newline at `at`, and the end of
 * the line that closes the last one. One without an end is no here-document.
 */
function heredocBodies(
  command: string,
  at: number,
  docs: Heredoc[]
): { run: string[]; end: number } {
  const run: string[] = []
  let end = at
  for (const doc of docs) {
    for (let line = end + 1; ; ) {
      if (line > command.length) return { run, end }
      const stop = lineEnd(command, line)
      const text = command.slice(line, stop).replace(/\r$/, '')
      if ((doc.tabs ? text.replace(/^\t+/, '') : text) === doc.end) {
        if (!doc.literal) run.push(command.slice(end + 1, line))
        end = stop
        break
      }
      line = stop + 1
    }
  }
  return { run, end }
}

/** A PowerShell here-string at `at` (`@'` and a newline ... `'@`), if one is. */
function hereStringAt(
  command: string,
  at: number
): { body: string; literal: boolean; end: number } | null {
  const q = command[at + 1]
  if (command[at] !== '@' || (q !== "'" && q !== '"')) return null
  const first = lineEnd(command, at)
  if (command.slice(at + 2, first).trim()) return null
  const end = command.indexOf(`\n${q}@`, first)
  if (end === -1) return null
  return { body: command.slice(first + 1, end), literal: q === "'", end: end + 3 }
}

/**
 * Where the bracket before `from` is closed, or -1. Quotes, comments,
 * here-documents and here-strings hold text, not brackets.
 */
function groupEnd(command: string, from: number, reading: Reading): number {
  const open = command[from - 1]
  const close = open === '(' ? ')' : '}'
  let depth = 1
  let quote: string | null = null
  let docs: Heredoc[] = []
  for (let j = from; j < command.length; j++) {
    const c = command[j]
    if (c === ESCAPE[reading] && quote !== "'") j++
    else if (quote) {
      if (c === quote) quote = null
    } else if (c === '#' && startsWord(command, j)) j = lineEnd(command, j) - 1
    else if (c === '\n' && docs.length) {
      j = Math.max(j, heredocBodies(command, j, docs).end - 1)
      docs = []
    } else if (c === '<' && heredocAt(command, j)) {
      const doc = heredocAt(command, j)!
      docs.push(doc)
      j += doc.length - 1
    } else if (c === '@' && hereStringAt(command, j)) {
      j = hereStringAt(command, j)!.end - 1
    } else if (c === '"' || c === "'") quote = c
    else if (c === open) depth++
    else if (c === close && --depth === 0) return j
  }
  return -1
}

/** Where a `$(` opened before `from` ends: by its brackets alone if need be. */
function substitutionEnd(
  command: string,
  from: number,
  reading: Reading
): number {
  const end = groupEnd(command, from, reading)
  if (end !== -1) return end
  let depth = 1
  for (let j = from; j < command.length; j++) {
    if (command[j] === '(') depth++
    else if (command[j] === ')' && --depth === 0) return j
  }
  return -1
}

/** The `$(...)` and `` `...` `` in text the shell fills in before use. */
function substitutionsIn(text: string): string[] {
  const out: string[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '$' && text[i + 1] === '(') {
      const end = substitutionEnd(text, i + 2, 'plain')
      if (end === -1) break
      out.push(text.slice(i + 2, end))
      i = end
    } else if (text[i] === '`') {
      const end = text.indexOf('`', i + 1)
      if (end === -1) break
      out.push(text.slice(i + 1, end))
      i = end
    }
  }
  return out
}

/**
 * Split into simple commands on `;`, `&`, `&&`, `||`, `|`, newlines (POSIX
 * shells, PowerShell, cmd.exe), then words; collect `$(...)`, `` `...` `` and
 * `<(...)` bodies, and what stands in brackets. Comments and here-documents
 * are text, not commands. Throws on an unclosed quote or substitution.
 */
function parse(command: string, reading: Reading): Parsed {
  const out: Parsed = { segments: [], substitutions: [], groups: [] }
  let docs: Heredoc[] = []
  /** The end of the group being read: brackets inside it are its own. */
  let inGroup = 0
  let pendingPipe = false
  let words: string[] = []
  let cur = ''
  let quote: string | null = null
  const flush = () => {
    if (cur) {
      words.push(cur)
      cur = ''
    }
  }
  let i = 0
  while (i < command.length) {
    const c = command[i]
    // `\x` (POSIX) or `` `x `` (PowerShell) makes `x` literal, so `\"` neither
    // opens a quote nor hides what follows, and carries a line on behind its
    // end. Before anything else the character stays literal (a Windows path).
    // See `reasonAtDepth`.
    if (c === ESCAPE[reading] && quote !== "'") {
      const nl = /^\r?\n/.exec(command.slice(i + 1, i + 3))
      if (nl) {
        i += 1 + nl[0].length
        continue
      }
    }
    if (
      c === ESCAPE[reading] &&
      quote !== "'" &&
      i + 1 < command.length &&
      '"\'; |&`$\\'.includes(command[i + 1])
    ) {
      cur += command[i + 1]
      i += 2
      continue
    }
    if (quote !== "'") {
      const opensParen =
        (c === '$' || (quote === null && (c === '<' || c === '>'))) &&
        command[i + 1] === '('
      if (opensParen) {
        const end = substitutionEnd(command, i + 2, reading)
        if (end === -1) throw new Error('unclosed `$(`')
        out.substitutions.push(command.slice(i + 2, end))
        cur += command.slice(i, end + 1)
        i = end + 1
        continue
      }
      if (c === '`' && reading !== 'powershell') {
        const end = command.indexOf('`', i + 1)
        if (end !== -1) {
          out.substitutions.push(command.slice(i + 1, end))
          cur += command.slice(i, end + 1)
          i = end + 1
          continue
        }
        // A lone backtick: PowerShell's escape character. Literal.
      }
    }
    if (quote === null) {
      if (c === '#' && startsWord(command, i)) {
        i = lineEnd(command, i)
        continue
      }
      if (c === '<' && command[i + 1] === '#') {
        const end = command.indexOf('#>', i + 2)
        if (end !== -1) {
          i = end + 2
          continue
        }
      }
      const doc = heredocAt(command, i)
      if (doc) {
        docs.push(doc)
        cur += `<<${doc.end}`
        i += doc.length
        continue
      }
      const text = hereStringAt(command, i)
      if (text) {
        if (!text.literal) out.substitutions.push(...substitutionsIn(text.body))
        cur += text.body
        i = text.end
        continue
      }
      if (c === '\n' && docs.length) {
        const { run, end } = heredocBodies(command, i, docs)
        out.substitutions.push(...run.flatMap(substitutionsIn))
        docs = []
        i = end
      }
      if ((c === '{' || c === '(') && i >= inGroup && command[i - 1] !== '$') {
        const end = groupEnd(command, i + 1, reading)
        if (end !== -1) {
          const body = command.slice(i + 1, end)
          out.groups.push({ body, at: out.segments.length })
          inGroup = end
        }
      }
    }
    if (quote) {
      if (c === quote) quote = null
      else cur += c
    } else if (c === '"' || c === "'") quote = c
    else if (c === ' ' || c === '\t' || c === '\r') flush()
    else if (
      c === ';' || c === '\n' || c === '|' || c === '&' ||
      // Closes nothing: the pattern of a `case` arm, and its command follows.
      (c === ')' && i > inGroup)
    ) {
      flush()
      const isPipe = c === '|' && command[i + 1] !== '|'
      if ((c === '|' || c === '&') && command[i + 1] === c) i++
      if (words.length) {
        out.segments.push({ words, piped: pendingPipe })
        words = []
        pendingPipe = isPipe
      } else pendingPipe ||= isPipe
    } else cur += c
    i++
  }
  if (quote) throw new Error('unbalanced quote')
  flush()
  if (words.length) out.segments.push({ words, piped: pendingPipe })
  return out
}

function stripPrefixes(words: string[]): string[] {
  let i = 0
  while (i < words.length) {
    const w = words[i]
    const assignment =
      w.includes('=') && !w.startsWith('-') && !w.startsWith('=')
    if (assignment || RULES.keywords.includes(w)) {
      i++
      continue
    }
    if (!RULES.wrappers.includes(w)) break
    i++
    // Options, and the value of those that take one as a separate word
    // (`sudo -u root`, `nice -n 10`). `-u=x` and `-ux` are one word.
    const valueOptions = RULES.wrapperValueOptions[w] ?? []
    while (i < words.length && words[i].startsWith('-') && words[i] !== '-') {
      i += valueOptions.includes(words[i]) ? 2 : 1
    }
    i += RULES.wrapperPositional[w] ?? 0
  }
  return words.slice(Math.min(i, words.length))
}

/** The command name a word invokes: no directory, no `.exe`, lowercase. */
const INLINE_CODE = 'runs code given on the command line, which cannot be checked'

/**
 * The code an interpreter is given on the command line, as `-c` or
 * `--eval=...` among its options (those before the script name), or null.
 */
function inlineCode(args: string[], flags: readonly string[]): string | null {
  for (const [at, arg] of args.entries()) {
    if (!arg.startsWith('-')) return null
    if (flags.some((f) => arg === f || arg.startsWith(`${f}=`))) {
      return args.slice(at).join(' ')
    }
  }
  return null
}

function commandName(word: string): string {
  const base = word.toLowerCase().split(/[/\\]/).pop() ?? ''
  return base.endsWith('.exe') ? base.slice(0, -4) : base
}

/**
 * The folders a command may delete inside without being asked about. Empty is
 * the unknown scope: every absolute path counts as outside it.
 */
export type DeletionScope = readonly string[]

const isAbsolutePath = (p: string) =>
  p.startsWith('/') || (isDrive(p.slice(0, 2)) && p[2] === '/')

/**
 * A path in the form roots and targets are compared in: `/` separators, no
 * verbatim `\\?\` prefix, no `.` segments or repeated or trailing separators,
 * case-folded when it is a drive path. `null` when it holds `..`: text alone
 * cannot tell where that leads once symlinks are involved, so it is never
 * treated as inside. (The desktop resolves through the filesystem instead;
 * see `agent_destructive_reason`.)
 */
function comparablePath(path: string): string | null {
  let p = path.replace(/^\\\\\?\\UNC\\/, '\\\\').replace(/^\\\\\?\\/, '')
  p = p.replace(/\\/g, '/')
  const unc = p.startsWith('//')
  const parts: string[] = []
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') return null
    parts.push(part)
  }
  const drive = parts.length > 0 && isDrive(parts[0])
  const joined = drive
    ? parts.join('/')
    : `${unc ? '//' : '/'}${parts.join('/')}`
  return drive ? joined.toLowerCase() : joined
}

/** Absolute roots in comparable form; `/` or a bare drive vouches for nothing. */
function scopeRoots(scope: DeletionScope): string[] {
  const out: string[] = []
  for (const raw of scope) {
    const slashed = raw
      .replace(/^\\\\\?\\UNC\\/, '\\\\')
      .replace(/^\\\\\?\\/, '')
      .replace(/\\/g, '/')
    if (!isAbsolutePath(slashed)) continue
    const root = comparablePath(slashed)
    if (!root || root === '/' || root === '//' || isDrive(root)) continue
    out.push(root)
  }
  return out
}

/**
 * A deletion target that reaches beyond the approved scope: the filesystem
 * root, home, a parent directory, an unresolved variable or substitution, a
 * drive-relative path, or an absolute path not under any root of `workspace`
 * (a single root or several). An empty scope makes every absolute path
 * outside. A sibling folder that merely starts with a root's name
 * (`/proj-other` beside `/proj`) is outside.
 */
export function outsideWorkspace(
  target: string,
  workspace: string | DeletionScope,
  /** An earlier `cd` left the workspace: relative targets are outside too. */
  cwdUnknown = false
): boolean {
  const t = target.replace(/^["']+|["']+$/g, '')
  if (!t) return false
  if (/^[~$%`]/.test(t)) return true
  // A variable, substitution or brace expansion anywhere in the path.
  if (/[$%`{]/.test(t)) return true
  const norm = t.replace(/\\/g, '/')
  // `C:foo` is relative to that drive's current directory, which is unknown.
  if (isDrive(norm.slice(0, 2)) && !isAbsolutePath(norm)) return true
  if (!isAbsolutePath(norm)) {
    return (
      cwdUnknown ||
      norm === '..' ||
      norm.startsWith('../') ||
      norm.includes('/../') ||
      norm.endsWith('/..')
    )
  }
  const n = comparablePath(norm.replace(/[/*]+$/, '') || '/')
  if (n === null) return true
  const ci = isDrive(n.slice(0, 2))
  const roots = scopeRoots(
    typeof workspace === 'string' ? [workspace] : workspace
  )
  return !roots.some((root) => {
    const r = ci ? root.toLowerCase() : root
    return n === r || n.startsWith(`${r}/`)
  })
}

/** Recursive?, and the targets. POSIX flags and PowerShell parameters. */
function deletionFlags(
  args: string[],
  cmdSwitches: boolean
): {
  recursive: boolean
  targets: string[]
} {
  let recursive = false
  const targets: string[] = []
  for (const a of args) {
    const lower = a.toLowerCase()
    if (lower === '--recursive') recursive = true
    else if (
      lower.startsWith('--') ||
      (cmdSwitches && /^\/[a-zA-Z]$/.test(a))
    ) {
      // Other long options, and cmd switches like `/q`.
    } else if (a.startsWith('-')) {
      const body = a.slice(1)
      if (body && /^[rRfivdI]+$/.test(body)) recursive ||= /[rR]/.test(body)
      else recursive ||= lower.startsWith('-rec')
    } else targets.push(a)
  }
  return { recursive, targets }
}

/**
 * Whether a delete is told not to ask or stop: `-f`/`--force` (also inside a
 * bundle such as `-rf`), or PowerShell's `-Force`.
 */
function forced(lower: string[]): boolean {
  return lower.some(
    (a) =>
      a === '--force' ||
      a.startsWith('-fo') ||
      (/^-[rfivdi]+$/.test(a) && a.includes('f'))
  )
}

function gitSubcommand(lower: string[]): number {
  let i = 0
  while (i < lower.length) {
    const a = lower[i]
    if (['-c', '--git-dir', '--work-tree', '--namespace'].includes(a)) i += 2
    else if (a.startsWith('-')) i++
    else return i
  }
  return -1
}

function xargsCommand(args: string[]): string | undefined {
  let i = 0
  while (i < args.length) {
    const a = args[i]
    if (['-I', '-n', '-P', '-L', '-d', '-E', '-s', '-a'].includes(a)) i += 2
    else if (a.startsWith('-')) i++
    else return a
  }
  return undefined
}

function outsideReason(words: string[], target: string, verb: string): string {
  return `\`${words.join(' ')}\` ${verb} \`${target}\`, outside the workspace`
}

/**
 * The approved roots, whether a `cd` has left them, and whether a sandbox
 * keeps the shell inside them whatever it runs.
 */
type Scope = {
  roots: DeletionScope
  cwdUnknown: boolean
  confined: boolean
  /** The run's own folder for temporary work. */
  scratch?: string
  /** Variables this line has set to something that may go (see `mayGo`). */
  temporary: string[]
  /**
   * The line makes links or sources a file, so a path or a variable in it may
   * lead elsewhere by the time it is used (see `leadsElsewhere`).
   */
  unsure: boolean
}

/**
 * Whether `command` has an `ln` or sources a file, at whatever depth. A link made
 * in the scratch folder leads out of it, and a sourced file may set any variable
 * anew.
 */
function leadsElsewhere(command: string): boolean {
  const words = command.split(/[\s;&|(){}<>"'`$=]/)
  if (words.some((word) => ['ln', 'source', 'mklink'].includes(commandName(word)))) return true
  return [...command.matchAll(/\.(?=\s)/g)].some(({ index }) => {
    const before = command.slice(0, index).replace(/[ \t]+$/, '')
    const keyword = /[\p{L}\p{N}]*$/u.exec(before)?.[0] ?? ''
    return !before || /[\n;&|({"'`]$/.test(before) || RULES.keywords.includes(keyword)
  })
}

/**
 * What a line adds to a delete to keep it quiet. The last is what is left of
 * `2>&1`, which is taken apart at its `&`.
 */
const QUIET = ['2>/dev/null', '>/dev/null', '2>']

/**
 * Whether a sandboxed line may delete all of `targets`, recursively and by
 * force, without a question. A line that shows no target gets it from elsewhere
 * (`Get-ChildItem src | Remove-Item -Recurse -Force`) and is asked about.
 */
function allMayGo(args: string[], targets: string[], scope: Scope): boolean {
  const named = targets.filter((target) => !QUIET.includes(target))
  // Behind `--` a name may begin with a dash, and was taken for an option.
  const end = args.indexOf('--')
  const dashed = end >= 0 && args.slice(end + 1).some((arg) => arg.startsWith('-'))
  return !dashed && named.length > 0 && named.every((target) => mayGo(target, scope))
}

/**
 * Whether `target` is a cache, something in the run's own folder for temporary
 * work, or a variable the line itself has set to such a thing. Only what is
 * spelled plainly: a space or a comma may make two targets of one, and a
 * backslash hides what stands behind it.
 */
function mayGo(target: string, scope: Scope): boolean {
  if (!scope.confined || scope.unsure) return false
  const variable = /^\$(?:\{(\w+)\}|(\w+))$/.exec(target)
  if (variable) return scope.temporary.includes(variable[1] ?? variable[2])
  const parts = target.replace(/\/+$/, '').split('/')
  if (!/^[\w/.+=@-]+$/.test(target) || parts.includes('..')) return false
  if (target.startsWith('/')) {
    const names = (path: string) => path.split('/').filter((part) => part && part !== '.')
    const scratch = names(scope.scratch ?? '')
    const path = names(target)
    return (
      scratch.length > 0 &&
      path.length > scratch.length &&
      scratch.every((part, at) => part === path[at])
    )
  }
  return !scope.cwdUnknown && RULES.cacheFolders.includes(parts.at(-1) ?? '')
}

/** Names that the shell gives a value itself. */
const SHELLS_OWN = ['PWD', 'OLDPWD', 'REPLY', '_']

/**
 * Note `NAME=value` when the value is a new folder of `mktemp -d` or may go
 * itself. `command` must set the variable once, here, and after that only read
 * it: `read NAME`, `for NAME in`, `${NAME:=x}` and a second `NAME=` all give it
 * another value, and one that was read before may have had a value already.
 */
function rememberTemporary(word: string, command: string, scope: Scope) {
  const [, name, value] = /^(\w+)=([\s\S]*)$/.exec(word) ?? []
  if (!name || SHELLS_OWN.includes(name)) return
  const isNew = value === '$(mktemp -d)' || value === '`mktemp -d`'
  if (!isNew && (value.startsWith('$') || !mayGo(value, scope))) return
  let sets = 0
  for (const { 0: found, index } of command.matchAll(/\w+/g)) {
    if (found !== name) continue
    const before = command.slice(0, index)
    const after = command.slice(index + name.length)
    if (after.startsWith('=')) sets++
    // Part of a path: `/tmp` beside a variable `tmp`.
    else if (before.endsWith('/')) continue
    else if (!sets || after.startsWith(':') || !/\$\{?$/.test(before)) return
  }
  if (sets === 1) scope.temporary = [...scope.temporary, name]
}

const outside = (target: string, scope: Scope) =>
  // Where a name only the shell can fill in leads is the sandbox's to guard.
  !(scope.confined && /^[^~]*[$%`{]/.test(target)) &&
  outsideWorkspace(target, scope.roots, scope.cwdUnknown)

function firstOutside(targets: string[], scope: Scope): string | undefined {
  return (targets.length ? targets : ['.']).find((t) => outside(t, scope))
}

/**
 * Whether this segment moves the shell to a directory not known to be inside
 * `scope`: `cd`/`pushd`/`Set-Location` to an outside, home or unresolvable
 * target, a bare `cd` (home), `cd -`, or `popd`.
 */
function changesToUnknownDir(words: string[], scope: Scope): boolean {
  switch (commandName(words[0])) {
    case 'popd':
    case 'pop-location':
      return true
    case 'cd':
    case 'chdir':
    case 'pushd':
    case 'set-location':
    case 'sl':
    case 'push-location': {
      const target = words
        .slice(1)
        .filter((a) => !a.startsWith('-') && !/^\/[a-zA-Z]$/.test(a))
        .pop()
      if (target === undefined) return true
      const t = target.replace(/^["']+|["']+$/g, '')
      return t === '' || t === '-' || outside(t, scope)
    }
    default:
      return false
  }
}

const READS_INPUT = 'runs a script read from input, which cannot be checked'
const PS_UNCHECKABLE = 'runs a PowerShell command that cannot be checked'
const PS_VALUE_OPTIONS = [
  '-executionpolicy',
  '-ep',
  '-windowstyle',
  '-workingdirectory',
  '-wd',
  '-configurationname',
  '-version',
  '-inputformat',
  '-outputformat',
  '-psconsolefile',
]
const PS_SWITCHES = [
  '-noprofile',
  '-nop',
  '-noexit',
  '-noe',
  '-nologo',
  '-nol',
  '-noninteractive',
  '-noni',
  '-sta',
  '-mta',
]

function checkSegment(
  words: string[],
  workspace: Scope,
  depth: number,
  piped: boolean
): string | null {
  const cmd = commandName(words[0])
  const args = words.slice(1)
  const lower = args.map((a) => a.toLowerCase())

  if (Object.prototype.hasOwnProperty.call(RULES.uncertainCommands, cmd)) {
    return RULES.uncertainCommands[cmd]
  }
  if (Object.prototype.hasOwnProperty.call(RULES.alwaysAskCommands, cmd)) {
    return RULES.alwaysAskCommands[cmd]
  }
  if (Object.prototype.hasOwnProperty.call(RULES.inlineInterpreters, cmd)) {
    const code = inlineCode(args, RULES.inlineInterpreters[cmd])?.toLowerCase()
    if (code !== undefined) {
      if (!workspace.confined) return INLINE_CODE
      return RULES.inlineDeletes.some((d) => code.includes(d))
        ? 'deletes files from code given on the command line'
        : null
    }
  }
  if (RULES.inlineShells.includes(cmd)) {
    const at = lower.findIndex(
      (a) => a.startsWith('-') && !a.startsWith('--') && a.includes('c')
    )
    if (at === -1 || args[at + 1] === undefined) {
      // The script comes from a pipe, here-doc or here-string, or stdin.
      return piped || lower.some((a) => a.startsWith('<<') || a === '-s')
        ? READS_INPUT
        : null
    }
    return reasonAtDepth(args[at + 1], workspace, depth + 1)
  }
  if (cmd === 'cmd') {
    const at = lower.findIndex((a) => a === '/c' || a === '/k')
    if (at === -1) return piped ? READS_INPUT : null
    return reasonAtDepth(args.slice(at + 1).join(' '), workspace, depth + 1)
  }
  if (RULES.powershells.includes(cmd)) {
    if (
      lower.some(
        (a) =>
          ['-e', '-ec', '-en', '-enc', '-encodedcommand'].includes(a) ||
          a.startsWith('-encodedc')
      )
    ) {
      return 'runs an encoded PowerShell command, which cannot be checked'
    }
    const at = lower.findIndex((a) => a === '-c' || a.startsWith('-com'))
    if (at !== -1) {
      return reasonAtDepth(args.slice(at + 1).join(' '), workspace, depth + 1)
    }
    if (lower.some((a) => a.length >= 2 && '-file'.startsWith(a))) return null
    // `pwsh -NoProfile "Remove-Item ..."`: the first word that is not an option
    // starts the command, and the rest of the line belongs to it.
    for (let k = 0; k < lower.length; k++) {
      const a = lower[k]
      if (!a.startsWith('-')) {
        return reasonAtDepth(args.slice(k).join(' '), workspace, depth + 1)
      }
      if (PS_VALUE_OPTIONS.includes(a)) k++
      else if (!PS_SWITCHES.includes(a)) return PS_UNCHECKABLE
    }
    return piped ? READS_INPUT : null
  }

  switch (cmd) {
    case 'rm':
    case 'unlink':
    case 'shred':
    case 'remove-item':
    case 'ri': {
      // Recursive or not, a target outside the workspace is asked about.
      const { recursive, targets } = deletionFlags(args, false)
      const t = targets.find((x) => outside(x, workspace))
      if (t) return outsideReason(words, t, 'deletes')
      // Inside it too, a delete that cannot be taken back is worth one look:
      // shredding, or recursive and forced.
      if (cmd === 'shred') return '`shred` destroys file contents beyond recovery'
      if (recursive && forced(lower) && !allMayGo(args, targets, workspace)) {
        return `\`${words.join(' ')}\` deletes recursively and forcibly`
      }
      return null
    }
    case 'del':
    case 'erase': {
      if (lower.includes('/s')) return '`del /s` deletes recursively'
      const { targets } = deletionFlags(args, true)
      const t = targets.find((x) => outside(x, workspace))
      return t ? outsideReason(words, t, 'deletes') : null
    }
    case 'rd':
    case 'rmdir': {
      const { recursive, targets } = deletionFlags(args, true)
      const slashS = lower.includes('/s')
      if (!(slashS || recursive)) return null
      const t = firstOutside(targets, workspace)
      if (t) return outsideReason(words, t, 'deletes')
      const quiet =
        (slashS && lower.includes('/q')) || (recursive && forced(lower))
      return quiet ? `\`${words.join(' ')}\` deletes recursively without asking` : null
    }
    case 'xargs': {
      const inner = xargsCommand(args)
      if (!inner) return null
      const name = commandName(inner)
      return RULES.deleteCommands.includes(name)
        ? `\`xargs ${name}\` deletes paths read from input`
        : null
    }
    case 'find': {
      const deletes = lower.some(
        (a, i) =>
          a === '-delete' ||
          (['-exec', '-execdir', '-ok', '-okdir'].includes(a) &&
            lower[i + 1] !== undefined &&
            RULES.deleteCommands.includes(commandName(lower[i + 1])))
      )
      if (!deletes) return null
      const starts: string[] = []
      let i = 0
      // find's own leading options (-H, -L, -P, -O3, -D debugopts) come
      // before the start points; they must not end the list early.
      while (i < args.length && /^-(?:[HLP]|O\d*)$/.test(args[i])) i++
      if (args[i] === '-D') i += 2
      for (; i < args.length; i++) {
        const a = args[i]
        if (a.startsWith('-') || a === '(' || a === '!') break
        starts.push(a)
      }
      const t = firstOutside(starts, workspace)
      return t
        ? outsideReason(words, t, 'deletes under')
        : '`find` with a delete action removes every match'
    }
    case 'git': {
      const sub = gitSubcommand(lower)
      if (sub === -1) return null
      const rest = lower.slice(sub + 1)
      const has = (f: string) => rest.includes(f)
      const name = lower[sub]
      if (name === 'reset' && has('--hard')) {
        return '`git reset --hard` discards uncommitted work'
      }
      if (name === 'clean') {
        const short = rest
          .filter((a) => a.startsWith('-') && !a.startsWith('--'))
          .map((a) => a.replace(/^-+/, ''))
          .join('')
        if (short.includes('f') || has('--force')) {
          return '`git clean` deletes untracked files'
        }
      }
      // Original case: `-D`/`-S`/`-W` differ from their lowercase forms.
      const raw = args.slice(sub + 1)
      if (
        name === 'checkout' &&
        (has('--') ||
          has('.') ||
          has('--force') ||
          rest.some(
            (a) => /^-[a-z]*f[a-z]*$/.test(a) || a.startsWith('--pathspec-from-file')
          ))
      ) {
        return '`git checkout` of paths discards uncommitted changes'
      }
      if (name === 'restore') {
        const staged = raw.includes('--staged') || raw.includes('-S')
        const worktree = raw.includes('--worktree') || raw.includes('-W')
        if (!staged || worktree) {
          return '`git restore` discards uncommitted changes'
        }
      }
      if (
        name === 'branch' &&
        (raw.some((a) => /^-[a-zA-Z]*D[a-zA-Z]*$/.test(a)) ||
          (has('--delete') &&
            (has('--force') || rest.some((a) => /^-[a-z]*f[a-z]*$/.test(a)))))
      ) {
        return '`git branch -D` deletes a branch that may be unmerged'
      }
      if (name === 'stash' && (rest[0] === 'drop' || rest[0] === 'clear')) {
        return '`git stash drop` discards stashed changes'
      }
      if (
        name === 'rebase' &&
        !has('--continue') &&
        !has('--abort') &&
        !has('--quit')
      ) {
        return '`git rebase` rewrites history'
      }
      if (name === 'filter-branch' || name === 'filter-repo') {
        return `\`git ${name}\` rewrites history`
      }
      if (
        name === 'push' &&
        (has('--force') ||
          rest.some(
            (a) =>
              /^-[a-z]*f[a-z]*$/.test(a) ||
              a.startsWith('--force-with-lease') ||
              a.startsWith('--mirror') ||
              a.startsWith('+')
          ))
      ) {
        return '`git push --force` rewrites remote history'
      }
      if (
        name === 'push' &&
        (has('--delete') ||
          rest.some((a) => /^-[a-z]*d[a-z]*$/.test(a) || /^:./.test(a)))
      ) {
        return '`git push --delete` removes a remote branch'
      }
      // Reflog expiry and immediate pruning drop the safety net that lets
      // reset/rebase mistakes be recovered.
      if (name === 'reflog' && (rest[0] === 'expire' || rest[0] === 'delete')) {
        return '`git reflog expire` discards recovery history'
      }
      if (
        name === 'gc' &&
        rest.some((a) => a === '--prune=now' || a === '--prune=all')
      ) {
        return '`git gc --prune=now` deletes unreachable commits'
      }
      if (name === 'update-ref' && has('-d')) {
        return '`git update-ref -d` deletes a ref'
      }
      return null
    }
    case 'dd':
      return lower.some((a) => a.startsWith('of=/dev/'))
        ? '`dd` writes to a raw device'
        : null
    case 'format':
      return args[0] && isDrive(args[0]) ? '`format` erases a drive' : null
    default:
      if (cmd === 'mkfs' || cmd.startsWith('mkfs.')) {
        return '`mkfs` formats a filesystem'
      }
      return null
  }
}

/** Throws where no reading makes sense of `command`. */
function reasonAtDepth(
  command: string,
  workspace: Scope,
  depth: number
): string | null {
  if (depth > MAX_DEPTH) return TOO_DEEP
  // A backslash is an escape in POSIX shells and a path separator on Windows, a
  // backtick an escape in PowerShell and a substitution elsewhere, and the
  // command line does not say which. Read it every way; one finding something
  // is enough, and one that makes no sense of it was not the right one.
  const readings: Reading[] = ['plain']
  if (command.includes('\\')) readings.push('posix')
  if (command.includes('`')) readings.push('powershell')
  let unread: unknown
  let read = false
  for (const reading of readings) {
    try {
      const reason = reasonForReading(command, workspace, depth, reading, 0)
      if (reason) return reason
      read = true
    } catch (error) {
      unread ??= error
    }
  }
  if (!read) throw unread
  return null
}

/** Throws where `command` makes no sense read as `reading`. */
function reasonForReading(
  command: string,
  workspace: Scope,
  depth: number,
  reading: Reading,
  blocks: number
): string | null {
  if (blocks > MAX_BLOCKS) return TOO_DEEP
  const parsed = parse(command, reading)
  for (const body of parsed.substitutions) {
    const reason = reasonAtDepth(body, workspace, depth + 1)
    if (reason) return reason
  }
  const scope = { ...workspace }
  // One turn more than segments: a group may stand behind the last of them.
  for (let at = 0; at <= parsed.segments.length; at++) {
    for (const group of parsed.groups.filter((g) => g.at === at)) {
      const reason = reasonForReading(group.body, scope, depth, reading, blocks + 1)
      if (reason) return reason
    }
    const segment = parsed.segments[at]
    const words = segment ? stripPrefixes(segment.words) : []
    if (!words.length) {
      for (const word of segment?.words ?? []) rememberTemporary(word, command, scope)
      continue
    }
    const reason = checkSegment(words, scope, depth, segment.piped)
    if (reason) return reason
    if (changesToUnknownDir(words, scope)) scope.cwdUnknown = true
  }
  const lowerCommand = command.toLowerCase()
  if (lowerCommand.includes(']::delete(')) {
    return 'deletes through .NET, which cannot be checked'
  }
  const phrase = RULES.sqlPhrases.find((p) => lowerCommand.includes(p))
  return phrase ? `runs \`${phrase.toUpperCase()}\`` : null
}

/**
 * Why `command` looks destructive (or cannot be checked), or null.
 * `workspace` is the approved scope: one root or several (a project and its
 * scratch folder, a chat's workspace). Deleting inside any of them is
 * ordinary work; with none, every absolute path counts as outside.
 *
 * `confined`: a sandbox keeps the shell inside the scope, so what the text
 * cannot tell (code on the command line, a path in a variable) is not asked
 * about for that alone. `scratch`: the run's own folder for temporary work.
 */
export function destructiveCommandReason(
  command: string,
  workspace: string | DeletionScope,
  { confined = false, scratch }: { confined?: boolean; scratch?: string } = {}
): string | null {
  const scope: Scope = {
    roots: typeof workspace === 'string' ? [workspace] : workspace,
    cwdUnknown: false,
    confined,
    scratch,
    temporary: [],
    unsure: leadsElsewhere(command),
  }
  try {
    return reasonAtDepth(command, scope, 0)
  } catch (error) {
    return `could not be parsed (${(error as Error).message}), so it cannot be checked; resend it in plain shell syntax (balanced quotes, no inline code or eval)`
  }
}
