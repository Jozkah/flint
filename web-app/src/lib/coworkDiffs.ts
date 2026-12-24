import type { CoworkTurn, SubagentRun } from '@/types/coworkSession'

export type CoworkDiffOperation = {
  diff: string
  /** Who made the change: the run, a subagent, or the user by hand. */
  source: 'main' | 'subagent' | 'user'
  sourceName?: string
}

export type CoworkFileDiff = {
  path: string
  additions: number
  deletions: number
  operations: CoworkDiffOperation[]
}

/** Gutter markers for focused edit/write lines in the agent's diff output. */
export function changedLines(diff: CoworkFileDiff | undefined): Record<number, { added: boolean; removed: boolean }> {
  const lines: Record<number, { added: boolean; removed: boolean }> = {}
  if (!diff) return lines
  for (const operation of diff.operations) {
    for (const text of operation.diff.split('\n')) {
      const match = /^([+-])\s+(\d+)\s*\|/.exec(text)
      if (!match) continue
      const line = Number(match[2])
      if (!Number.isSafeInteger(line) || line < 1) continue
      const marker = lines[line] ?? { added: false, removed: false }
      if (match[1] === '+') marker.added = true
      else marker.removed = true
      lines[line] = marker
    }
  }
  return lines
}

/** One spelling per file or folder, so two paths to it compare equal. */
const fileKey = (path: string) =>
  path
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^[a-zA-Z]:/, (d) => d.toLowerCase())

/**
 * The files and folders a finished `git restore` or `git checkout -- <path>`
 * put back to their committed or staged state. Only the plain forms: a call
 * this cannot read for certain undoes nothing here, because a change that is
 * still counted is a smaller mistake than one that is hidden.
 */
function undonePaths(turn: CoworkTurn): string[] {
  if (turn.name !== 'git' || turn.isError || turn.status === 'running') return []
  const call = turn.args as { program?: unknown; args?: unknown; cwd?: unknown } | undefined
  if (!Array.isArray(call?.args) || (call.program ?? 'git') !== 'git') return []
  const [command, ...rest] = call.args.map(String)
  const dashes = rest.indexOf('--')
  let paths: string[]
  if (command === 'checkout') {
    // Without the `--` the word could be a branch.
    if (dashes < 0 || rest.slice(0, dashes).some((a) => a !== 'HEAD')) return []
    paths = rest.slice(dashes + 1)
  } else if (command === 'restore') {
    const before = (dashes < 0 ? rest : rest.slice(0, dashes))
      .join('\n')
      .replace(/^(--source|-s)\n/m, '--source=')
      .split('\n')
      .filter(Boolean)
    const flags = before.filter((a) => a.startsWith('-'))
    const known = ['--source=HEAD', '--worktree', '-W', '--staged', '-S']
    if (flags.some((f) => !known.includes(f))) return []
    const staged = flags.some((f) => f === '--staged' || f === '-S')
    if (staged && !flags.some((f) => f === '--worktree' || f === '-W')) return []
    paths = before.filter((a) => !a.startsWith('-'))
    if (dashes >= 0) paths.push(...rest.slice(dashes + 1))
  } else return []

  const cwd = typeof call.cwd === 'string' ? call.cwd.trim() : ''
  return paths.map((path) => {
    const absolute = /^([a-zA-Z]:)?[\\/]/.test(path)
    const full = cwd && !absolute ? `${cwd}/${path.replace(/^\.[\\/]/, '')}` : path
    return fileKey(full).replace(/\/+\.?$/, '')
  })
}

