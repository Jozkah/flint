/** AH-029/AH-030: a run that stopped getting anywhere is stopped. */
import { describe, expect, it } from 'vitest'
import {
  canonicalKey,
  classifyStableFailure,
  detectLoop,
  loopFinalTurnNote,
  loopStopMessage,
  loopStopNotice,
  MISSING_PATH_HINT,
  SHELL_FAILURE_BUDGET,
  type ObservedCall,
} from '../runLoopGuard'

const call = (over: Partial<ObservedCall> = {}): ObservedCall => ({
  tool: 'read',
  input: { path: 'a.ts' },
  ...over,
})

// One refused bash call that touched .jan is the model's to recover from: it
// comes back as that call's error and the run keeps going.
it('does not stop a run for one or two .jan refusals', () => {
  const denied = call({
    tool: 'bash',
    input: { command: 'ls -la .jan; npm view next version' },
    failed: true,
    error:
      "tool 'bash' is denied: .jan is the agent's own state directory and is hidden. This call was not run; the run continues.",
  })
  expect(detectLoop([denied])).toEqual({ tripped: false })
  expect(
    detectLoop([denied, call({ tool: 'bash', input: { command: 'npm view next version' } })])
  ).toEqual({ tripped: false })
  expect(detectLoop([denied, denied])).toEqual({ tripped: false })
})

it('lets ordinary work through', () => {
  expect(
    detectLoop([
      call({ input: { path: 'a.ts' } }),
      call({ tool: 'edit', input: { path: 'a.ts', text: '1' }, path: 'a.ts', after: '1' }),
      call({ tool: 'edit', input: { path: 'a.ts', text: '2' }, path: 'a.ts', after: '12' }),
      call({ tool: 'bash', input: { command: 'npm test' } }),
    ])
  ).toEqual({ tripped: false })
})

it('stops tiny sequential reads instead of inching through one file forever', () => {
  const page = (offset: number) =>
    call({ input: { path: 'ChatInput.tsx', offset, limit: 5 } })

  expect(detectLoop([page(200), page(205), page(210)])).toEqual({ tripped: false })
  expect(detectLoop([page(200), page(205), page(210), page(215)])).toMatchObject({
    tripped: true,
    reason: 'progressive-read',
  })
})

it('stops the real transcript pattern that reopens the same offset for five more lines', () => {
  const page = (limit: number) =>
    call({ input: { path: 'ChatInput.tsx', offset: 3560, limit } })

  expect(detectLoop([page(200), page(205), page(210)])).toEqual({ tripped: false })
  expect(detectLoop([page(200), page(205), page(210), page(215)])).toMatchObject({
    tripped: true,
    reason: 'progressive-read',
  })
})

it('allows useful read windows and deliberate large expansions', () => {
  const page = (offset: number, limit: number) =>
    call({ input: { path: 'a.ts', offset, limit } })

  expect(detectLoop([page(1, 200), page(201, 200), page(401, 200), page(601, 200)])).toEqual({
    tripped: false,
  })
  expect(detectLoop([page(10, 5), page(80, 5), page(160, 5), page(250, 5)])).toEqual({
    tripped: false,
  })
  expect(detectLoop([page(1, 100), page(1, 250), page(1, 500), page(1, 900)])).toEqual({
    tripped: false,
  })
})

it('stops the second failure after the shell said not to retry', () => {
  const nul = (n: number) =>
    call({
      tool: 'bash',
      input: { command: `go build ./... ${n}` },
      failed: true,
      error: `open NUL: Access is denied ${n}\n[device_path: ... Report it to the user rather than retrying.]`,
    })
  expect(detectLoop([nul(1)])).toEqual({ tripped: false })
  const verdict = detectLoop([nul(1), call(), nul(2)])
  expect(verdict.tripped && verdict.reason).toBe('failing-shell')
})

it('stops the second failure after the toolchain note said the program cannot run', () => {
  const blocked = (n: number) =>
    call({
      tool: 'bash',
      input: { command: `node --version ${n}` },
      failed: true,
      error: `node : The term 'node' is not recognized as the name of a cmdlet\n[sandbox: \`node\` is installed at C:\\Program Files\\nodejs\\node.exe but this sandbox cannot run it: its folder does not grant ALL APPLICATION PACKAGES read and execute, so the sandbox is not allowed to run it. Tell the user that node is not available in the sandbox until they run icacls in an elevated terminal and restart the app.]`,
    })
  expect(detectLoop([blocked(1)])).toEqual({ tripped: false })
  const verdict = detectLoop([blocked(1), call(), blocked(2)])
  expect(verdict.tripped && verdict.reason).toBe('failing-shell')
})

