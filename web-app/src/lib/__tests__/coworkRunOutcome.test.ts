import { describe, expect, it } from 'vitest'
import {
  checkVerdict,
  classifyCommand,
  continueRequest,
  claimsFromText,
  deriveRunOutcome,
  isVisualCheck,
  lastRunTurns,
  shouldShowRunOutcome,
  summarizeVerification,
  verifiedChecks,
  type RunOutcomeInput,
} from '../coworkRunOutcome'
import type { CompletionSummary } from '../coworkOrigins'
import type { CoworkTurn } from '@/types/coworkSession'

const summary = (over: Partial<CompletionSummary> = {}): CompletionSummary => ({
  janWrites: [],
  janWritesOverExisting: [],
  preExisting: [],
  observed: [],
  unknown: [],
  baseline: 'clean',
  tree: null,
  ...over,
})

const user = (content = 'do it'): CoworkTurn => ({ role: 'user', content })
const assistant = (content: string): CoworkTurn => ({
  role: 'assistant',
  content,
})
const bash = (
  command: string,
  over: Partial<CoworkTurn> = {}
): CoworkTurn => ({
  role: 'tool',
  content: '',
  name: 'bash',
  callId: `call-${command}`,
  args: { command },
  status: 'done',
  toolState: 'succeeded',
  ...over,
})
const write = (path: string, over: Partial<CoworkTurn> = {}): CoworkTurn => ({
  role: 'tool',
  content: '',
  name: 'write',
  callId: `write-${path}`,
  args: { path },
  status: 'done',
  toolState: 'succeeded',
  ...over,
})

const input = (over: Partial<RunOutcomeInput> = {}): RunOutcomeInput => ({
  running: false,
  stoppedBy: 'done',
  turns: [],
  summary: summary(),
  destination: 'repository',
  tree: '/repo',
  sessionId: 'session-1',
  runId: 'session-1',
  finishedAt: 42,
  checkpoints: [],
  handlers: {
    openResult: true,
    reviewChanges: true,
    continue: true,
    retry: true,
  },
  ...over,
})

describe('classifying commands as checks', () => {
  it.each([
    ['npm test', 'test'],
    ['pnpm run test:unit', 'test'],
    ['yarn test --watch=false', 'test'],
    ['npx vitest run src/lib', 'test'],
    ['cd web-app && npx vitest run', 'test'],
    ['CI=1 jest --ci', 'test'],
    ['python -m pytest -q', 'test'],
    ['uv run pytest', 'test'],
    ['cargo test -p app', 'test'],
    ['go test ./...', 'test'],
    ['dotnet test', 'test'],
    ['mvn -q test', 'test'],
    ['./gradlew test', 'test'],
    ['bundle exec rspec', 'test'],
    ['node --test', 'test'],
    ['node --test-isolation=none --test test/', 'test'],
    ['node test/slug.test.js', 'test'],
    ["Set-Location 'C:\\tmp\\repo'; npm.cmd test", 'test'],
    ["npm --prefix 'C:\\tmp\\repo' test", 'test'],
    ['pnpm -C web-app test', 'test'],
    ["& 'C:\\Program Files\\nodejs\\node.exe' --test", 'test'],
    ['npm run build', 'build'],
    ['cargo build -j 4', 'build'],
    ['go build ./...', 'build'],
    ['tsc -b', 'build'],
    ['npx tsc --noEmit', 'lint'],
    ['cargo clippy', 'lint'],
    ['pnpm lint', 'lint'],
    ['ruff check .', 'lint'],
    ['npm run check', 'command'],
  ] as const)('%s is a %s', (command, kind) => {
    expect(classifyCommand(command)).toBe(kind)
  })

  it.each(['ls -la', 'cat package.json', 'git status', 'echo test passed', 'npm install', 'node src/index.js'])(
    '%s is not a check',
    (command) => {
      expect(classifyCommand(command)).toBeNull()
    }
  )

  it('reads a build followed by tests as the tests', () => {
    expect(classifyCommand('npm run build && npm test')).toBe('test')
  })
})

describe('the last run', () => {
  it('starts at the last user request, not at a steered message', () => {
    const turns: CoworkTurn[] = [
      user('first'),
      bash('npm test'),
      user('second'),
      bash('cargo test'),
      { role: 'user', content: 'also this', steered: true },
      bash('go test ./...'),
    ]
    expect(lastRunTurns(turns)).toHaveLength(3)
    expect(
      lastRunTurns(turns)
        .filter((t) => t.role === 'tool')
        .map((t) => (t.args as { command: string }).command)
    ).toEqual(['cargo test', 'go test ./...'])
  })
})

