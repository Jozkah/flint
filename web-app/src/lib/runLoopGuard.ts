/**
 * Deterministic run-loop detection shared by Chat and Cowork.
 *
 * This guard is intentionally based on observed tool calls rather than model
 * narration. If the history shows that a run is repeating work, repeatedly
 * hitting a blocker, or inching through one file in tiny windows, the harness
 * steps in before the step budget is wasted: it first tells the model to change
 * course (`takeLoopRecovery`), and stops tool use only when that did not help.
 *
 * Attempts are counted, not calls. Calls sent together in one step were all
 * chosen before any of their results came back, so however many of them fail or
 * repeat, the model has made one attempt (`ObservedCall.step`).
 */

import { uiText } from '@/lib/uiText'

export type LoopReason =
  | 'repeated-call'
  | 'equivalent-call'
  | 'repeated-failure'
  | 'progressive-read'
  | 'no-progress'
  | 'recursive-delegation'
  | 'failing-shell'
  | 'shell-failure-budget'
  | 'denial-budget'
  | 'failing-tool'

export type LoopVerdict =
  | { tripped: false }
  | { tripped: true; reason: LoopReason; detail: string; hint?: string }

export const REPEAT_LIMIT = 5
export const FAILURE_LIMIT = 3
export const SHELL_STREAK_LIMIT = 3
export const SHELL_FAILURE_BUDGET = 8
export const TOOL_FAILURE_STREAK_LIMIT = 5
export const DENIAL_LIMIT = 6
/** Total denied calls per run, however different their arguments are. */
export const DENIAL_TOTAL_LIMIT = 15
export const NO_PROGRESS_LIMIT = 2
export const DELEGATION_DEPTH_LIMIT = 3
/** Times a run is steered away from a loop before the next one stops it. */
export const MAX_LOOP_RECOVERIES = 2
/**
 * After so many new things done a run has got on, and what went wrong before
 * no longer counts. A new thing is a call that worked and was not made before.
 *
 * One shell command in five fails where something is explored or built. Counted
 * over a whole run, that ended every one of some hundred commands.
 */
export const PROGRESS = 10
/**
 * Four adjacent tiny reads, or four reads that keep the same start and reveal
 * only a few more lines each time, is not useful pagination. Both patterns were
 * observed in real transcripts and can consume dozens of turns while rereading
 * almost all of the same text.
 */
export const PROGRESSIVE_READ_LIMIT = 4
export const TINY_READ_MAX_LINES = 32
export const READ_EXPANSION_MAX_STEP = 32