it('stops a repeated Node test-runner hang after two tries and names shell and remedy', () => {
  const hung = (timeout: number) =>
    call({
      tool: 'bash',
      input: { command: 'node --test', timeout },
      failed: true,
      error:
        `ERROR: command timed out after ${timeout}s and was terminated.\n` +
        "[cause: Node's test runner starts one child process per test file, and inside this " +
        'Windows sandbox that spawn never returns. do not run the same command again.\n' +
        'remedy: run `node --test --test-isolation=none <files>`. This shell is powershell ' +
        '(PowerShell syntax).]',
    })
  expect(detectLoop([hung(20)])).toEqual({ tripped: false })
  // A longer timeout is not a different attempt.
  const verdict = detectLoop([hung(20), hung(60)])
  expect(verdict.tripped).toBe(true)
  if (!verdict.tripped) return
  expect(verdict.reason).toBe('failing-shell')
  expect(verdict.detail).toContain('test runner cannot start in the sandbox')
  expect(verdict.detail).toContain('powershell')
  expect(verdict.detail).toContain('--test-isolation=none')
})

it('does not count a NUL refusal, which is offered as an unsandboxed retry', () => {
  const refused = (n: number) =>
    call({
      tool: 'bash',
      input: { command: `go build ./... ${n}` },
      failed: true,
      error: `open NUL: Access is denied ${n}\n[device_path_sandbox_refused: ... Do not retry the same command inside the sandbox.]`,
    })
  expect(detectLoop([refused(1), call(), refused(2)])).toEqual({ tripped: false })
})