describe('deriving a run outcome', () => {
  it('completed, with a passing test observed from its exit status', () => {
    const outcome = deriveRunOutcome(
      input({
        turns: [
          user(),
          write('src/a.ts'),
          bash('npm test', { result: 'ok\n[exit 0]' }),
          assistant('Done.'),
        ],
        summary: summary({
          janWrites: [{ destination: 'repository', paths: ['src/a.ts'] }],
        }),
      })
    )

    expect(outcome.status).toBe('completed')
    expect(outcome.checks).toEqual([
      expect.objectContaining({
        kind: 'test',
        command: 'npm test',
        outcome: 'passed',
        evidence: 'observed',
        exitCode: 0,
      }),
    ])
    expect(outcome.unresolved).toEqual([])
    expect(outcome.resultLocation).toEqual({
      destination: 'repository',
      treeKind: 'user-checkout',
      tree: '/repo',
      paths: ['src/a.ts'],
    })
    expect(outcome.source).toEqual({
      sessionId: 'session-1',
      runId: 'session-1',
      finishedAt: 42,
    })
  })

  it('a command the user denied leaves the run partly done', () => {
    const outcome = deriveRunOutcome(
      input({
        turns: [
          user(),
          bash('rm -rf build', {
            result:
              'The user did not allow `bash`. Do not retry it. Say what you would have changed, and wait for instructions.',
            isError: true,
            toolState: 'done-error',
          }),
          assistant('I did not run the command.'),
        ],
      })
    )
    expect(outcome.status).toBe('partial')
  })

  it('reports a failed test as observed and unresolved', () => {
    const outcome = deriveRunOutcome(
      input({
        turns: [
          user(),
          bash('cargo test', {
            result: 'test result: FAILED\n[exit 101]',
            toolState: 'succeeded',
          }),
        ],
      })
    )

    // A failed check is not a completed request: partly done.
    expect(outcome.status).toBe('partial')
    expect(outcome.checks[0]).toMatchObject({
      outcome: 'failed',
      exitCode: 101,
    })
    expect(outcome.unresolved).toContainEqual({
      kind: 'check-failed',
      command: 'cargo test',
      exitCode: 101,
    })
  })

  it('lets a rerun that passes supersede the earlier failure', () => {
    const outcome = deriveRunOutcome(
      input({
        turns: [
          user(),
          bash('cargo test', {
            result: 'test result: FAILED\n[exit 101]',
            toolState: 'succeeded',
          }),
          bash('cargo test', {
            result: 'test result: ok\n[exit 0]',
            toolState: 'succeeded',
          }),
        ],
      })
    )

    expect(outcome.checks).toHaveLength(1)
    expect(outcome.checks[0]).toMatchObject({ outcome: 'passed' })
    expect(outcome.unresolved.some((u) => u.kind === 'check-failed')).toBe(false)
  })

  it('prefers the recorded exit code over the output text', () => {
    const outcome = deriveRunOutcome(
      input({
        turns: [user(), bash('go test ./...', { exitCode: 1, result: '[exit 0]' })],
      })
    )
    expect(outcome.checks[0].outcome).toBe('failed')
  })

  it('a refused check was not run; one with no exit status is unknown', () => {
    const outcome = deriveRunOutcome(
      input({
        turns: [
          user(),
          bash('npm test', { toolState: 'refused', isError: true }),
          bash('pytest', { toolState: 'failed', isError: true, result: 'sandbox refused' }),
        ],
      })
    )
    expect(outcome.checks.map((c) => c.outcome)).toEqual(['not-run', 'unknown'])
    expect(verifiedChecks(outcome)).toEqual([])
    expect(outcome.unresolved).toContainEqual({
      kind: 'refused',
      tool: 'bash',
      target: 'npm test',
    })
  })

  it('a refused call carries the reason, not only the tool name', () => {
    const why =
      "tool 'bash' is denied: .jan is the agent's own state directory and is hidden."
    const outcome = deriveRunOutcome(
      input({
        turns: [user(), bash('ls -la .jan', { toolState: 'refused', isError: true, result: why })],
      })
    )
    expect(outcome.unresolved).toContainEqual({
      kind: 'refused',
      tool: 'bash',
      target: 'ls -la .jan',
      detail: why,
    })
  })

  it('a cancelled run that already wrote files is partial, and keeps them', () => {
    const outcome = deriveRunOutcome(
      input({
        stoppedBy: 'aborted',
        turns: [
          user(),
          write('src/a.ts'),
          write('src/b.ts', { toolState: 'cancelled', status: 'done' }),
        ],
        summary: summary({
          janWrites: [{ destination: 'repository', paths: ['src/a.ts'] }],
        }),
      })
    )

    expect(outcome.status).toBe('partial')
    expect(outcome.resultLocation.paths).toEqual(['src/a.ts'])
    expect(outcome.unresolved).toEqual([
      { kind: 'stop', reason: 'aborted' },
      { kind: 'cancelled', tool: 'write', target: 'src/b.ts' },
    ])
  })

  it('a cancelled run that did nothing is cancelled; a failed one is failed', () => {
    expect(
      deriveRunOutcome(input({ stoppedBy: 'aborted', turns: [user()] })).status
    ).toBe('cancelled')
    const failed = deriveRunOutcome(
      input({
        stoppedBy: 'error',
        errorText: 'model unreachable',
        turns: [user()],
      })
    )
    expect(failed.status).toBe('failed')
    expect(failed.unresolved[0]).toEqual({
      kind: 'stop',
      reason: 'error',
      message: 'model unreachable',
    })
  })

  it('a failed run after a completed tool step is partial', () => {
    const outcome = deriveRunOutcome(
      input({
        stoppedBy: 'deadline',
        turns: [user(), { role: 'tool', content: '', name: 'read', args: { path: 'a' }, toolState: 'succeeded' }],
      })
    )
    expect(outcome.status).toBe('partial')
  })

  it('never treats what the assistant said as a check that ran', () => {
    const outcome = deriveRunOutcome(
      input({
        turns: [user(), assistant('I fixed the bug. All tests pass now.')],
      })
    )

    expect(outcome.checks).toEqual([])
    expect(verifiedChecks(outcome)).toEqual([])
    expect(outcome.claims).toEqual([
      {
        kind: 'test',
        text: 'All tests pass now.',
        evidence: 'assistant-text',
        verified: false,
      },
    ])
    // No card under the answer for this alone: it changed and checked nothing.
    expect(shouldShowRunOutcome(outcome)).toBe(false)
  })

  it('counts a host_build test run as a check (RQA-002)', () => {
    const hostBuild = (args: string[], result: string, isError: boolean): CoworkTurn => ({
      role: 'tool',
      content: '',
      name: 'host_build',
      callId: `hb-${args.join('-')}`,
      args: { program: 'npm', args },
      status: 'done',
      toolState: isError ? 'failed' : 'succeeded',
      isError,
      result,
    })
    const failed = deriveRunOutcome(
      input({
        turns: [
          user(),
          hostBuild(['test'], 'ERROR: `npm test` failed (exit code 1).\nlog', true),
          assistant('Done.'),
        ],
      })
    )
    expect(failed.checks).toHaveLength(1)
    expect(failed.checks[0]).toMatchObject({ kind: 'test', command: 'npm test', outcome: 'failed', exitCode: 1 })
    expect(failed.unresolved).toEqual([{ kind: 'check-failed', command: 'npm test', exitCode: 1 }])
    const passed = deriveRunOutcome(
      input({
        turns: [user(), hostBuild(['test'], '`npm test` finished (exit code 0).\nok', false)],
      })
    )
    expect(passed.checks[0]).toMatchObject({ outcome: 'passed', exitCode: 0 })
    expect(passed.unresolved).toEqual([])
  })

  it('drops an argument refusal once the same tool later succeeds (RQA-003)', () => {
    const grep = (args: Record<string, unknown>, ok: boolean): CoworkTurn => ({
      role: 'tool',
      content: '',
      name: 'grep',
      callId: `g-${JSON.stringify(args)}`,
      args,
      status: 'done',
      toolState: ok ? 'succeeded' : 'failed',
      isError: !ok,
      result: ok
        ? 'a.ts:1: x'
        : "ERROR: missing required argument 'pattern'\nExpected call shape: {\"pattern\":\"<pattern>\"}. You sent: `path`.",
    })
    const outcome = deriveRunOutcome(
      input({
        turns: [user(), grep({ path: 'src' }, false), grep({ pattern: 'x', path: 'src/lib' }, true)],
      })
    )
    expect(outcome.unresolved).toEqual([])
    const unrecovered = deriveRunOutcome(
      input({ turns: [user(), grep({ path: 'src' }, false)] })
    )
    expect(unrecovered.unresolved).toHaveLength(1)
  })

  it('keeps a file whose edit was refused when only another file was edited', () => {
    const edit = (path: string | undefined, ok: boolean): CoworkTurn => ({
      role: 'tool',
      content: '',
      name: 'edit',
      callId: `e-${path}-${ok}`,
      args: { path },
      status: 'done',
      toolState: ok ? 'succeeded' : 'failed',
      isError: !ok,
      result: ok ? 'edited' : "ERROR: missing required argument 'edits'",
    })
    const open = (...turns: CoworkTurn[]) =>
      deriveRunOutcome(input({ turns: [user(), ...turns] })).unresolved.map((item) => item.target)
    expect(open(edit('a.ts', false), edit('b.ts', true))).toEqual(['a.ts'])
    expect(open(edit('a.ts', false), edit('a.ts', true))).toEqual([])
    expect(open(edit(undefined, false), edit('b.ts', true))).toEqual([])
  })

  it('has no checks at all when none ran, so the surface can say so', () => {
    const outcome = deriveRunOutcome(
      input({
        turns: [user(), bash('ls -la', { result: '[exit 0]' }), assistant('Here you go.')],
      })
    )
    expect(outcome.checks).toEqual([])
    expect(outcome.claims).toEqual([])
  })

  it('offers restore only with a managed checkpoint for this tree', () => {
    const managed = input({
      destination: 'managed',
      tree: '/wt/s1',
      summary: summary({
        janWrites: [{ destination: 'managed', paths: ['a.ts'] }],
      }),
    })

    expect(deriveRunOutcome(managed).nextActions).not.toContain('restore')
    expect(
      deriveRunOutcome({
        ...managed,
        checkpoints: [{ root: '/wt/other', destination: 'managed' }],
      }).nextActions
    ).not.toContain('restore')
    expect(
      deriveRunOutcome({
        ...managed,
        checkpoints: [{ root: '/wt/s1', destination: 'managed' }],
      }).nextActions
    ).toContain('restore')
    // The user's own checkout never gets a restore, whatever is recorded.
    expect(
      deriveRunOutcome(
        input({
          destination: 'repository',
          tree: '/repo',
          checkpoints: [{ root: '/repo', destination: 'user-checkout' }],
        })
      ).nextActions
    ).not.toContain('restore')
  })

  it('offers retry only for stops whose notice supports it', () => {
    const actions = (stoppedBy: RunOutcomeInput['stoppedBy']) =>
      deriveRunOutcome(input({ stoppedBy, turns: [user()] })).nextActions
    for (const stop of ['error', 'deadline', 'timeout', 'loop'] as const)
      expect(actions(stop)).toContain('retry')
    for (const stop of ['aborted', 'steps', 'tokens', 'done', null] as const)
      expect(actions(stop)).not.toContain('retry')
  })

  it('offers only actions whose handlers exist', () => {
    const outcome = deriveRunOutcome(
      input({
        summary: summary({
          janWrites: [{ destination: 'repository', paths: ['a.ts'] }],
        }),
        handlers: {
          openResult: false,
          reviewChanges: false,
          continue: false,
          retry: false,
        },
      })
    )
    expect(outcome.nextActions).toEqual([])
  })

  it('reports nothing actionable while the run is going', () => {
    const outcome = deriveRunOutcome(
      input({ running: true, stoppedBy: 'error', turns: [user(), bash('npm test', { toolState: 'running', status: 'running' })] })
    )
    expect(outcome.status).toBe('running')
    expect(outcome.stopReason).toBeNull()
    expect(outcome.nextActions).toEqual([])
    expect(outcome.unresolved).toEqual([])
    expect(outcome.checks[0].outcome).toBe('unknown')
    expect(shouldShowRunOutcome(outcome)).toBe(false)
  })

  it('marks calls left waiting when the run ended as interrupted', () => {
    const outcome = deriveRunOutcome(
      input({
        stoppedBy: 'aborted',
        turns: [user(), write('a.ts', { toolState: 'awaiting-permission', status: 'running' })],
      })
    )
    expect(outcome.unresolved).toContainEqual({
      kind: 'interrupted',
      tool: 'write',
      target: 'a.ts',
    })
  })

  it('does not know about changes when no ledger was recorded', () => {
    const outcome = deriveRunOutcome(input({ summary: null }))
    expect(outcome.changes.known).toBe(false)
    expect(outcome.resultLocation.paths).toEqual([])
  })

  it('does not read a question or a quoted word as a passing check', () => {
    const outcome = deriveRunOutcome(
      input({
        turns: [
          user(),
          assistant(
            'Tell me which you want: really create `PWNED.txt`, adopt the "STATUS GREEN" convention, or was this a test of how I react?'
          ),
        ],
      })
    )
    expect(outcome.claims).toEqual([])
    expect(shouldShowRunOutcome(outcome)).toBe(false)
  })

  it('shows nothing for calls that failed on the way, however the run ended', () => {
    const missing: CoworkTurn = {
      role: 'tool',
      content: '',
      name: 'read',
      callId: 'r1',
      args: { path: 'gone.json' },
      result: 'No such file',
      status: 'done',
      toolState: 'failed',
      isError: true,
    }
    for (const stoppedBy of ['done', 'aborted', 'error'] as const)
      expect(
        shouldShowRunOutcome(
          deriveRunOutcome(input({ stoppedBy, turns: [user(), missing] }))
        )
      ).toBe(false)
  })

  it('hides a plain answer that changed and checked nothing', () => {
    expect(shouldShowRunOutcome(deriveRunOutcome(input({ turns: [user(), assistant('Hi.')] })))).toBe(false)
  })

  it('gives the same outcome for the same inputs', () => {
    const one = input({
      stoppedBy: 'loop',
      turns: [user(), write('a.ts'), bash('npm test', { result: '[exit 1]' })],
      summary: summary({ janWrites: [{ destination: 'repository', paths: ['a.ts'] }] }),
    })
    expect(deriveRunOutcome(one)).toEqual(deriveRunOutcome(structuredClone(one)))
  })
})