const SHELL_TOOL = 'bash'
const DENIED =
  /\[sandbox:|was refused|is denied|not permitted|outside the workspace|permission_denied|sandbox_denied|access (is )?denied|UnauthorizedAccess/i

export function isDenial(error: string | undefined): boolean {
  return !!error && DENIED.test(error)
}

export type ShellFailureClass =
  | 'program not available'
  | 'needs a POSIX shell'
  | 'access denied'
  | 'blocked by the sandbox'

export function classifyShellFailure(
  error: string | undefined
): ShellFailureClass | null {
  if (!error) return null
  if (/needs a POSIX shell/i.test(error)) return 'needs a POSIX shell'
  if (
    /is not recognized as (the name of a cmdlet|an internal or external command)|command not found|CommandNotFoundException/i.test(
      error
    )
  ) {
    return 'program not available'
  }
  if (/access (is )?denied|permission denied|UnauthorizedAccess/i.test(error)) {
    return 'access denied'
  }
  if (/\[sandbox:/i.test(error)) return 'blocked by the sandbox'
  return null
}

export type StableFailureClass =
  | 'dirty git worktree'
  | 'git target cannot be changed here'
  | 'access must change before retrying'
  | 'pull request base changed'
  | 'pull request head is not pushed'
  | 'pull request has conflicts'
  | 'tool is unavailable'
  | 'toolchain unavailable in sandbox'
  | 'test runner cannot start in the sandbox'
  | 'network disabled for this run'
  | 'bash timeout exceeds limit'
  | 'subagent exhausted its run'

/**
 * Failures whose text already says that repeating the operation cannot help.
 *
 * These are intentionally semantic rather than exact-output matches: the
 * transcript showed the same blocker with different commands (`npm`, `npm.cmd`,
 * direct node), and Git PR attempts with different argument spellings. The
 * strategy needs external state to change first, so two occurrences are enough
 * to stop burning the run budget.
 */
export function classifyStableFailure(
  tool: string,
  error: string | undefined
): StableFailureClass | null {
  if (!error) return null
  if (
    tool === 'git' &&
    /would be overwritten by (?:checkout|switch)|please commit your changes or stash them before you switch branches|untracked working tree files would be overwritten/i.test(
      error
    )
  ) {
    return 'dirty git worktree'
  }
  if (
    tool === 'git' &&
    /is attached read-only, so .* cannot run there|is outside the project folder, worktree and session workspace; git runs only there/i.test(
      error
    )
  ) {
    return 'git target cannot be changed here'
  }
  if (
    tool === 'git' &&
    /pull request not opened: base .* has moved|fetch the target repository'?s current base branch before opening the pull request/i.test(
      error
    )
  ) {
    return 'pull request base changed'
  }
  if (
    tool === 'git' &&
    /pull request not opened: could not read pushed head|push the branch first/i.test(
      error
    )
  ) {
    return 'pull request head is not pushed'
  }
  if (
    tool === 'git' &&
    /pull request not opened: the proposed pull request does not merge cleanly|merge-tree .* exited with 1|resolve reported conflicts first/i.test(
      error
    )
  ) {
    return 'pull request has conflicts'
  }
  if (
    tool === 'task' &&
    /subagent .* stopped at (?:its \d+-step budget|the session token budget|the run time limit|a model stream that stopped responding|a repeating loop it could not get out of) without finishing/i.test(
      error
    )
  ) {
    return 'subagent exhausted its run'
  }
  if (
    tool === SHELL_TOOL &&
    /bash timeout \d+(?:\.\d+)?s exceeds the \d+s foreground limit[\s\S]*do not retry with a larger timeout/i.test(
      error
    )
  ) {
    return 'bash timeout exceeds limit'
  }
  if (
    tool === SHELL_TOOL &&
    /\[sandbox: the shell has no network access; do not retry downloads\.\]/i.test(
      error
    )
  ) {
    return 'network disabled for this run'
  }
  if (
    tool === SHELL_TOOL &&
    (/\[sandbox: `[^`]+` is installed at [\s\S]*but this sandbox cannot run it:/i.test(
      error
    ) ||
      /\[sandbox: `[^`]+` is not available in this sandbox\.[\s\S]*do not retry/i.test(
        error
      ))
  ) {
    return 'toolchain unavailable in sandbox'
  }
  // The note the bash tool appends when a Node test run hit its deadline
  // inside the Windows sandbox: the runner's children cannot start there, so
  // the same command will hang again however the timeout is changed.
  if (
    tool === SHELL_TOOL &&
    /Node's test runner starts one child process per test file/i.test(error)
  ) {
    return 'test runner cannot start in the sandbox'
  }
  if (
    /model tried to call unavailable tool|tool ['`][^'`]+['`] is not available to this run|tool ['`][^'`]+['`] is disabled/i.test(
      error
    )
  ) {
    return 'tool is unavailable'
  }
  if (
    /outside the workspace and every folder the user has granted.*call request_access/i.test(
      error
    ) ||
    /do not retry (?:the )?(?:same )?(?:call|command).*?(?:until|before).*?(?:grant|permission|access)|do not retry .* before it is granted/i.test(
      error
    )
  ) {
    return 'access must change before retrying'
  }
  return null
}

// Keep this for platform-level refusals that are not already represented by a
// stable semantic class above. In particular, a PowerShell "reported exit 0,
// but ..." note is repairable command syntax and must not count as permanent.
const TOLD_NOT_TO_RETRY = /\[device_path:|cannot open it on this platform/i
const NULL_DEVICE_REFUSED = /\[device_path_sandbox_refused:/i

export type ObservedCall = {
  tool: string
  input: unknown
  failed?: boolean
  error?: string
  path?: string
  after?: string
  /**
   * What a successful call returned, when known. The same call that returns
   * something new each time is polling a changing thing (a log, a build, a
   * page loading), not repeating itself.
   */
  result?: string
  depth?: number
  /**
   * The model response this call came from. Calls sharing one count as a single
   * attempt; a call without one stands alone.
   */
  step?: number
  /** The call's id, by which a run finds it again when it folds its history. */
  id?: string
  /** It was folded into a summary: the model no longer sees that it made it. */
  folded?: boolean
}

/** Marks what is no longer among `messages`, the history after it was folded. */
export function markFolded(
  calls: ObservedCall[],
  messages: ReadonlyArray<{ parts: ReadonlyArray<object> }>
): void {
  const inView = new Set(
    messages.flatMap((message) =>
      message.parts.map((part) => (part as { toolCallId?: string }).toolCallId)
    )
  )
  for (const call of calls) if (call.id && !inView.has(call.id)) call.folded = true
}

/**
 * The calls that can show a run to be going in circles. One that was folded
 * into a summary is made again because the model no longer knows of it, so it
 * counts only while nothing new was done since: a loop can be longer than what
 * a small window holds.
 */
function stillTelling(calls: ObservedCall[]): ObservedCall[] {
  if (!calls.some((call) => call.folded)) return calls
  const results = new Map<string, string | undefined>()
  let lastNew = -1
  calls.forEach((call, at) => {
    if (call.failed !== false) return
    const key = canonicalKey(call)
    if (!results.has(key) || results.get(key) !== call.result) lastNew = at
    results.set(key, call.result)
  })
  return calls.filter((call, at) => !call.folded || at > lastNew)
}

/** The calls from the last `PROGRESS` new things on, or all of them. */
function sinceProgress(calls: ObservedCall[]): ObservedCall[] {
  const done = new Set<string>()
  const newAt = calls.flatMap((call, at) => {
    if (call.failed !== false) return []
    const before = done.size
    return done.add(canonicalKey(call)).size > before ? [at] : []
  })
  return calls.slice(newAt.at(-PROGRESS) ?? 0)
}

/**
 * Tells the first call for a key in a step from the others in that step, so a
 * batch the model sent before seeing any result is counted once.
 */
function oncePerStep(): (key: string, call: ObservedCall) => boolean {
  const last = new Map<string, number>()
  return (key, call) => {
    if (call.step === undefined) return true
    if (last.get(key) === call.step) return false
    last.set(key, call.step)
    return true
  }
}

/** Whether another call to the same tool in the same step succeeded. */
function succeededAlongside(calls: ObservedCall[]): (call: ObservedCall) => boolean {
  const succeeded = new Set<string>()
  for (const call of calls) {
    if (call.step !== undefined && call.failed === false)
      succeeded.add(`${call.step}:${call.tool}`)
  }
  return (call) => succeeded.has(`${call.step}:${call.tool}`)
}

const UUID_PATTERN =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const VOLATILE_KEY =
  /^(command_?id|request_?id|call_?id|tool_?call_?id|approval_?id|nonce|idempotency_?key|correlation_?id|trace_?id|token|uuid)$/i
const VOLATILE = '<id>'

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'string'
      ? value.trim().replace(UUID_PATTERN, VOLATILE)
      : JSON.stringify(value) ?? ''
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys
    .map((key) =>
      VOLATILE_KEY.test(key) &&
      record[key] != null &&
      typeof record[key] !== 'object'
        ? `${key}:${VOLATILE}`
        : `${key}:${canonicalJson(record[key])}`
    )
    .join(',')}}`
}

export function canonicalKey(call: { tool: string; input: unknown }): string {
  return `${call.tool}::${canonicalJson(call.input)}`
}

function inputRecord(call: ObservedCall): Record<string, unknown> | null {
  return call.input && typeof call.input === 'object' && !Array.isArray(call.input)
    ? (call.input as Record<string, unknown>)
    : null
}

function inputString(call: ObservedCall, key: string): string {
  const value = inputRecord(call)?.[key]
  return typeof value === 'string' ? value.trim() : ''
}

function inputPath(call: ObservedCall): string | null {
  const record = inputRecord(call)
  if (!record) return null
  for (const key of ['path', 'file_path', 'file', 'target', 'cwd']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) {
      return value.trim().replace(/\\/g, '/').toLowerCase()
    }
  }
  return null
}

function gitFlag(call: ObservedCall, flag: string): string | null {
  const args = inputRecord(call)?.args
  if (!Array.isArray(args)) return null
  const index = args.findIndex((arg) => arg === flag)
  const value = index >= 0 ? args[index + 1] : null
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function stableFailureScope(
  call: ObservedCall,
  stable: StableFailureClass
): string {
  if (stable === 'access must change before retrying') {
    return inputPath(call) ?? ''
  }
  if (
    stable === 'pull request base changed' ||
    stable === 'pull request head is not pushed' ||
    stable === 'pull request has conflicts'
  ) {
    return gitFlag(call, '--head') ?? inputString(call, 'cwd')
  }
  if (
    stable === 'dirty git worktree' ||
    stable === 'git target cannot be changed here'
  ) {
    return inputString(call, 'cwd')
  }
  if (stable === 'tool is unavailable') {
    return (
      call.error?.match(/tool ['`]([^'`]+)['`]/i)?.[1]?.toLowerCase() ?? ''
    )
  }
  if (stable === 'subagent exhausted its run') {
    return inputString(call, 'subagent_name') || inputString(call, 'name')
  }
  if (stable === 'toolchain unavailable in sandbox') {
    return (
      call.error
        ?.match(/\[sandbox: `([^`]+)` (?:is installed at|is not available)/i)?.[1]
        ?.toLowerCase() ?? ''
    )
  }
  return ''
}

function stableFailureRepeat(calls: ObservedCall[]): LoopVerdict | null {
  const counts = new Map<
    string,
    { tool: string; stable: StableFailureClass; scope: string; count: number }
  >()
  const first = oncePerStep()
  for (const call of calls) {
    if (call.failed === false) {
      // A success means the blocker was cleared (stash then checkout, push then
      // open the PR), so a later recurrence starts a fresh count instead of
      // being blamed on the earlier one.
      for (const [key, entry] of counts) {
        if (
          entry.tool === call.tool &&
          stableFailureScope(call, entry.stable) === entry.scope
        ) {
          counts.delete(key)
        }
      }
      continue
    }
    if (!call.failed) continue
    const stable = classifyStableFailure(call.tool, call.error)
    if (!stable) continue
    const scope = stableFailureScope(call, stable)
    const key = `${call.tool}:${stable}:${scope}`
    if (!first(key, call)) continue
    const count = (counts.get(key)?.count ?? 0) + 1
    counts.set(key, { tool: call.tool, stable, scope, count })
    if (count >= 2) {
      return {
        tripped: true,
        reason: call.tool === SHELL_TOOL ? 'failing-shell' : 'failing-tool',
        detail:
          `${call.tool} hit the same non-transient blocker twice (${stable})` +
          stableFailureAdvice(stable, call.error),
      }
    }
  }
  return null
}

/**
 * What to do about a stable failure, appended to the stop notice: which shell
 * it was, and the one remedy that can work. Empty for classes whose own text
 * already says it.
 */
export function stableFailureAdvice(
  stable: StableFailureClass,
  error: string | undefined
): string {
  if (stable !== 'test runner cannot start in the sandbox') return ''
  const shell = error?.match(/This shell is ([^()\n]+?) \(([^)]+)\)/)
  const where = shell ? ` (shell: ${shell[1]}, ${shell[2]})` : ''
  return (
    `${where}. Run the test files in this process with ` +
    '`node --test --test-isolation=none <files>`, or one file directly with ' +
    '`node <file>`, or ask the user to run the suite outside the sandbox'
  )
}