describe('non-transient blockers', () => {
  const dirty = (subcommand: 'checkout' | 'switch'): ObservedCall => ({
    tool: 'git',
    input: { args: [subcommand, 'feature'] },
    failed: true,
    error:
      `ERROR: git ${subcommand} feature exited with 1\n` +
      'error: Your local changes would be overwritten by checkout:\n\ta.ts\n' +
      'Please commit your changes or stash them before you switch branches.\nAborting',
  })

  it('recognises a dirty worktree as stable rather than a transient git failure', () => {
    expect(classifyStableFailure('git', dirty('checkout').error)).toBe(
      'dirty git worktree'
    )
    expect(detectLoop([dirty('checkout')])).toEqual({ tripped: false })
    expect(detectLoop([dirty('checkout'), dirty('switch')])).toMatchObject({
      tripped: true,
      reason: 'failing-tool',
    })
  })

  it('stops a second sandbox retry when Flint explicitly said access must change first', () => {
    const blocked = (command: string): ObservedCall => ({
      tool: 'bash',
      input: { command },
      failed: true,
      error:
        "EPERM: operation not permitted, lstat 'C:\\\\'\n" +
        '[sandbox: files under your home directory are not readable. ' +
        'Call request_access with the narrowest required path. ' +
        'Do not retry the same command before it is granted.]',
    })
    expect(classifyStableFailure('bash', blocked('npm install').error)).toBe(
      'access must change before retrying'
    )
    expect(detectLoop([blocked('npm install')])).toEqual({ tripped: false })
    expect(
      detectLoop([
        blocked('npm install'),
        call(),
        blocked('node npm-cli.js install'),
      ])
    ).toMatchObject({ tripped: true, reason: 'failing-shell' })
  })

  it('stops repeated PR creation when the remote base has to be refreshed', () => {
    const moved = (base: string): ObservedCall => ({
      tool: 'git',
      input: { program: 'gh', args: ['pr', 'create', '--base', base] },
      failed: true,
      error:
        `ERROR: pull request not opened: base ${base} has moved; ` +
        "fetch the target repository's current base branch before opening the pull request",
    })
    expect(classifyStableFailure('git', moved('main').error)).toBe(
      'pull request base changed'
    )
    expect(detectLoop([moved('main'), moved('main')])).toMatchObject({
      tripped: true,
      reason: 'failing-tool',
    })
  })

  it('stops repeated PR creation until the head branch is actually pushed', () => {
    const missing = (head: string): ObservedCall => ({
      tool: 'git',
      input: { program: 'gh', args: ['pr', 'create', '--head', head] },
      failed: true,
      error:
        `ERROR: pull request not opened: could not read pushed head ${head} ` +
        'from https://github.com/Jozkah/flint.git; push the branch first',
    })
    expect(classifyStableFailure('git', missing('fix/x').error)).toBe(
      'pull request head is not pushed'
    )
    expect(detectLoop([missing('fix/x'), missing('fix/x')])).toMatchObject({
      tripped: true,
      reason: 'failing-tool',
    })
  })

  it('stops repeated PR creation while merge conflicts remain unresolved', () => {
    const conflict = (): ObservedCall => ({
      tool: 'git',
      input: { program: 'gh', args: ['pr', 'create', '--head', 'fix/x'] },
      failed: true,
      error:
        'ERROR: pull request not opened: the proposed pull request does not merge cleanly, ' +
        'or its merge could not be verified: ERROR: `git merge-tree --write-tree abc def` exited with 1',
    })
    expect(classifyStableFailure('git', conflict().error)).toBe(
      'pull request has conflicts'
    )
    expect(detectLoop([conflict(), conflict()])).toMatchObject({
      tripped: true,
      reason: 'failing-tool',
    })
  })

  it('stops calling a tool again after the harness said it is unavailable', () => {
    const missingTool = (input: unknown): ObservedCall => ({
      tool: 'bash',
      input,
      failed: true,
      error:
        "not a valid call: Model tried to call unavailable tool 'bash'. Available tools: read, grep, git",
    })
    expect(classifyStableFailure('bash', missingTool({ command: 'x' }).error)).toBe(
      'tool is unavailable'
    )
    expect(
      detectLoop([
        missingTool({ command: 'x' }),
        missingTool({ command: 'y' }),
      ])
    ).toMatchObject({ tripped: true, reason: 'failing-shell' })
  })

  it('stops retrying git mutations in a read-only or unrelated checkout', () => {
    const blocked = (cwd: string, error: string): ObservedCall => ({
      tool: 'git',
      input: { cwd, args: ['checkout', 'feature'] },
      failed: true,
      error,
    })
    const readOnly = blocked(
      'C:/Users/Jozkah/Desktop/Coding/jan',
      "ERROR: git: `C:\\Users\\Jozkah\\Desktop\\Coding\\jan` is attached read-only, so `git checkout feature` cannot run there."
    )
    const outside = blocked(
      'C:/tmp/other',
      "ERROR: git: `C:\\tmp\\other` is outside the project folder, worktree and session workspace; git runs only there"
    )
    expect(classifyStableFailure('git', readOnly.error)).toBe(
      'git target cannot be changed here'
    )
    expect(detectLoop([readOnly, readOnly])).toMatchObject({
      tripped: true,
      reason: 'failing-tool',
    })
    // A different cwd is a different strategy and is not conflated with the first.
    expect(detectLoop([readOnly, outside])).toEqual({ tripped: false })
  })

  it('stops redispatching the same subagent after its run is already exhausted', () => {
    const exhausted = (description: string, error: string): ObservedCall => ({
      tool: 'task',
      input: { subagent_name: 'tester', description },
      failed: true,
      error,
    })
    const first = exhausted(
      'run tests',
      "The subagent 'tester' stopped at its 30-step budget without finishing."
    )
    const second = exhausted(
      'try the same tests another way',
      "The subagent 'tester' stopped at a repeating loop it could not get out of without finishing."
    )
    expect(classifyStableFailure('task', first.error)).toBe(
      'subagent exhausted its run'
    )
    expect(detectLoop([first, second])).toMatchObject({
      tripped: true,
      reason: 'failing-tool',
    })
  })
})

it('stops the same call made over and over', () => {
  expect(detectLoop([call(), call(), call()])).toEqual({ tripped: false })
  const verdict = detectLoop([call(), call(), call(), call(), call()])
  expect(verdict).toMatchObject({ tripped: true, reason: 'repeated-call' })
})

it('lets the same call poll something that keeps changing', () => {
  const poll = (result: string) => call({ failed: false, result })
  const growing = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(poll)
  expect(detectLoop(growing)).toEqual({ tripped: false })
  const stuck = Array.from({ length: 5 }, () => poll('same'))
  expect(detectLoop(stuck)).toMatchObject({ tripped: true, reason: 'repeated-call' })
})