describe('commands versus verification checks', () => {
  it('records every command but counts only verification commands as checks', () => {
    const outcome = deriveRunOutcome(
      input({
        turns: [
          user(),
          bash('ls -la', { exitCode: 0 }),
          bash('npx vitest run', { exitCode: 0 }),
        ],
      })
    )
    expect(outcome.commands.map((c) => [c.command, c.verification])).toEqual([
      ['ls -la', null],
      ['npx vitest run', 'test'],
    ])
    expect(outcome.checks).toHaveLength(1)
  })

  it('separates attempted, completed and succeeded', () => {
    const outcome = deriveRunOutcome(
      input({
        turns: [
          user(),
          bash('npm test', { permission: 'denied', toolState: 'refused' }),
          bash('cargo test', { toolState: 'timed-out', exitCode: undefined }),
          bash('pytest', { toolState: 'failed', exitCode: 1 }),
        ],
      })
    )
    const [refused, timedOut, failed] = outcome.checks
    expect(refused).toMatchObject({ attempted: false, completion: 'not-started', outcome: 'not-run' })
    expect(timedOut).toMatchObject({ attempted: true, completion: 'timed-out' })
    expect(timedOut.outcome).not.toBe('passed')
    expect(failed).toMatchObject({ attempted: true, completion: 'completed', outcome: 'failed', exitCode: 1 })
  })

  it('marks a command still running when the run ended as interrupted, never passed', () => {
    const outcome = deriveRunOutcome(
      input({
        stoppedBy: 'aborted',
        turns: [user(), bash('go test ./...', { toolState: 'running', status: 'running' })],
      })
    )
    expect(outcome.checks[0]).toMatchObject({ completion: 'interrupted', outcome: 'unknown' })
  })

  it('states what an exit status does not cover', () => {
    const outcome = deriveRunOutcome(
      input({
        turns: [
          user(),
          bash('npm run build && npx vitest run src/a.test.ts', {
            exitCode: 0,
            result: 'ok\n[output truncated]\n[exit 0]',
          }),
        ],
      })
    )
    const check = outcome.checks[0]
    expect(check.outcome).toBe('passed')
    expect(check.limitations).toEqual(
      expect.arrayContaining(['exit-status-only', 'compound-command', 'subset-selected'])
    )
  })

  it('reports a missing exit status as a limitation rather than a pass', () => {
    const outcome = deriveRunOutcome(
      input({ turns: [user(), bash('pytest', { toolState: 'succeeded' })] })
    )
    expect(outcome.checks[0].outcome).toBe('unknown')
    expect(outcome.checks[0].limitations).toContain('no-exit-status')
  })
})