type ReadWindow = { path: string; offset: number; limit: number }

function readWindow(call: ObservedCall): ReadWindow | null {
  if (!/(^|[.:_-])read$/i.test(call.tool)) return null
  if (!call.input || typeof call.input !== 'object' || Array.isArray(call.input)) {
    return null
  }
  const input = call.input as Record<string, unknown>
  if (typeof input.path !== 'string' || input.path.trim() === '') return null
  if (
    typeof input.offset !== 'number' ||
    !Number.isInteger(input.offset) ||
    input.offset < 0 ||
    typeof input.limit !== 'number' ||
    !Number.isInteger(input.limit) ||
    input.limit <= 0
  ) {
    return null
  }
  return { path: input.path.trim(), offset: input.offset, limit: input.limit }
}

/** Detect tiny adjacent pages and same-start windows that expand a few lines at a time. */
function progressiveReadLoop(calls: ObservedCall[]): LoopVerdict | null {
  let previous: ReadWindow | null = null
  let step: number | undefined
  let adjacentStreak = 0
  let expandingStreak = 0

  for (const call of calls) {
    const current = readWindow(call)
    // Pages asked for at once are one attempt.
    if (current && previous && call.step !== undefined && call.step === step) {
      previous = current
      continue
    }
    step = call.step
    if (!current) {
      previous = null
      adjacentStreak = 0
      expandingStreak = 0
      continue
    }

    const sameFile = previous?.path === current.path
    const adjacentTiny = Boolean(
      previous &&
        sameFile &&
        previous.limit <= TINY_READ_MAX_LINES &&
        current.limit <= TINY_READ_MAX_LINES &&
        current.offset === previous.offset + previous.limit
    )
    const creepingExpansion = Boolean(
      previous &&
        sameFile &&
        current.offset === previous.offset &&
        current.limit > previous.limit &&
        current.limit - previous.limit <= READ_EXPANSION_MAX_STEP
    )

    adjacentStreak = adjacentTiny ? adjacentStreak + 1 : 1
    expandingStreak = creepingExpansion ? expandingStreak + 1 : 1
    previous = current

    if (adjacentStreak >= PROGRESSIVE_READ_LIMIT) {
      return {
        tripped: true,
        reason: 'progressive-read',
        detail:
          `read paged through ${current.path} in ${adjacentStreak} consecutive tiny windows; ` +
          'search first or read one larger range instead',
      }
    }
    if (expandingStreak >= PROGRESSIVE_READ_LIMIT) {
      return {
        tripped: true,
        reason: 'progressive-read',
        detail:
          `read repeatedly reopened ${current.path} at line ${current.offset} while increasing the limit only slightly; ` +
          'advance past what was already read or request one useful range instead',
      }
    }
  }
  return null
}