it('is not fooled by a different spelling of the same call', () => {
  expect(canonicalKey({ tool: 'read', input: { a: 1, b: 2 } })).toBe(
    canonicalKey({ tool: 'read', input: { b: 2, a: 1 } })
  )
  const verdict = detectLoop([
    call({ input: { path: 'a.ts', mode: 'r' } }),
    call({ input: { mode: 'r', path: 'a.ts' } }),
    call({ input: { path: ' a.ts ', mode: 'r' } }),
    call({ input: { mode: 'r', path: ' a.ts ' } }),
    call({ input: { path: 'a.ts', mode: 'r' } }),
  ])
  expect(verdict).toMatchObject({ tripped: true, reason: 'equivalent-call' })
})

it('stops a call that keeps failing the same way', () => {
  const failing = (input: unknown) =>
    call({ tool: 'bash', input, failed: true, error: 'command not found' })
  const verdict = detectLoop([
    failing({ command: 'foo 1' }),
    failing({ command: 'foo 2' }),
    failing({ command: 'foo 3' }),
  ])
  expect(verdict).toMatchObject({ tripped: true, reason: 'repeated-failure' })
})

describe('failures that say nothing', () => {
  // What a PowerShell search without a hit came back with, whatever it looked for.
  const nothing =
    "[shell: PowerShell (powershell). Use PowerShell syntax: `2>$null` / `| Out-Null` to discard output (not cmd's `2>nul`), `$env:NAME` for variables, `;` to chain.]\n\n[exit 1]"
  const bash = (command: string, failed: boolean, result = 'ok') =>
    call({ tool: 'bash', input: { command }, failed, ...(failed ? { error: nothing } : { result }) })

  it('are not the same error when the commands are different', () => {
    expect(
      detectLoop([
        bash('Get-Process -Name java -EA 0', true),
        bash('Get-ChildItem . -Filter .gitconfig -EA 0', true),
        bash('Get-Process -Id 43048 -EA 0', true),
        bash('findstr /c:"x" a.txt', true),
      ])
    ).toEqual({ tripped: false })
  })

  it('still stop a run that sends the same command again and again', () => {
    const again = bash('findstr /c:"x" a.txt', true)
    expect(detectLoop([again, again, again])).toMatchObject({
      tripped: true,
      reason: 'repeated-failure',
      detail: 'bash failed 3 times the same way',
    })
  })
})

it('forgets a failure once the same call has worked', () => {
  const poll = (failed: boolean, result = '') =>
    call({
      tool: 'bash',
      input: { command: 'curl -f localhost:3000' },
      failed,
      ...(failed ? { error: 'connection refused' } : { result }),
    })
  // Not up yet, up, down for a restart: a server that is asked about, not a loop.
  expect(detectLoop([poll(true), poll(true), poll(false, 'v1'), poll(true)])).toEqual({ tripped: false })
  expect(detectLoop([poll(true), poll(true), poll(true)])).toMatchObject({
    tripped: true,
    reason: 'repeated-failure',
  })
})

it('does not count two different failures as a repeat', () => {
  expect(
    detectLoop([
      call({ tool: 'bash', input: { command: 'a' }, failed: true, error: 'x' }),
      call({ tool: 'bash', input: { command: 'b' }, failed: true, error: 'y' }),
      call({ tool: 'bash', input: { command: 'c' }, failed: true, error: 'z' }),
    ])
  ).toEqual({ tripped: false })
})

it('stops an edit/revert cycle, but not a file being built up', () => {
  const write = (n: number, after: string) =>
    call({ tool: 'edit', input: { path: 'a.ts', n }, path: 'a.ts', after })

  expect(
    detectLoop([write(1, 'A'), write(2, 'B'), write(3, 'A'), write(4, 'B')])
  ).toMatchObject({ tripped: true, reason: 'no-progress' })

  expect(
    detectLoop([write(1, 'A'), write(2, 'AB'), write(3, 'ABC'), write(4, 'ABCD')])
  ).toEqual({ tripped: false })
})

it('stops delegation that keeps delegating', () => {
  expect(
    detectLoop([call({ tool: 'task', input: { name: 'x' }, depth: 3 })])
  ).toMatchObject({ tripped: true, reason: 'recursive-delegation' })
  expect(
    detectLoop([call({ tool: 'task', input: { name: 'x' }, depth: 1 })])
  ).toEqual({ tripped: false })
})