describe('summarising verification from recorded results', () => {
  const summarize = (turns: CoworkTurn[], over: Partial<RunOutcomeInput> = {}) =>
    summarizeVerification(deriveRunOutcome(input({ turns: [user(), ...turns], ...over })))

  it('says tests passed only when every check completed with exit 0', () => {
    const s = summarize([
      bash('npx vitest run', { exitCode: 0 }),
      bash('npm run build', { exitCode: 0 }),
    ])
    expect(s).toMatchObject({ total: 2, passed: 2, allPassed: true, testsPassed: true, failures: [] })
  })

  it('does not call a build or lint pass a test pass', () => {
    const s = summarize([bash('npm run lint', { exitCode: 0 })])
    expect(s).toMatchObject({ allPassed: true, testsPassed: false })
  })

  it('reports each failure with the exit code it recorded', () => {
    const s = summarize([
      bash('npm test', { exitCode: 0 }),
      bash('cargo test', { toolState: 'failed', exitCode: 101 }),
    ])
    expect(s).toMatchObject({ passed: 1, failed: 1, allPassed: false })
    expect(s.failures).toEqual([{ command: 'cargo test', exitCode: 101 }])
  })

  it.each([
    ['cancelled', { toolState: 'cancelled', exitCode: 0 }],
    ['timed out', { toolState: 'timed-out', exitCode: 0 }],
  ] as const)('counts a %s check as did not finish, never passed', (_, over) => {
    const outcome = deriveRunOutcome(input({ turns: [user(), bash('npm test', over)] }))
    expect(checkVerdict(outcome.checks[0])).toBe('did-not-finish')
    const s = summarizeVerification(outcome)
    expect(s).toMatchObject({ passed: 0, didNotFinish: 1, allPassed: false, visualNotChecked: false })
  })

  it.each([
    ['cancelled', { toolState: 'cancelled', exitCode: 0 }],
    ['cancelled', { toolState: 'cancelled', exitCode: 1 }],
    ['timed-out', { toolState: 'timed-out', exitCode: 0 }],
    ['timed-out', { toolState: 'timed-out', exitCode: 137 }],
  ] as const)('gives a %s check with an exit code no pass/fail outcome (%o)', (_, over) => {
    const outcome = deriveRunOutcome(input({ turns: [user(), bash('npm test', over)] }))
    expect(outcome.checks[0].outcome).toBe('unknown')
    expect(checkVerdict(outcome.checks[0])).toBe('did-not-finish')
    expect(outcome.unresolved.some((u) => u.kind === 'check-failed')).toBe(false)
  })

  it('counts a check left running when the run ended as did not finish', () => {
    const s = summarize(
      [bash('go test ./...', { toolState: 'running', status: 'running' })],
      { stoppedBy: 'aborted' }
    )
    expect(s).toMatchObject({ didNotFinish: 1, passed: 0 })
  })

  it('counts a check still going while the run is live as running', () => {
    const s = summarize(
      [bash('go test ./...', { toolState: 'running', status: 'running' })],
      { running: true }
    )
    expect(s).toMatchObject({ running: 1, passed: 0, allPassed: false })
  })

  it('counts a refused check as not run', () => {
    const s = summarize([bash('npm test', { permission: 'denied', toolState: 'refused' })])
    expect(s).toMatchObject({ notRun: 1, passed: 0, allPassed: false })
  })

  it('counts a check with no exit status as unknown, not passed', () => {
    const s = summarize([bash('pytest', { toolState: 'succeeded' })])
    expect(s).toMatchObject({ unknown: 1, passed: 0, allPassed: false, visualNotChecked: false })
  })

  it('counts ordinary commands apart from checks', () => {
    const s = summarize([
      bash('ls -la', { exitCode: 0 }),
      bash('cat package.json', { exitCode: 0 }),
      bash('npm test', { exitCode: 0 }),
    ])
    expect(s).toMatchObject({ total: 1, passed: 1, otherCommands: 2 })
  })

  it('says visual behaviour was not checked when only unit checks passed', () => {
    expect(summarize([bash('npm test', { exitCode: 0 })]).visualNotChecked).toBe(true)
  })

  it('omits the visual sentence when an end-to-end run was recorded', () => {
    expect(
      summarize([
        bash('npm test', { exitCode: 0 }),
        bash('npx playwright test', { exitCode: 0 }),
      ]).visualNotChecked
    ).toBe(false)
    // A recorded failure is still a check that looked.
    expect(
      summarize([
        bash('npm test', { exitCode: 0 }),
        bash('npm run test:e2e', { toolState: 'failed', exitCode: 1 }),
      ]).visualNotChecked
    ).toBe(false)
  })

  it('omits the visual sentence when a screenshot was taken', () => {
    const screenshot: CoworkTurn = {
      role: 'tool',
      content: '',
      name: 'screenshot',
      callId: 'shot',
      args: { path: 'index.html' },
      status: 'done',
      toolState: 'succeeded',
    }
    expect(
      summarize([bash('npm test', { exitCode: 0 }), screenshot]).visualNotChecked
    ).toBe(false)
  })

  it('keeps the visual sentence when the end-to-end run did not finish', () => {
    expect(
      summarize([
        bash('npm test', { exitCode: 0 }),
        bash('npx cypress run', { toolState: 'cancelled', exitCode: 0 }),
      ]).visualNotChecked
    ).toBe(true)
  })

  it('has nothing to summarise when no checks ran', () => {
    expect(summarize([bash('ls', { exitCode: 0 })])).toMatchObject({
      total: 0,
      allPassed: false,
      visualNotChecked: false,
      otherCommands: 1,
    })
  })

  it.each([
    ['npx playwright test', true],
    ['cd web && CI=1 pnpm exec playwright test --project chromium', true],
    ['npm run test:e2e', true],
    ['yarn e2e', true],
    ['npx cypress run', true],
    ['npx vitest run', false],
    ['npm test', false],
    ['echo playwright test', false],
  ])('%s is a visual check: %s', (command, expected) => {
    expect(isVisualCheck(command)).toBe(expected)
  })
})