function genericFailureScope(call: ObservedCall, error: string): string {
  if (
    /cannot find the path|path specified|not found|no such file or directory|os error [23]/i.test(
      error
    )
  ) {
    const path = inputPath(call)
    if (path) return `path:${path}`
  }
  return ''
}

/** What Flint puts around the output of a failed command. */
const COMMAND_FRAME = /^\[shell: [^\n]*\]$|^\[exit -?\d+\]$/gm

/**
 * What makes two failures the same one: what the error says, or the call itself
 * where the error says nothing. "[exit 1]" is how every search without a hit ends,
 * whatever it looked for.
 */
function failureKey(call: ObservedCall, callKey: string): string {
  const error = call.error ?? ''
  if (!error.replace(COMMAND_FRAME, '').trim()) return callKey
  return `${call.tool}::${genericFailureScope(call, error)}::${error}`
}

const MISSING_PATH_ERROR =
  /File not found|cannot find the (path|file)|path specified|no such file or directory|os error [23]\b/i

/** File tools whose failures can be a project-relative path that missed. */
const PATH_TOOLS = new Set(['read', 'ls', 'find', 'grep'])

/**
 * What a model that keeps missing paths needs to hear. Relative paths resolve
 * in its scratch workspace, not the attached project, so a run of
 * path-not-found failures is usually one wrong assumption, not bad luck; a
 * stop that only says "not making progress" left the model guessing at
 * symlinks and asking for access to the workspace itself.
 */
