import { describe, expect, it, vi } from 'vitest'
import { APP_NOTE } from '../appNotes'
import { __testing, type StepResult, type ToolOutcome } from '../coworkRunner'

const { checkLimits, stepFailed, afterStep } = __testing

type State = Parameters<typeof stepFailed>[0]
type Deps = Parameters<typeof stepFailed>[1]

function state(over: Partial<State> = {}): State {
  return {
    messages: [],
    observed: [],
    step: 1,
    spend: { spent: 10 } as State['spend'],
    usage: null,
    recentGrowth: [],
    lastPromptSeen: undefined,
    autoContinued: false,
    timeoutResumed: false,
    skippedForSteering: [],
    ...over,
  }
}

function deps(over: Partial<Deps> = {}): Deps {
  let n = 0
  return {
    sendStep: vi.fn(),
    dispatch: vi.fn(),
    sink: {} as Deps['sink'],
    onStep: vi.fn(),
    nextMessageId: () => `m${++n}`,
    ...over,
  } as Deps
}

const step = (over: Partial<StepResult> = {}): StepResult =>
  ({ text: 'hi', toolCalls: [], usage: null, ...over }) as StepResult

const live = new AbortController().signal

describe('checkLimits', () => {
  it('stops for abort, steps, tokens and the deadline, in that order', () => {
    const aborted = new AbortController()
    aborted.abort()
    const base = { messages: [], deps: deps() }
    expect(checkLimits(state(), { ...base, signal: aborted.signal }, 5, () => 0)?.stoppedBy).toBe('aborted')
    expect(checkLimits(state({ step: 5 }), { ...base, signal: live }, 5, () => 0)?.stoppedBy).toBe('steps')
    expect(
      checkLimits(state(), { ...base, signal: live, sessionTokenLimit: 10 }, 5, () => 0)?.stoppedBy
    ).toBe('tokens')
    expect(checkLimits(state(), { ...base, signal: live }, 5, () => 0)).toBeNull()
  })
})

describe('stepFailed', () => {
  it('resumes a stalled step once, then stops with timeout', () => {
    const st = state()
    const d = deps()
    expect(stepFailed(st, d, live, new Error('stalled'), true)).toEqual({ kind: 'continue' })
    expect(st.messages).toHaveLength(1)
    const t = stepFailed(st, d, live, new Error('stalled'), true)
    expect(t).toMatchObject({ kind: 'finish', outcome: { stoppedBy: 'timeout', errorText: 'stalled' } })
  })

  it('reports a transport failure as an error outcome', () => {
    expect(stepFailed(state(), deps(), live, new Error('boom'), false)).toMatchObject({
      kind: 'finish',
      outcome: { stoppedBy: 'error', errorText: 'boom', steps: 1, sessionTokens: 10 },
    })
  })

  it('treats an abort as aborted with no error text', () => {
    const c = new AbortController()
    c.abort()
    const t = stepFailed(state(), deps(), c.signal, new Error('x'), false)
    expect(t).toMatchObject({ kind: 'finish', outcome: { stoppedBy: 'aborted' } })
    expect(t.kind === 'finish' && t.outcome.errorText).toBeUndefined()
  })
})

describe('afterStep', () => {
  it('finishes on a plain answer', async () => {
    expect(await afterStep(state(), deps(), live, step(), new Map())).toMatchObject({
      kind: 'finish',
      outcome: { stoppedBy: 'done' },
    })
  })

  it('continues after tool calls and finishes when a call ends the turn', async () => {
    const calls = [{ toolCallId: 'c', toolName: 't', input: {} }] as StepResult['toolCalls']
    const ok = new Map<string, ToolOutcome>([['c', { output: 'ok' }]])
    expect(await afterStep(state(), deps(), live, step({ toolCalls: calls }), ok)).toEqual({
      kind: 'continue',
    })
    const ends = new Map<string, ToolOutcome>([['c', { output: 'ok', endsTurn: true }]])
    expect(await afterStep(state(), deps(), live, step({ toolCalls: calls }), ends)).toMatchObject({
      kind: 'finish',
      outcome: { stoppedBy: 'done' },
    })
  })

  it('gives a run that has moved on its recoveries back', async () => {
    const calls = [{ toolCallId: 'c', toolName: 't', input: {} }] as StepResult['toolCalls']
    const st = state({ autoContinued: true, timeoutResumed: true, emptyNudges: 2 })
    await afterStep(st, deps(), live, step({ toolCalls: calls }), new Map([['c', { output: 'ok' }]]))
    expect(stepFailed(st, deps(), live, new Error('stalled'), true)).toEqual({ kind: 'continue' })
    expect(await afterStep(st, deps(), live, step({ text: '' }), new Map())).toEqual({
      kind: 'continue',
    })
  })

  it('counts the pieces of one answer, not those of the whole run', async () => {
    const calls = [{ toolCallId: 'c', toolName: 't', input: {} }] as StepResult['toolCalls']
    const st = state()
    const cut = step({ finishReason: 'length' })
    for (let n = 1; n < 8; n++) {
      expect(await afterStep(st, deps(), live, cut, new Map())).toEqual({ kind: 'continue' })
    }
    await afterStep(st, deps(), live, step({ toolCalls: calls }), new Map([['c', { output: 'ok' }]]))
    expect(await afterStep(st, deps(), live, cut, new Map())).toEqual({ kind: 'continue' })
  })

  it('leaves a cut-off answer for what the user says meanwhile', async () => {
    const said = { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'shorter, please' }] }
    const st = state({ pieces: 7, restDue: true })
    const d = deps({ takeSteering: () => [said] as never })
    expect(await afterStep(st, d, live, step({ finishReason: 'length' }), new Map())).toEqual({ kind: 'continue' })
    expect(st.messages.at(-1)).toBe(said)
    expect(st).toMatchObject({ pieces: 0, restDue: false })
  })

  it('asks for the rest as well when it is the app that says something', async () => {
    const news = { id: 'n', role: 'user', parts: [{ type: 'text', text: 'a task is done' }], metadata: APP_NOTE }
    const st = state()
    const d = deps({ takeSteering: () => [news] as never })
    expect(await afterStep(st, d, live, step({ finishReason: 'length' }), new Map())).toEqual({ kind: 'continue' })
    expect(st.messages.at(-2)).toBe(news)
    expect(JSON.stringify(st.messages.at(-1))).toContain('was cut off')
    expect(st.restDue).toBe(true)
  })

  it('nudges an empty reply once', async () => {
    const st = state()
    expect(await afterStep(st, deps(), live, step({ text: '' }), new Map())).toEqual({
      kind: 'continue',
    })
    expect(st.autoContinued).toBe(true)
  })

  it('nudges an empty reply twice, even after an earlier auto-continue, then stops', async () => {
    const st = state({ autoContinued: true })
    const empty = step({ text: '' })
    expect(await afterStep(st, deps(), live, empty, new Map())).toEqual({ kind: 'continue' })
    expect(await afterStep(st, deps(), live, empty, new Map())).toEqual({ kind: 'continue' })
    expect(await afterStep(st, deps(), live, empty, new Map())).toMatchObject({ kind: 'finish' })
    expect(st.emptyNudges).toBe(2)
    const nudge = JSON.stringify(st.messages[0])
    expect(nudge).toContain('denied or failed')
  })

  it('stops as aborted when the step was aborted', async () => {
    expect(await afterStep(state(), deps(), live, step({ aborted: true }), new Map())).toMatchObject({
      kind: 'finish',
      outcome: { stoppedBy: 'aborted' },
    })
  })
})
