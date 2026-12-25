import { describe, expect, it } from 'vitest'
import { changedLines, collectCodeFileDiffs } from '@/lib/coworkDiffs'
import type { CoworkTurn, SubagentRun } from '@/hooks/useCoworkSessions'

const edit = (
  path: unknown,
  diff: string,
  extra: Partial<CoworkTurn> = {}
): CoworkTurn => ({
  role: 'tool',
  content: '',
  name: 'edit',
  args: { path },
  diff,
  status: 'done',
  ...extra,
})

describe('collectCodeFileDiffs', () => {
  it('locates added and removed line markers for the code gutter', () => {
    const [file] = collectCodeFileDiffs(
      [edit('src/a.ts', '-    2 | old\n+    2 | new\n+    3 | added')],
      []
    )
    expect(changedLines(file)).toEqual({
      2: { added: true, removed: true },
      3: { added: true, removed: false },
    })
  })
  it('groups repeated main-agent operations by path and preserves first-seen file order', () => {
    const files = collectCodeFileDiffs(
      [
        edit('src/a.ts', '-    1 | old\n+    1 | new'),
        edit('src/b.ts', '+    1 | b'),
        edit('src/a.ts', '@@ edit 1/1 @@\n+    2 | next'),
      ],
      []
    )

    expect(files.map((file) => file.path)).toEqual(['src/a.ts', 'src/b.ts'])
    expect(files[0]).toMatchObject({
      path: 'src/a.ts',
      additions: 2,
      deletions: 1,
    })
    expect(files[0].operations).toEqual([
      { diff: '-    1 | old\n+    1 | new', source: 'main' },
      { diff: '@@ edit 1/1 @@\n+    2 | next', source: 'main' },
    ])
  })
  it('includes only write/edit tool diffs and ignores path-bearing bash output', () => {
    const files = collectCodeFileDiffs(
      [
        edit('src/edit.ts', '+    1 | edit'),
        edit('src/write.ts', '+    1 | write', { name: 'write' }),
        edit('src/bash.ts', '+    1 | ignored bash diff', { name: 'bash' }),
        edit('src/assistant.ts', '+    1 | ignored assistant diff', {
          role: 'assistant',
        }),
      ],
      []
    )

    expect(files.map((file) => file.path)).toEqual([
      'src/edit.ts',
      'src/write.ts',
    ])
    expect(
      files.flatMap((file) =>
        file.operations.map((operation) => operation.diff)
      )
    ).toEqual([
      '+    1 | edit',
      '+    1 | write',
    ])
  })

  it('keeps main trace first, then subagents in current run order', () => {
    const subagents = [
      {
        runId: 'r1',
        name: 'TestsScout',
        status: 'done',
        startedAt: 1,
        endedAt: 2,
        turns: [edit('src/a.ts', '+    3 | scout')],
      },
      {
        runId: 'r2',
        name: 'DocsScout',
        status: 'done',
        startedAt: 3,
        endedAt: 4,
        turns: [edit('src/a.ts', '-    4 | docs')],
      },
    ] satisfies SubagentRun[]

    expect(
      collectCodeFileDiffs(
        [edit('src/a.ts', '+    1 | main')],
        subagents
      )[0].operations
    ).toEqual([
      { diff: '+    1 | main', source: 'main' },
      { diff: '+    3 | scout', source: 'subagent', sourceName: 'TestsScout' },
      { diff: '-    4 | docs', source: 'subagent', sourceName: 'DocsScout' },
    ])
  })

  it('ignores failed, running, malformed, pathless, and empty-diff turns', () => {
    expect(
      collectCodeFileDiffs(
        [
          edit('src/a.ts', '+    1 | ignored', { isError: true }),
          edit('src/a.ts', '+    1 | ignored', { status: 'running' }),
          edit('src/a.ts', ''),
          edit(42, '+    1 | ignored'),
          edit('', '+    1 | ignored'),
          {
            role: 'tool',
            content: '',
            name: 'edit',
            args: 'bad',
            diff: '+    1 | ignored',
            status: 'done',
          },
        ],
        []
      )
    ).toEqual([])
  })

  it('counts only focused diff lines that start with plus-space or minus-space', () => {
    expect(
      collectCodeFileDiffs(
        [
          edit(
            'src/a.ts',
            '+++ b/src/a.ts\n+    1 | focused\n+not focused\n-    2 | removed\n--- a/src/a.ts\n-not focused'
          ),
        ],
        []
      )[0]
    ).toMatchObject({ additions: 1, deletions: 1 })
  })
})