export const MISSING_PATH_HINT =
  'Several lookups failed with path-not-found. Relative paths resolve in your ' +
  'scratch workspace, not in the attached project: use the absolute path of the ' +
  'project folder (named in the Workspace section and in the error), and never ' +
  'request access to the workspace itself.'

function missesPaths(calls: ObservedCall[]): boolean {
  let misses = 0
  for (const call of calls) {
    if (!call.failed || !PATH_TOOLS.has(call.tool)) continue
    if (MISSING_PATH_ERROR.test(call.error ?? '')) misses += 1
  }
  return misses >= 2
}

export function detectLoop(calls: ObservedCall[]): LoopVerdict {
  const verdict = detectLoopCore(calls)
  if (verdict.tripped && !verdict.hint && missesPaths(calls)) {
    return { ...verdict, hint: MISSING_PATH_HINT }
  }
  return verdict
}

function detectLoopCore(all: ObservedCall[]): LoopVerdict {
  if (all.length === 0) return { tripped: false }

  const deepest = all.reduce((max, call) => Math.max(max, call.depth ?? 0), 0)
  if (deepest >= DELEGATION_DEPTH_LIMIT) {
    return {
      tripped: true,
      reason: 'recursive-delegation',
      detail: `delegation reached depth ${deepest}`,
    }
  }

  const recent = sinceProgress(all)
  const telling = new Set(stillTelling(all))
  const calls = recent.filter((call) => telling.has(call))
  const stable = stableFailureRepeat(calls)
  if (stable) return stable

  const tinyReads = progressiveReadLoop(calls)
  if (tinyReads) return tinyReads

  const exact = new Map<string, number>()
  const lastResult = new Map<string, string>()
  const changes = new Set<string>()
  const failures = new Map<string, { count: number; callKey: string }>()
  const firstCall = oncePerStep()
  const firstFailure = oncePerStep()
  for (const call of calls) {
    const key = canonicalKey(call)
    if (call.failed === false && call.path && call.after) {
      // A new change to a file: looking again at what was looked at before is
      // checking the work, not repeating it.
      const change = `${call.path}::${call.after}`
      if (!changes.has(change)) {
        const own = exact.get(key)
        exact.clear()
        if (own) exact.set(key, own)
      }
      changes.add(change)
    }
    let seen = (exact.get(key) ?? 0) + (firstCall(key, call) ? 1 : 0)
    if (call.failed === false && call.result !== undefined) {
      // A success that answers differently than the last one is progress.
      if (lastResult.has(key) && lastResult.get(key) !== call.result) seen = 1
      lastResult.set(key, call.result)
    }
    if (call.failed === false) {
      // It works again: what was in the way is gone.
      for (const [failure, seen] of failures) {
        if (seen.callKey === key) failures.delete(failure)
      }
    }
    exact.set(key, seen)
    if (seen >= REPEAT_LIMIT) {
      const spellings = new Set(
        calls
          .filter((one) => canonicalKey(one) === key)
          .map((one) => JSON.stringify(one.input))
      )
      return {
        tripped: true,
        reason: spellings.size > 1 ? 'equivalent-call' : 'repeated-call',
        detail: `${call.tool} called ${seen} times with the same arguments`,
      }
    }

    if (!call.failed) continue
    const failure = failureKey(call, key)
    if (!firstFailure(failure, call)) continue
    const count = (failures.get(failure)?.count ?? 0) + 1
    failures.set(failure, { count, callKey: key })
    if (count < (isDenial(call.error) ? DENIAL_LIMIT : FAILURE_LIMIT)) continue

    const kind = call.tool === SHELL_TOOL ? classifyShellFailure(call.error) : null
    const inputs = new Set(
      calls
        .filter(
          (one) =>
            one.failed &&
            one.tool === call.tool &&
            failureKey(one, canonicalKey(one)) === failure
        )
        .map((one) => canonicalKey(one))
    )
    return {
      tripped: true,
      reason: 'repeated-failure',
      detail:
        inputs.size <= 1
          ? `${call.tool} failed ${count} times the same way`
          : kind
            ? `${call.tool} failed ${count} times for the same reason (${kind})`
            : `${call.tool} failed ${count} times with the same error`,
    }
  }

  return (
    denialBudget(recent) ??
    shellFailures(recent) ??
    toolFailureStreak(calls) ??
    noProgressCycle(recent) ??
    { tripped: false }
  )
}