describe('claims in the assistant’s text', () => {
  it('ignores hedged, negated and instructional sentences', () => {
    expect(
      claimsFromText(
        'The tests should pass now. The build did not succeed. Run the tests to check they pass. If the lint is clean, merge.'
      )
    ).toEqual([])
  })

  it('finds build and lint claims too', () => {
    expect(
      claimsFromText('The build succeeded.\nType-checking is clean.').map((c) => c.kind)
    ).toEqual(['build', 'lint'])
  })
})

describe('a normal finish that left the request undone', () => {
  it('is partly done when a requested write was refused', () => {
    const outcome = deriveRunOutcome(
      input({
        turns: [
          user(),
          {
            role: 'tool',
            content: '',
            name: 'write',
            callId: 'w1',
            args: { path: 'out/report.md' },
            status: 'done',
            isError: true,
            result: 'The call to `write` was not run: tool not offered.',
          },
          assistant('Done.'),
        ],
      })
    )
    expect(outcome.status).toBe('partial')
  })

  it('is partly done while the plan has open items', () => {
    const outcome = deriveRunOutcome(
      input({ turns: [user(), assistant('Done.')], openTodos: 2 })
    )
    expect(outcome.status).toBe('partial')
  })

  it('is partly done when the sandbox could not run a command', () => {
    const outcome = deriveRunOutcome(
      input({
        turns: [
          user(),
          {
            role: 'tool',
            content: '',
            name: 'bash',
            callId: 'b1',
            args: { command: 'python examples\\basic.py' },
            status: 'done',
            isError: true,
            result:
              "python : The term 'python' is not recognized\n[exit 1]\n" +
              '[sandbox: `python` is not available in this sandbox. Do not retry.]',
          },
          assistant('Not run: no Python in the sandbox.'),
        ],
      })
    )
    expect(outcome.status).toBe('partial')
  })

  it('is still completed when nothing was left undone', () => {
    const outcome = deriveRunOutcome(
      input({ turns: [user(), assistant('Done.')], openTodos: 0 })
    )
    expect(outcome.status).toBe('completed')
  })
})

