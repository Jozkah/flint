/**
 * A run that gets on is not going in circles, whatever went wrong on the way.
 *
 * In the runs of one user one shell command in five failed, as it does when
 * something is explored. Eight of them were a trip and the third trip ended the
 * run, so after some hundred commands every run was over: after 34, 67 and 88
 * minutes of work.
 */
import { describe, expect, it, vi } from 'vitest'
import type { UIMessage, UIMessageChunk } from 'ai'
import { runTurn, type PendingToolCall } from '../coworkRunner'
import {
  detectLoop,
  MAX_LOOP_RECOVERIES,
  newLoopRecovery,
  PROGRESS,
  REPEAT_LIMIT,
  SHELL_FAILURE_BUDGET,
  takeLoopRecovery,
  type ObservedCall,
} from '../runLoopGuard'

let step = 0
const read = (path: string): ObservedCall => ({
  tool: 'read',
  input: { path },
  step: step++,
  failed: false,
  result: `the text of ${path}`,
})
const shell = (command: string, error?: string): ObservedCall => ({
  tool: 'bash',
  input: { command },
  step: step++,
  failed: error !== undefined,
  error,
})
const some = <T,>(n: number, make: (i: number) => T | T[]): T[] =>
  Array.from({ length: n }, (_, i) => make(i)).flat() as T[]

describe('what went wrong before the run got on', () => {
  it('no longer counts: failed commands', () => {
    const calls = some(40, (i) => [
      shell(`try ${i}`, `error ${i}`),
      ...some(4, (n) => read(`src/${i}-${n}.ts`)),
    ])
    expect(detectLoop(calls)).toEqual({ tripped: false })
  })

  it('no longer counts: the same error once in a while', () => {
    const slow = 'ERROR: command timed out after 30s and was terminated.'
    const calls = some(6, (i) => [
      shell(`search ${i}`, slow),
      ...some(PROGRESS, (n) => read(`src/${i}-${n}.ts`)),
    ])
    expect(detectLoop(calls)).toEqual({ tripped: false })
  })

  it('no longer counts: the same look at something once in a while', () => {
    const list = (): ObservedCall => ({
      tool: 'memory_list',
      input: {},
      step: step++,
      failed: false,
      result: 'nothing yet',
    })
    const calls = some(REPEAT_LIMIT + 2, (i) => [
      list(),
      ...some(PROGRESS, (n) => read(`src/${i}-${n}.ts`)),
    ])
    expect(detectLoop(calls)).toEqual({ tripped: false })
  })

  it('counts while nothing new gets done', () => {
    // The same few files between one failure and the next are nothing new.
    const calls = some(SHELL_FAILURE_BUDGET, (i) => [
      shell(`try ${i}`, `error ${i}`),
      ...some(2, (n) => read(`src/${(i * 2 + n) % 7}.ts`)),
    ])
    expect(detectLoop(calls)).toMatchObject({ reason: 'shell-failure-budget' })
  })

  // Where the line is: a run that fails as often as it gets something new done is
  // warned, one that gets twice as much done is not.
  it('counts with one new thing for each failure, and not with two', () => {
    const rounds = (news: number) =>
      some(40, (i) => [shell(`try ${i}`, `error ${i}`), ...some(news, (n) => read(`${i}-${n}.ts`))])
    expect(detectLoop(rounds(1))).toMatchObject({ reason: 'shell-failure-budget' })
    expect(detectLoop(rounds(2))).toEqual({ tripped: false })
  })

  it('counts where a round through many files begins again and again', () => {
    const calls = some(REPEAT_LIMIT + 1, () => some(PROGRESS * 2, (n) => read(`src/${n}.ts`)))
    expect(detectLoop(calls)).toMatchObject({ reason: 'repeated-call' })
  })
})

describe('the warnings of a run', () => {
  const verdict = { tripped: true, reason: 'failing-shell', detail: 'x' } as const

  it('are given back when it got on after the last one', () => {
    const state = newLoopRecovery()
    for (let i = 0; i < 20; i++) {
      const since = some(PROGRESS, (n) => read(`src/${i}-${n}.ts`))
      expect(takeLoopRecovery(state, verdict, since)).toBe(true)
    }
  })

  it('are used up by one that does the same things again', () => {
    const state = newLoopRecovery()
    const same = () => some(PROGRESS * 2, (n) => read(`src/${n}.ts`))
    // The first round is new.
    for (let i = 0; i < MAX_LOOP_RECOVERIES; i++) {
      expect(takeLoopRecovery(state, verdict, same())).toBe(true)
    }
    expect(takeLoopRecovery(state, verdict, same())).toBe(false)
  })
})