/**
 * Denials are excluded from the per-key and streak limits so one refused path
 * can be retried differently, but a model probing many different blocked paths
 * never repeats a key. Cap the total so only step/time limits do not decide it.
 */
function denialBudget(calls: ObservedCall[]): LoopVerdict | null {
  let denied = 0
  const first = oncePerStep()
  for (const call of calls) {
    if (!call.failed || !isDenial(call.error) || !first('denied', call)) continue
    denied += 1
    if (denied >= DENIAL_TOTAL_LIMIT) {
      return {
        tripped: true,
        reason: 'denial-budget',
        detail: `${denied} tool calls were refused and little else was done`,
      }
    }
  }
  return null
}

function shellFailures(calls: ObservedCall[]): LoopVerdict | null {
  let total = 0
  let streakClass: ShellFailureClass | null = null
  let streak = 0
  let told = 0
  const first = oncePerStep()
  const recovered = succeededAlongside(calls)

  for (const call of calls) {
    if (call.tool !== SHELL_TOOL) continue
    if (!call.failed) {
      streakClass = null
      streak = 0
      continue
    }

    if (
      call.error &&
      TOLD_NOT_TO_RETRY.test(call.error) &&
      !NULL_DEVICE_REFUSED.test(call.error) &&
      first('told', call)
    ) {
      told += 1
      if (told >= 2) {
        return {
          tripped: true,
          reason: 'failing-shell',
          detail: `${call.tool} failed again after being told the sandbox cannot run it`,
        }
      }
    }

    if (isDenial(call.error)) continue
    if (first('total', call)) total += 1
    if (total >= SHELL_FAILURE_BUDGET) {
      return {
        tripped: true,
        reason: 'shell-failure-budget',
        detail: `${total} shell commands failed and little else was done`,
      }
    }

    if (recovered(call)) continue
    const kind = classifyShellFailure(call.error)
    if (!first(`kind:${kind}`, call)) continue
    if (kind && kind === streakClass) streak += 1
    else {
      streakClass = kind
      streak = kind ? 1 : 0
    }
    if (streakClass && streak >= SHELL_STREAK_LIMIT) {
      return {
        tripped: true,
        reason: 'failing-shell',
        detail: `${call.tool} failed ${streak} times in a row for the same reason (${streakClass})`,
      }
    }
  }
  return null
}