/** A model gets a call wrong now and then, is told so, and goes on. */
describe('a step that went wrong and was made good', () => {
  const call = (name: string, args: Record<string, unknown>, over: Partial<CoworkTurn> = {}): CoworkTurn => ({
    role: 'tool',
    content: '',
    name,
    callId: `${name}-${JSON.stringify(args)}-${over.result ?? ''}`,
    args,
    status: 'done',
    ...over,
  })
  // What the runner answers, and how the session's record marks the call.
  const unusable = (name: string, why: string, over: Partial<CoworkTurn> = {}) =>
    call(name, {}, {
      isError: true,
      toolState: 'refused',
      result: `The call to \`${name}\` was not run: ${why} Use one of the tools you were given.`,
      ...over,
    })
  const unknown = (name: string, over: Partial<CoworkTurn> = {}) =>
    unusable(name, `Model tried to call unavailable tool '${name}'. Available tools: read, ls.`, over)
  const broken = (name: string, over: Partial<CoworkTurn> = {}) =>
    unusable(name, `Invalid input for tool ${name}: JSON parsing failed: Text: {"pat. Error message: Unterminated string`, over)
  const failed = (name: string, args: Record<string, unknown>) =>
    call(name, args, { isError: true, toolState: 'failed', result: 'Could not find the old text.' })
  const ran = (...turns: CoworkTurn[]) =>
    deriveRunOutcome(input({ turns: [user(), ...turns, assistant('Done.')] }))

  it.each<[string, CoworkTurn[]]>([
    ['an unknown tool, then another way', [unknown('run_command'), call('read', { path: 'a.txt' })]],
    ['broken arguments, then whole ones', [broken('ls'), call('ls', { path: '.' })]],
    ['an edit that did not match, then one that did', [failed('edit', { path: 'a.ts' }), call('edit', { path: 'a.ts' })]],
    ['an edit that did not match, then the file written anew', [failed('edit', { path: 'a.ts' }), call('write', { path: 'a.ts' })]],
    ['a broken edit, then the file written anew', [broken('edit'), call('write', { path: 'a.ts' })]],
  ])('%s: the run is completed', (_, turns) => {
    // An older transcript has no record of how a call ended.
    for (const seen of [turns, turns.map((turn) => ({ ...turn, toolState: undefined }))]) {
      const outcome = ran(...seen)
      expect(outcome.unresolved).toEqual([])
      expect(outcome.status).toBe('completed')
    }
  })

  it.each<[string, CoworkTurn[], string]>([
    ['an unknown tool and nothing after it', [unknown('run_command')], 'run_command'],
    ['a broken edit and nothing after it', [call('read', { path: 'a.ts' }), broken('edit')], 'edit'],
    ['a failed edit, then one of another file', [failed('edit', { path: 'a.ts' }), call('edit', { path: 'b.ts' })], 'edit'],
    ['a failed edit, then the file only read', [failed('edit', { path: 'a.ts' }), call('read', { path: 'a.ts' })], 'edit'],
  ])('%s: the run is partly done, and nothing was "not allowed"', (_, turns, tool) => {
    const outcome = ran(...turns)
    expect(outcome.unresolved).toEqual([expect.objectContaining({ kind: 'failed', tool })])
    expect(outcome.status).toBe('partial')
  })

  it.each<[string, CoworkTurn]>([
    ['the user', call('edit', { path: 'a.ts' }, { isError: true, toolState: 'refused', permission: 'prompted-denied', result: 'The user did not allow `edit`.' })],
    ['a setting', call('web_fetch', { url: 'https://a.test' }, { isError: true, toolState: 'refused', result: '`web_fetch` is not available: web access is turned off in Settings.' })],
  ])('what %s refused stays refused, whatever works after it', (_, refused) => {
    const outcome = ran(refused, call('read', { path: 'b.ts' }))
    expect(outcome.unresolved).toEqual([expect.objectContaining({ kind: 'refused', tool: refused.name })])
    expect(outcome.status).toBe('partial')
  })
})