describe('edits that git undid again', () => {
  const git = (args: string[], cwd?: string, extra: Partial<CoworkTurn> = {}): CoworkTurn => ({
    role: 'tool',
    content: '',
    name: 'git',
    args: { args, ...(cwd ? { cwd } : {}) },
    status: 'done',
    ...extra,
  })
  const a = edit('C:\\work\\repo\\src\\a.ts', '-    1 | old\n+    1 | new')
  const b = edit('C:\\work\\repo\\src\\b.ts', '+    1 | b')
  const paths = (turns: CoworkTurn[]) =>
    collectCodeFileDiffs(turns, []).map((f) => f.path.split('\\').at(-1))

  it.each([
    ['restore from HEAD', ['restore', '--source=HEAD', '--', 'src/a.ts']],
    ['restore with a separate source', ['restore', '-s', 'HEAD', 'src/a.ts']],
    ['restore from the index', ['restore', 'src/a.ts']],
    ['restore of both', ['restore', '--staged', '--worktree', '--', 'src/a.ts']],
    ['checkout of a file', ['checkout', '--', 'src/a.ts']],
    ['checkout from HEAD', ['checkout', 'HEAD', '--', 'src/a.ts']],
  ])('no longer counts a file after a %s', (_name, args) => {
    expect(paths([a, b, git(args, 'C:\\work\\repo')])).toEqual(['b.ts'])
  })

  it('counts only what was edited after the undo', () => {
    const again = edit('C:/work/repo/src/a.ts', '+    1 | x\n+    2 | y')
    const [file] = collectCodeFileDiffs(
      [a, git(['restore', '--', 'src/a.ts'], 'C:\\work\\repo'), again],
      []
    )
    expect(file).toMatchObject({ additions: 2, deletions: 0 })
    expect(file.operations).toHaveLength(1)
  })

  it('undoes everything below a folder that was named', () => {
    const other = edit('C:\\work\\repo\\srcs\\c.ts', '+    1 | c')
    const turns = [a, b, other]
    expect(paths([...turns, git(['restore', 'src/'], 'C:\\work\\repo')])).toEqual(['c.ts'])
    expect(paths([...turns, git(['restore', '.'], 'C:\\work\\repo')])).toEqual([])
  })

  it('reads a relative path from where git ran', () => {
    const rel = edit('src/a.ts', '+    1 | a')
    expect(collectCodeFileDiffs([rel, git(['restore', 'src/a.ts'])], [])).toEqual([])
    expect(collectCodeFileDiffs([rel, git(['restore', 'a.ts'], 'src')], [])).toEqual([])
    expect(collectCodeFileDiffs([rel, git(['restore', 'a.ts'])], [])).toHaveLength(1)
  })

  it('keeps the same file of another working copy', () => {
    expect(paths([a, git(['restore', 'src/a.ts'], 'C:\\work\\other')])).toEqual(['a.ts'])
  })

  it.each([
    ['refused', git(['restore', 'src/a.ts'], 'C:\\work\\repo', { isError: true })],
    ['still running', git(['restore', 'src/a.ts'], 'C:\\work\\repo', { status: 'running' })],
    ['only unstaged', git(['restore', '--staged', 'src/a.ts'], 'C:\\work\\repo')],
    ['taken from another commit', git(['restore', '--source=HEAD~1', 'src/a.ts'], 'C:\\work\\repo')],
    ['switching to a branch', git(['checkout', 'src/a.ts'], 'C:\\work\\repo')],
    ['given flags this does not know', git(['restore', '--patch', 'src/a.ts'], 'C:\\work\\repo')],
    ['a gh call', { ...git(['restore', 'src/a.ts']), args: { program: 'gh', args: ['restore', 'src/a.ts'], cwd: 'C:\\work\\repo' } }],
  ])('keeps the file when the call was %s', (_name, call) => {
    expect(paths([a, call])).toEqual(['a.ts'])
  })

  // Restoring goes back to what is committed or staged, so an edit that got
  // there first is still a change of this session.
  it.each([
    ['committed', git(['commit', '-am', 'x'], 'C:\\work\\repo')],
    ['staged', git(['add', 'src/a.ts'], 'C:\\work\\repo')],
    ['committed in the shell', { ...git([]), name: 'bash', args: { command: 'git add -A; git commit -m x' } }],
    ['committed in a named folder', { ...git([]), name: 'bash', args: { command: 'git -C "C:\\\\my work\\\\repo" commit -m x' } }],
  ])('keeps an edit that was %s before the undo', (_name, kept) => {
    const later = edit('C:\\work\\repo\\src\\a.ts', '+    9 | later')
    const [file] = collectCodeFileDiffs(
      [a, kept, later, git(['restore', 'src/a.ts'], 'C:\\work\\repo')],
      []
    )
    expect(file).toMatchObject({ additions: 1, deletions: 1 })
  })

  it('does not take another git command with the same word for staging', () => {
    const worktree = { ...git([]), name: 'bash', args: { command: 'git -C "C:\\\\work\\\\repo" worktree add ../x main' } }
    expect(paths([a, worktree, git(['restore', 'src/a.ts'], 'C:\\work\\repo')])).toEqual([])
  })

  it('follows a subagent through its own undo', () => {
    const run = { name: 'fixer', turns: [a, git(['restore', 'src/a.ts'], 'C:\\work\\repo')] }
    expect(collectCodeFileDiffs([b], [run as unknown as SubagentRun])).toHaveLength(1)
  })
})