function toolFailureStreak(calls: ObservedCall[]): LoopVerdict | null {
  const streaks = new Map<string, number>()
  const first = oncePerStep()
  const recovered = succeededAlongside(calls)
  for (const call of calls) {
    if (call.tool === SHELL_TOOL || call.failed === undefined) continue
    if (call.failed && isDenial(call.error)) continue
    if (!call.failed) {
      streaks.delete(call.tool)
      continue
    }
    if (recovered(call) || !first(call.tool, call)) continue
    const streak = (streaks.get(call.tool) ?? 0) + 1
    streaks.set(call.tool, streak)
    if (streak >= TOOL_FAILURE_STREAK_LIMIT) {
      return {
        tripped: true,
        reason: 'failing-tool',
        detail: `${call.tool} failed ${streak} times in a row`,
      }
    }
  }
  return null
}

function noProgressCycle(calls: ObservedCall[]): LoopVerdict | null {
  const byPath = new Map<string, string[]>()
  for (const call of calls) {
    if (!call.path || call.after == null) continue
    const states = byPath.get(call.path) ?? []
    states.push(call.after)
    byPath.set(call.path, states)
  }

  for (const [path, states] of byPath) {
    if (states.length < NO_PROGRESS_LIMIT * 2) continue
    let reverts = 0
    for (let i = 2; i < states.length; i += 1) {
      if (states[i] === states[i - 2]) reverts += 1
    }
    if (reverts >= NO_PROGRESS_LIMIT) {
      return {
        tripped: true,
        reason: 'no-progress',
        detail: `${path} was returned to an earlier state ${reverts} times`,
      }
    }
  }
  return null
}