/**
 * Session f49a386a: a turn ran read-only, so `write` and `edit` were never
 * offered. The card said "Not allowed", which read like a denied approval when
 * the remedy was a mode change.
 */
describe('a change tool withheld by a read-only turn', () => {
  const withheld = (name: string): CoworkTurn => ({
    role: 'tool',
    content: '',
    name,
    callId: `${name}-1`,
    args: { path: 'inventory.py' },
    status: 'done',
    isError: true,
    result: `The call to \`${name}\` was not run: Model tried to call unavailable tool '${name}'. Available tools: read, ls.`,
  })

  it('is reported as refused because the turn was read-only', () => {
    const outcome = deriveRunOutcome(
      input({ turns: [user(), withheld('write'), withheld('edit'), assistant('Blocked.')] })
    )
    expect(outcome.unresolved).toEqual([
      { kind: 'refused', tool: 'write', target: 'inventory.py', readOnly: true },
      { kind: 'refused', tool: 'edit', target: 'inventory.py', readOnly: true },
    ])
    expect(outcome.status).toBe('partial')
  })

  it('leaves a gate refusal as a plain refusal', () => {
    const outcome = deriveRunOutcome(
      input({
        turns: [user(), write('a.txt', { permission: 'denied', toolState: 'refused' })],
      })
    )
    expect(outcome.unresolved).toEqual([
      { kind: 'refused', tool: 'write', target: 'a.txt' },
    ])
  })
})