it('gives the same verdict on the same history, so a restart agrees with itself', () => {
  const history = [call(), call(), call(), call(), call()]
  expect(detectLoop(history)).toEqual(detectLoop([...history]))
})

it('tells the model to stop rather than to try again', () => {
  const verdict = detectLoop([call(), call(), call(), call(), call()])
  const message = loopStopMessage(verdict as never)
  expect(message).toContain('not making progress')
  expect(message).toContain('wait for instructions')
})

it('tells the user, in their terms, why the run stopped', () => {
  const notice = loopStopNotice({
    tripped: true,
    reason: 'shell-failure-budget',
    detail: '8 shell commands failed in this run',
  } as never)
  expect(notice).toBe(
    '8 shell commands failed in this run, so Flint stopped the run. The last ' +
      'reply says what it was trying to do and what got in the way. Answer it, ' +
      'or change the request, to carry on.'
  )
  expect(notice).not.toMatch(/Say what you were trying|wait for instructions/)
})

describe('policy refusals', () => {
  const denied = (path: string): ObservedCall => ({
    tool: 'write',
    input: { path },
    failed: true,
    error: "tool 'write' was refused: that path is outside the workspace",
  })

  it('allow a model a few refusals while it looks for another way', () => {
    expect(detectLoop([denied('a'), denied('b'), denied('c')])).toEqual({ tripped: false })
  })

  it('still stop a model that keeps hitting the same refusal', () => {
    const calls = ['a', 'b', 'c', 'd', 'e', 'f'].map(denied)
    expect(detectLoop(calls).tripped).toBe(true)
  })

  it('do not spend the shell failure budget', () => {
    const shellDenied = (n: number): ObservedCall => ({
      tool: 'bash',
      input: { command: `cmd ${n}` },
      failed: true,
      error: `[sandbox: blocked write ${n}]`,
    })
    expect(detectLoop([1, 2, 3, 4, 5].map(shellDenied))).toEqual({ tripped: false })
  })

  it('stop a run that keeps probing different blocked paths', () => {
    const probes = Array.from({ length: 15 }, (_, n) =>
      call({
        tool: n % 2 ? 'bash' : 'read',
        input: n % 2 ? { command: `cat /x${n}` } : { path: `/x${n}` },
        failed: true,
        error: `[sandbox: blocked access to /x${n}]`,
      })
    )
    expect(detectLoop(probes.slice(0, 14))).toEqual({ tripped: false })
    expect(detectLoop(probes)).toMatchObject({
      tripped: true,
      reason: 'denial-budget',
    })
  })
})

describe('stable failure counts', () => {
  const dirty = (cwd = '/repo'): ObservedCall => ({
    tool: 'git',
    input: { cwd, args: ['checkout', 'main'] },
    failed: true,
    error:
      'error: Your local changes to the following files would be overwritten by checkout',
  })
  const gitOk = (cwd = '/repo', args = ['stash']): ObservedCall => ({
    tool: 'git',
    input: { cwd, args },
    failed: false,
  })

  it('still trips on two blockers with nothing succeeding between them', () => {
    expect(detectLoop([dirty(), dirty()])).toMatchObject({
      tripped: true,
      reason: 'failing-tool',
    })
  })

  it('does not blame a later blocker on one a success cleared', () => {
    expect(detectLoop([dirty(), gitOk(), dirty()])).toEqual({ tripped: false })
  })

  it('keeps counting when the success was in a different checkout', () => {
    expect(detectLoop([dirty('/a'), gitOk('/b'), dirty('/a')])).toMatchObject({
      tripped: true,
    })
  })

  it('scopes tool-unavailable by the tool the error names', () => {
    const missing = (name: string): ObservedCall => ({
      tool: 'invalid',
      input: { name },
      failed: true,
      error: `not a valid call: Model tried to call unavailable tool '${name}'. Available tools: read`,
    })
    expect(detectLoop([missing('bash'), missing('git')])).toEqual({
      tripped: false,
    })
    expect(detectLoop([missing('bash'), missing('bash')])).toMatchObject({
      tripped: true,
    })
  })
})