/** How often a run was steered away from a loop, and what it had done by then. */
export type LoopRecovery = { used: number; done: Set<string> }

export const newLoopRecovery = (): LoopRecovery => ({ used: 0, done: new Set() })

/** A call the user was asked about and refused (`approvalGate.ts`). */
const REFUSED_BY_USER = /^The user did not allow /

/**
 * Whether a tripped run may go on with a note to change course instead of
 * being stopped. The caller starts the guard's history afresh when it does.
 *
 * Not for runaway delegation, and not when what failed last is the user saying
 * no: carrying on there only asks them again. A run that got on since the last
 * time (`PROGRESS`) has all its recoveries again. A quiet stretch is not enough:
 * a loop over several calls takes many steps to be seen, and would be steered
 * for ever.
 */
export function takeLoopRecovery(
  recovery: LoopRecovery,
  verdict: LoopVerdict & { tripped: true },
  calls: ObservedCall[]
): boolean {
  if (verdict.reason === 'recursive-delegation') return false
  const lastFailure = calls.filter((call) => call.failed).at(-1)
  if (REFUSED_BY_USER.test(lastFailure?.error ?? '')) return false
  // Wasteful, but it gets on: each of these reads shows something new.
  if (verdict.reason === 'progressive-read') return true
  const before = recovery.done.size
  for (const call of calls) if (call.failed === false) recovery.done.add(canonicalKey(call))
  if (recovery.done.size - before >= PROGRESS) recovery.used = 0
  if (recovery.used >= MAX_LOOP_RECOVERIES) return false
  recovery.used += 1
  return true
}

/** What a model that is allowed to go on is told. */
export function loopSteerNote(
  verdict: LoopVerdict & { tripped: true }
): string {
  return (
    `This is not making progress: ${verdict.detail}. Change approach ` +
    'instead of sending more of the same. Read the last error, use what you already have, ' +
    'and try a different tool or different arguments. ' +
    (verdict.hint ? `${verdict.hint} ` : '') +
    'If nothing else can work, answer the user with what you found and what ' +
    'is in the way.'
  )
}

export function loopStopMessage(
  verdict: LoopVerdict & { tripped: true }
): string {
  return (
    `Stopped: ${verdict.detail}. This is not making progress. ` +
    'Say what you were trying to do and what is in the way, and wait for ' +
    'instructions rather than trying again.'
  )
}

export function loopStopNotice(
  verdict: LoopVerdict & { tripped: true }
): string {
  const detail = verdict.detail.charAt(0).toUpperCase() + verdict.detail.slice(1)
  return (
    uiText(
      'tools:loopStop.notice',
      '{{detail}}, so Flint stopped the run. The last reply says what it was ' +
        'trying to do and what got in the way. Answer it, or change the request, ' +
        'to carry on.',
      { detail }
    ) +
    (verdict.hint
      ? uiText(
          'tools:loopStop.pathHint',
          ' The attached project folder is read by absolute path; relative paths ' +
            'point into the run scratch workspace.'
        )
      : '')
  )
}

export function loopFinalTurnNote(
  verdict: LoopVerdict & { tripped: true }
): string {
  return (
    `[Flint stopped tool use: ${verdict.detail}. No more tools can run in this ` +
    'turn.] ' +
    (verdict.hint ? `${verdict.hint} ` : '') +
    'Reply to the user in plain text: say what you tried, what is ' +
    'blocking it, and what they could do (for example a command to run ' +
    'themselves). Do not call any tools.'
  )
}