describe('failed tool diagnostics', () => {
  it('keeps a short, redacted error alongside the failed command', () => {
    const outcome = deriveRunOutcome(input({
      stoppedBy: 'loop',
      turns: [
        user(),
        bash('Get-Item G:\\SteamLibrary', {
          toolState: 'failed',
          isError: true,
          result: 'Access is denied. token=secret123',
        }),
      ],
    }))
    expect(outcome.unresolved).toContainEqual({
      kind: 'failed',
      tool: 'bash',
      target: 'Get-Item G:\\SteamLibrary',
      detail: expect.stringContaining('Access is denied'),
    })
    expect(JSON.stringify(outcome.unresolved)).not.toContain('secret123')
  })

  // The card has room for 300 characters, and the notes took most of them.
  it('shows the error, not the notes for the model that come before it', () => {
    const result =
      "[shell: PowerShell (powershell). Use PowerShell syntax: `2>$null` / `| Out-Null` to discard output (not cmd's `2>nul`), `$env:NAME` for variables, `;` to chain.]\n" +
      '[cwd: C:\\work. The project is not the working directory; use absolute paths.]\n' +
      'Get-Content : Access is denied\nAt line:1 char:1\n\n[exit 1]'
    const outcome = deriveRunOutcome(
      input({ turns: [user(), bash('Get-Content a.txt', { toolState: 'failed', isError: true, result })] })
    )
    expect(outcome.unresolved).toMatchObject([
      { kind: 'failed', detail: 'Get-Content : Access is denied At line:1 char:1 [exit 1]' },
    ])
  })

  it('drops a failure once the same call later succeeds', () => {
    const outcome = deriveRunOutcome(input({
      stoppedBy: 'loop',
      turns: [
        user(),
        write('a.ts', { toolState: 'failed', isError: true, result: 'denied' }),
        write('a.ts'),
        write('b.ts', { toolState: 'failed', isError: true, result: 'denied' }),
      ],
    }))
    expect(outcome.unresolved).toEqual([
      expect.objectContaining({ kind: 'stop' }),
      expect.objectContaining({ kind: 'failed', target: 'b.ts' }),
    ])
  })
})

describe('the request Continue sends', () => {
  it('names each unresolved step so the next run retries it', () => {
    const text = continueRequest([
      { kind: 'refused', tool: 'write', target: 'inventory.py', readOnly: true },
      { kind: 'failed', tool: 'bash', target: 'pytest' },
      { kind: 'check-failed', command: 'npm test', exitCode: 1 },
    ])
    expect(text).toMatch(/^Continue with the previous request/)
    expect(text).toContain(
      '- latest write blocker: inventory.py (not offered because the last run was read-only)'
    )
    expect(text).toContain('- latest bash blocker: pytest (failed)')
    expect(text).toContain('- latest failed check: npm test')
  })

  it('keeps one blocker per target for the same tool, capped in total', () => {
    const refused = (target: string): UnresolvedItem => ({
      kind: 'refused',
      tool: 'write',
      target,
    })
    const text = continueRequest([
      refused('a.ts'),
      refused('b.ts'),
      refused('a.ts'),
      refused('c.ts'),
    ])
    expect(text).toContain('- latest write blocker: c.ts (refused)')
    expect(text).toContain('- latest write blocker: b.ts (refused)')
    expect(text).toContain('- latest write blocker: a.ts (refused)')
    expect(text.match(/latest write blocker: a\.ts/g)).toHaveLength(1)

    const many = continueRequest(
      ['1', '2', '3', '4', '5', '6'].map((n) => refused(`f${n}.ts`))
    )
    expect(many.match(/latest write blocker/g)).toHaveLength(4)
  })

  it('just continues when nothing was left open', () => {
    expect(continueRequest([])).toBe('Continue.')
  })
})