describe('a run that keeps missing project paths', () => {
  const miss = (path: string, tool = 'read'): ObservedCall =>
    call({
      tool,
      input: { path },
      failed: true,
      error: `ERROR: File not found: ${path}. Relative paths resolve against your workspace (C:/data/sessions/s1).`,
    })

  it('is stopped with the advice that relative paths do not reach the project', () => {
    const verdict = detectLoop([
      miss('lib/db.ts'),
      miss('app/api/sets/route.ts'),
      miss('components/add-card-dialog.tsx'),
      miss('app/layout.tsx'),
      miss('package.json'),
    ])
    expect(verdict).toMatchObject({ tripped: true, hint: MISSING_PATH_HINT })
    const note = loopFinalTurnNote(verdict as never)
    expect(note).toContain('absolute path of the project folder')
    expect(note).toContain('never request access to the workspace itself')
    expect(loopStopNotice(verdict as never)).toContain('absolute path')
  })

  it('does not add the advice to a stop that was not about missing paths', () => {
    const failing = call({ tool: 'edit', failed: true, error: 'ERROR: old_string not found' })
    const verdict = detectLoop([failing, failing, failing, failing, failing])
    expect(verdict.tripped).toBe(true)
    expect((verdict as { hint?: string }).hint).toBeUndefined()
    expect(loopFinalTurnNote(verdict as never)).not.toContain('absolute path of the project')
  })

  it('is not stopped by a single miss', () => {
    expect(detectLoop([miss('lib/db.ts'), call({ failed: false, result: 'ok' })])).toEqual({
      tripped: false,
    })
  })
})

// A run of 90 minutes was summed up 27 times. After each summary it looked at
// its notes, as at the start, and the fifth time it was stopped for repeating
// itself. Two of its subagents had ended the same way.
describe('calls that were folded into a summary', () => {
  const folded = (one: ObservedCall): ObservedCall => ({ ...one, folded: true })
  const notes = (over: Partial<ObservedCall> = {}) =>
    call({ tool: 'memory_list', input: {}, failed: false, result: 'none', ...over })
  const read = (path: string, over: Partial<ObservedCall> = {}) =>
    call({ tool: 'read', input: { path }, failed: false, result: `what ${path} says`, ...over })
  const missing = (over: Partial<ObservedCall> = {}) =>
    read('old.js', { failed: true, error: 'ERROR: File not found: old.js', result: undefined, ...over })

  /** `one`, and after it something new, `times` over; all but the last round folded. */
  const rounds = (times: number, one: () => ObservedCall, next: (n: number) => string) =>
    Array.from({ length: times }, (_, n) => [one(), read(next(n))]).flatMap((round, n) =>
      n < times - 1 ? round.map(folded) : round
    )

  it('are not repeated when the run makes them again after new work', () => {
    expect(detectLoop(rounds(8, notes, (n) => `f${n}`))).toEqual({ tripped: false })
    // Where the model still sees them, they are.
    const inView = rounds(8, notes, (n) => `f${n}`).map((one) => ({ ...one, folded: false }))
    expect(detectLoop(inView)).toMatchObject({ tripped: true, reason: 'repeated-call' })
  })

  it('nor is a failure the model no longer knows of', () => {
    expect(detectLoop(rounds(6, missing, (n) => `f${n}`))).toEqual({ tripped: false })
    const inView = rounds(6, missing, (n) => `f${n}`).map((one) => ({ ...one, folded: false }))
    expect(detectLoop(inView)).toMatchObject({ tripped: true, reason: 'repeated-failure' })
  })

  // In a small window every few steps are folded, and a loop is longer than that.
  it('still count in a run that does nothing new', () => {
    expect(detectLoop(rounds(4, notes, () => 'same'))).toEqual({ tripped: false })
    expect(detectLoop(rounds(6, notes, () => 'same'))).toMatchObject({
      tripped: true,
      reason: 'repeated-call',
    })
  })

  it('still count toward what a whole run may fail at', () => {
    const failing = (n: number) =>
      call({ tool: 'bash', input: { command: `make part${n}` }, failed: true, error: `part${n} broke` })
    const calls = Array.from({ length: SHELL_FAILURE_BUDGET }, (_, n) => [
      folded(failing(n)),
      folded(read(`f${n}`)),
    ]).flat()
    expect(detectLoop(calls.slice(0, -2))).toEqual({ tripped: false })
    expect(detectLoop(calls)).toMatchObject({ tripped: true, reason: 'shell-failure-budget' })
  })
})