/** Commits or stages: what was edited before it survives a later undo. */
function keepsEdits(turn: CoworkTurn): boolean {
  const args = turn.args as { args?: unknown; command?: unknown } | undefined
  if (turn.name === 'git') {
    return Array.isArray(args?.args) && ['add', 'stage', 'commit', 'stash'].includes(String(args.args[0]))
  }
  return (
    turn.name === 'bash' &&
    typeof args?.command === 'string' &&
    /\bgit(\s+-C\s+("[^"]*"|'[^']*'|\S+)|\s+-\S+)*\s+(add|stage|commit|stash)\b/.test(args.command)
  )
}

/**
 * One agent's turns without the edits it undid again through Git. Adding every
 * edit up made the count of changed files only ever go up, and list files with
 * no change left in them.
 */
function withoutUndone(turns: CoworkTurn[]): CoworkTurn[] {
  let kept: CoworkTurn[] = []
  let safe = 0
  for (const turn of turns) {
    if (turn.role === 'tool') {
      const undone = undonePaths(turn)
      if (undone.length > 0) {
        kept = kept.filter((t, i) => {
          const path = (t.args as { path?: unknown } | undefined)?.path
          if (i < safe || (t.name !== 'edit' && t.name !== 'write') || typeof path !== 'string') return true
          const key = fileKey(path)
          return !undone.some((u) => key === u || key.startsWith(`${u}/`))
        })
      }
      if (keepsEdits(turn)) safe = kept.length
    }
    kept.push(turn)
  }
  return kept
}

function addOperation(
  files: Map<string, CoworkFileDiff>,
  turn: CoworkTurn,
  source: CoworkDiffOperation['source'],
  sourceName?: string
) {
  if (
    turn.role !== 'tool' ||
    (turn.name !== 'write' && turn.name !== 'edit') ||
    turn.isError ||
    turn.status === 'running' ||
    !turn.diff
  ) {
    return
  }
  if (!turn.args || typeof turn.args !== 'object') return

  const path = (turn.args as Record<string, unknown>).path
  if (typeof path !== 'string' || !path.trim()) return

  const lines = turn.diff.split('\n')
  const additions = lines.filter((line) => line.startsWith('+ ')).length
  const deletions = lines.filter((line) => line.startsWith('- ')).length
  const operation: CoworkDiffOperation = sourceName
    ? { diff: turn.diff, source, sourceName }
    : { diff: turn.diff, source }
  // One row per file however it was spelled; the first spelling is shown.
  const key = fileKey(path)
  const current = files.get(key)

  if (current) {
    current.additions += additions
    current.deletions += deletions
    current.operations.push(operation)
    return
  }

  files.set(key, { path, additions, deletions, operations: [operation] })
}

export function collectCodeFileDiffs(
  turns: CoworkTurn[],
  subagents: SubagentRun[],
  /** Saves the user made in the Code panel, in the order they were made. */
  userEdits: readonly { writtenPath: string; diff?: string }[] = []
): CoworkFileDiff[] {
  const files = new Map<string, CoworkFileDiff>()

  for (const turn of withoutUndone(turns)) {
    addOperation(files, turn, 'main')
  }

  for (const run of subagents) {
    for (const turn of withoutUndone(run.turns)) {
      addOperation(files, turn, 'subagent', run.name)
    }
  }

  for (const edit of userEdits) {
    if (!edit.diff || !edit.writtenPath.trim()) continue
    addOperation(
      files,
      {
        role: 'tool',
        name: 'write',
        args: { path: edit.writtenPath },
        diff: edit.diff,
        status: 'done',
      } as unknown as CoworkTurn,
      'user'
    )
  }

  return [...files.values()]
}

/**
 * The row a focus request names: an exact path first, then one path ending
 * with the other (a tool's absolute path against Git's repository-relative
 * one), compared with `/` separators and without case on Windows drives.
 */
export function findFocusedRow(
  ids: readonly string[],
  focusPath: string
): string | null {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '')
  const want = norm(focusPath)
  const pathOf = (id: string) => norm(id.slice(id.indexOf(':') + 1))
  const exact = ids.find((id) => pathOf(id) === want)
  if (exact) return exact
  const lower = want.toLowerCase()
  return (
    ids.find((id) => {
      const have = pathOf(id).toLowerCase()
      return (
        (lower.endsWith(`/${have}`) || have.endsWith(`/${lower}`)) &&
        have.length > 0
      )
    }) ?? null
  )
}