describe('a file read page by page', () => {
  const page = (n: number, at = step++): ObservedCall => ({
    tool: 'read',
    input: { path: 'dump.bin', offset: 1 + n * 32, limit: 32 },
    step: at,
    failed: false,
    result: `page ${n}`,
  })

  it('is one attempt when the pages were asked for at once', () => {
    expect(detectLoop(some(8, (n) => page(n, 1)))).toEqual({ tripped: false })
    expect(detectLoop(some(8, (n) => page(n)))).toMatchObject({ reason: 'progressive-read' })
  })

  it('gets a hint, but never ends a run: each page is something new', () => {
    const state = newLoopRecovery()
    const verdict = { tripped: true, reason: 'progressive-read', detail: 'x' } as const
    for (let i = 0; i < 10; i++) expect(takeLoopRecovery(state, verdict, [page(i)])).toBe(true)
    expect(state.used).toBe(0)
  })
})

describe('a long Cowork run', () => {
  const streamOf = (chunks: UIMessageChunk[]): ReadableStream<UIMessageChunk> =>
    new ReadableStream({
      start(c) {
        for (const chunk of chunks) c.enqueue(chunk)
        c.close()
      },
    })
  const call = (n: number, input: object) =>
    [
      { type: 'tool-input-start', toolCallId: `c${n}`, toolName: 'bash' },
      { type: 'tool-input-available', toolCallId: `c${n}`, toolName: 'bash', input },
    ] as UIMessageChunk[]
  const run = async (
    steps: number,
    commandOf: (n: number) => string,
    chunksOf = (n: number) => call(n, { command: commandOf(n) })
  ) => {
    let n = 0
    let id = 0
    const dispatch = vi.fn(async (one: PendingToolCall) => {
      const { command = 'read' } = one.input as { command?: string }
      return command.startsWith('bad')
        ? { output: `ERROR: ${command} went wrong`, isError: true }
        : { output: `output of ${command}` }
    })
    const outcome = await runTurn({
      messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'do it' }] } as UIMessage],
      signal: new AbortController().signal,
      maxSteps: 2000,
      deps: {
        sendStep: async () =>
          streamOf(
            n < steps
              ? chunksOf(n++)
              : ([{ type: 'text-delta', id: 't', delta: 'All done.' }] as UIMessageChunk[])
          ),
        dispatch,
        sink: { onText: vi.fn(), onToolStart: vi.fn(), onToolArgsDelta: vi.fn(), onToolCall: vi.fn() },
        onStep: vi.fn(),
        nextMessageId: () => `m${id++}`,
      },
    })
    return { outcome, ran: dispatch.mock.calls.length }
  }

  it('comes to its end though one command in four fails', async () => {
    const { outcome, ran } = await run(400, (n) => `${n % 4 ? 'good' : 'bad'} ${n}`)
    expect(outcome).toMatchObject({ stoppedBy: 'done', answer: 'All done.' })
    expect(ran).toBe(400)
  })

  it('comes to its end though it reads a file in forty small pages', async () => {
    const pageOf = (n: number) =>
      [
        { type: 'tool-input-start', toolCallId: `c${n}`, toolName: 'read' },
        {
          type: 'tool-input-available',
          toolCallId: `c${n}`,
          toolName: 'read',
          input: { path: 'dump.bin', offset: 1 + n * 32, limit: 32 },
        },
      ] as UIMessageChunk[]
    const { outcome, ran } = await run(40, String, pageOf)
    expect(outcome).toMatchObject({ stoppedBy: 'done', answer: 'All done.' })
    expect(ran).toBe(40)
  })

  it('is stopped when it only goes through the same commands', async () => {
    const { outcome, ran } = await run(1000, (n) => `good ${n % 15}`)
    expect(outcome.stoppedBy).toBe('loop')
    expect(ran).toBeLessThan(300)
  })
})
