/**
 * The loop guard counts attempts, not calls. A model that sends several calls
 * in one step has seen none of their results yet, so however many of them fail
 * it is one attempt; only a model that failed, was told, and failed again is
 * repeating itself.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UIMessage, UIMessageChunk } from 'ai'
import { runTurn, type PendingToolCall, type ToolOutcome } from '../coworkRunner'
import { __testing, beginChatStep, chatLoopStop, noteChatToolCall } from '../chatLoopGuard'
import {
  DENIAL_TOTAL_LIMIT,
  detectLoop,
  MAX_LOOP_RECOVERIES,
  newLoopRecovery,
  REPEAT_LIMIT,
  SHELL_FAILURE_BUDGET,
  takeLoopRecovery,
  TOOL_FAILURE_STREAK_LIMIT,
  type ObservedCall,
} from '../runLoopGuard'

const git = (step: number, n: number, error?: string): ObservedCall => ({
  tool: 'git',
  input: { program: 'gh', args: ['search', 'code', `term-${n}`] },
  step,
  failed: error !== undefined,
  error,
})
const rateLimited = (n: number) =>
  `ERROR: \`gh search code term-${n}\` exited with 1\nHTTP 403: API rate limit exceeded for user ID 1.`

describe('a check repeated after a change', () => {
  const status = (step: number): ObservedCall => ({
    tool: 'git',
    input: { args: ['status', '--short', '--branch'] },
    step,
    failed: false,
    result: '## main\n M src/hv.cpp',
  })
  const edited = (step: number, diff: string): ObservedCall => ({
    tool: 'edit',
    input: { path: 'src/hv.cpp', edits: [{ oldText: diff, newText: `${diff}!` }] },
    step,
    failed: false,
    path: 'src/hv.cpp',
    after: diff,
  })
  const round = (diffOf: (n: number) => string) =>
    Array.from({ length: REPEAT_LIMIT }, (_, n) => [
      edited(n * 2, diffOf(n)),
      status(n * 2 + 1),
    ]).flat()

  // The run this came from: `git status` after each edit always read " M
  // hv.cpp", so the fifth one ended a run that was getting somewhere.
  it('is not a loop, even when it answers the same', () => {
    expect(detectLoop(round((n) => `+line ${n}`))).toEqual({ tripped: false })
  })

  it('is one when nothing changed in between', () => {
    const calls = Array.from({ length: REPEAT_LIMIT }, (_, n) => status(n))
    expect(detectLoop([edited(0, '+line'), ...calls])).toMatchObject({
      tripped: true,
      reason: 'repeated-call',
    })
  })

  it('is one when the change is the same one over and over', () => {
    expect(detectLoop(round(() => '+line'))).toMatchObject({ tripped: true })
  })
})

describe('failures are counted per step', () => {
  // The run this came from: one step of eight searches, the first five over
  // GitHub's ten-a-minute limit and the last three fine. It was stopped for
  // "failing 5 times in a row".
  it('does not trip on parallel failures followed by successes', () => {
    const calls = [
      ...[0, 1, 2, 3, 4].map((n) => git(1, n, rateLimited(n))),
      ...[5, 6, 7].map((n) => git(1, n)),
    ]
    expect(detectLoop(calls)).toEqual({ tripped: false })
  })

  it('does not trip on one step of parallel failures the model has not seen', () => {
    const calls = [0, 1, 2, 3, 4, 5].map((n) => git(1, n, rateLimited(n)))
    expect(detectLoop(calls)).toEqual({ tripped: false })
  })

  it('still trips when one step after another fails', () => {
    const calls = Array.from({ length: TOOL_FAILURE_STREAK_LIMIT }, (_, n) =>
      git(n, n, rateLimited(n))
    )
    expect(detectLoop(calls.slice(0, -1))).toEqual({ tripped: false })
    expect(detectLoop(calls)).toMatchObject({
      tripped: true,
      reason: 'failing-tool',
      detail: 'git failed 5 times in a row',
    })
  })

  it('counts the same error once per step', () => {
    const same = (step: number, n: number): ObservedCall => ({
      tool: 'git',
      input: { args: [`${n}`] },
      step,
      failed: true,
      error: 'Unknown JSON field: "mergedAt"',
    })
    expect(detectLoop([same(1, 0), same(1, 1), same(1, 2)])).toEqual({ tripped: false })
    expect(detectLoop([same(1, 0), same(2, 1), same(3, 2)])).toMatchObject({
      reason: 'repeated-failure',
    })
  })

  it('counts a blocker that cannot clear itself once per step', () => {
    const offline = (step: number, n: number): ObservedCall => ({
      tool: 'bash',
      input: { command: `curl ${n}` },
      step,
      failed: true,
      error: '[sandbox: the shell has no network access; do not retry downloads.]',
    })
    expect(detectLoop([offline(1, 0), offline(1, 1)])).toEqual({ tripped: false })
    expect(detectLoop([offline(1, 0), offline(2, 1)])).toMatchObject({
      reason: 'failing-shell',
    })
  })

  it('counts failed shell commands once per step', () => {
    const shell = (step: number, n: number, error = `error ${n}`): ObservedCall => ({
      tool: 'bash',
      input: { command: `cmd ${n}` },
      step,
      failed: true,
      error,
    })
    const n = Array.from({ length: SHELL_FAILURE_BUDGET }, (_, i) => i)
    expect(detectLoop(n.map((i) => shell(1, i)))).toEqual({ tripped: false })
    expect(detectLoop(n.map((i) => shell(i, i)))).toMatchObject({
      reason: 'shell-failure-budget',
    })
    const missing = (i: number) => `'tool${i}' is not recognized as an internal or external command`
    expect(detectLoop([0, 1, 2].map((i) => shell(1, i, missing(i))))).toEqual({
      tripped: false,
    })
    expect(detectLoop([0, 1, 2].map((i) => shell(i, i, missing(i))))).toMatchObject({
      reason: 'failing-shell',
    })
  })

  it('counts refusals and identical calls once per step', () => {
    const denied = (step: number, n: number): ObservedCall => ({
      tool: 'read',
      input: { path: `C:/other/${n}` },
      step,
      failed: true,
      error: `tool 'read' was refused: that path (${n}) is outside the workspace`,
    })
    const many = Array.from({ length: DENIAL_TOTAL_LIMIT }, (_, i) => i)
    expect(detectLoop(many.map((i) => denied(1, i)))).toEqual({ tripped: false })
    expect(detectLoop(many.map((i) => denied(i, i)))).toMatchObject({
      reason: 'denial-budget',
    })

    const same = (step: number): ObservedCall => ({
      tool: 'read',
      input: { path: 'a.ts' },
      step,
      failed: false,
    })
    const repeats = Array.from({ length: REPEAT_LIMIT }, (_, i) => i)
    expect(detectLoop(repeats.map(() => same(1)))).toEqual({ tripped: false })
    expect(detectLoop(repeats.map((i) => same(i)))).toMatchObject({
      reason: 'repeated-call',
    })
  })
})

describe('steering before stopping', () => {
  const verdict = { tripped: true, reason: 'failing-tool', detail: 'x' } as const

  it('allows a fixed number of recoveries', () => {
    const state = newLoopRecovery()
    for (let i = 0; i < MAX_LOOP_RECOVERIES; i++) {
      expect(takeLoopRecovery(state, verdict, [])).toBe(true)
    }
    expect(takeLoopRecovery(state, verdict, [])).toBe(false)
  })

  it('never carries on past runaway delegation or a person saying no', () => {
    expect(
      takeLoopRecovery(newLoopRecovery(), { ...verdict, reason: 'recursive-delegation' }, [])
    ).toBe(false)
    const refused: ObservedCall = {
      tool: 'write',
      input: { path: 'a' },
      failed: true,
      error: 'The user did not allow `write`. Do not retry it.',
    }
    expect(takeLoopRecovery(newLoopRecovery(), verdict, [refused])).toBe(false)
  })
})

const streamOf = (chunks: UIMessageChunk[]): ReadableStream<UIMessageChunk> =>
  new ReadableStream({
    start(c) {
      for (const chunk of chunks) c.enqueue(chunk)
      c.close()
    },
  })
let id = 0
const callChunks = (n: number, input?: unknown): UIMessageChunk[] =>
  Array.from({ length: n }, () => {
    const toolCallId = `s${id++}`
    return [
      { type: 'tool-input-start', toolCallId, toolName: 'git' },
      {
        type: 'tool-input-available',
        toolCallId,
        toolName: 'git',
        input: input ?? { program: 'gh', args: ['search', 'code', toolCallId] },
      },
    ] as UIMessageChunk[]
  }).flat()
const say = (text: string) =>
  [{ type: 'text-delta', id: 't', delta: text }] as UIMessageChunk[]

const run = (
  steps: (n: number) => UIMessageChunk[],
  dispatch: (call: PendingToolCall) => Promise<ToolOutcome>
) => {
  let step = 0
  let n = 0
  const sendStep = vi.fn(async (_m: UIMessage[], _s: AbortSignal, _o?: { textOnly?: boolean }) =>
    streamOf(steps(step++))
  )
  return {
    sendStep,
    done: runTurn({
      messages: [
        { id: 'u', role: 'user', parts: [{ type: 'text', text: 'review it' }] } as UIMessage,
      ],
      signal: new AbortController().signal,
      maxSteps: 80,
      deps: {
        sendStep,
        dispatch,
        sink: { onText: vi.fn(), onToolStart: vi.fn(), onToolArgsDelta: vi.fn(), onToolCall: vi.fn() },
        onStep: vi.fn(),
        nextMessageId: () => `m${n++}`,
      },
    }),
  }
}

const readOf = (path: string, error?: string) => ({
  tool: 'git',
  input: { path },
  failed: error !== undefined,
  error,
})
const SLOW_LOOPS: [string, (step: number) => ObservedCall][] = [
  ['three reads in turn', (s) => readOf('abc'[s % 3])],
  ['four reads in turn', (s) => readOf('abcd'[s % 4])],
  [
    'a new refused path every step',
    (s) => readOf(`${s}`, `tool 'git' was refused: that path (${s}) is outside the workspace`),
  ],
]

describe('Cowork run', () => {
  it('finishes when a batch is rate limited part way', async () => {
    let calls = 0
    const { done } = run(
      (s) => (s === 0 ? callChunks(8) : say('Here is the review.')),
      async () =>
        calls++ < 5 ? { output: rateLimited(calls), isError: true } : { output: 'found' }
    )
    expect((await done).stoppedBy).toBe('done')
  })

  it('tells the model to change course and lets it finish', async () => {
    const { done, sendStep } = run(
      (s) => (s < TOOL_FAILURE_STREAK_LIMIT ? callChunks(1) : say('Done another way.')),
      async (call) => ({ output: `ERROR: ${call.toolCallId}`, isError: true })
    )
    const out = await done
    expect(out.stoppedBy).toBe('done')
    const steered = JSON.stringify(sendStep.mock.calls.at(-1)?.[0])
    expect(steered).toContain('git failed 5 times in a row')
    expect(steered).toContain('Change approach')
    expect(steered).not.toContain('No more tools can run')
    expect(sendStep.mock.calls.some((c) => c[2]?.textOnly)).toBe(false)
  })

  it('stops a model that keeps looping after being told', async () => {
    const dispatch = vi.fn(async (call: PendingToolCall) => ({
      output: `ERROR: ${call.toolCallId}`,
      isError: true,
    }))
    const { done } = run(() => callChunks(1), dispatch)
    expect((await done).stoppedBy).toBe('loop')
    expect(dispatch).toHaveBeenCalledTimes(
      TOOL_FAILURE_STREAK_LIMIT * (MAX_LOOP_RECOVERIES + 1)
    )
  })

  // Each round of these takes more steps to be seen than a fast loop does.
  // A run that got its recoveries back in between was never stopped.
  it.each(SLOW_LOOPS)('stops a slow loop: %s', async (_name, call) => {
    let n = 0
    const { done } = run(
      (s) => callChunks(1, call(s).input),
      async () => {
        const { failed, error } = call(n++)
        return failed ? { output: error!, isError: true } : { output: 'same' }
      }
    )
    const out = await done
    expect(out.stoppedBy).toBe('loop')
    expect(n).toBeLessThan(60)
  })
})

describe('Chat turn', () => {
  beforeEach(() => __testing.reset())

  it('lets a rate-limited batch through and carries on', () => {
    for (let n = 0; n < 5; n++) {
      expect(chatLoopStop('t', 'u')).toBeNull()
      noteChatToolCall('t', 'u', git(1, n, rateLimited(n)))
    }
    expect(chatLoopStop('t', 'u')).toBeNull()
  })

  it('steers first, and only then stops and ends the turn', () => {
    let step = 0
    const failUntilStopped = () => {
      for (;;) {
        const stop = chatLoopStop('t', 'u', step)
        if (stop) return stop
        noteChatToolCall('t', 'u', git(step, step, `ERROR ${step}`))
        step++
      }
    }
    for (let i = 0; i < MAX_LOOP_RECOVERIES; i++) {
      const steer = failUntilStopped()
      expect(steer.end).toBe(false)
      expect(steer.errorText).toContain('Change approach')
      expect(steer.errorText).not.toContain('Do not call any tools')
    }
    const stop = failUntilStopped()
    expect(stop.end).toBe(false)
    expect(stop.errorText).toContain('Do not call any tools')
    // Sent together with the refused call, so the model has not been told yet.
    expect(chatLoopStop('t', 'u', step)?.end).toBe(false)
    expect(chatLoopStop('t', 'u', step + 1)?.end).toBe(true)
  })

  it.each(SLOW_LOOPS)('stops a slow loop: %s', (_name, call) => {
    let n = 0
    let ended = false
    for (let step = 0; step < 60 && !ended; step++) {
      const stop = chatLoopStop('t', 'u', step)
      if (stop) ended = stop.end
      else noteChatToolCall('t', 'u', { ...call(n++), step, result: 'same' })
    }
    expect(ended).toBe(true)
  })

  it('starts afresh when the same message is answered again', () => {
    const user = { id: 'u', role: 'user', parts: [] }
    const tool = (state: string) => ({
      id: 'a',
      role: 'assistant',
      parts: [{ type: 'text', state: 'done' }, { type: 'tool-git', state }],
    })
    const failOnce = (messages: Parameters<typeof beginChatStep>[2]) => {
      const step = beginChatStep('t', 'u', messages)
      const stop = chatLoopStop('t', 'u', step)
      if (!stop) noteChatToolCall('t', 'u', git(step, step, `ERROR ${step}`))
      return stop
    }
    failOnce([user, tool('input-available')])
    for (let i = 0; i < 40; i++) failOnce([user, tool('output-error'), tool('input-available')])
    expect(failOnce([user, tool('output-error'), tool('input-available')])?.end).toBe(true)
    // Regenerate drops the old reply and keeps the user's message.
    expect(failOnce([user, tool('input-available')])).toBeNull()
  })
})
