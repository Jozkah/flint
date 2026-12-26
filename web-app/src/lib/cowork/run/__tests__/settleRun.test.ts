import { describe, expect, it, vi } from 'vitest'
import { NOT_WHOLE, type RunOutcome } from '@/lib/coworkRunner'

const m = vi.hoisted(() => ({ autoReply: vi.fn(async () => ({ messageId: 'x' })) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }))
vi.mock('@/lib/sessionMailbox', () => ({ sessionMailbox: { autoReply: m.autoReply } }))

import { useCoworkRun } from '@/hooks/useCoworkRun'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { isAppNote } from '@/lib/appNotes'
import { settleRun, type SettleRunContext } from '../settleRun'

const said = (id: string, text: string) => ({ id, role: 'assistant', parts: [{ type: 'text', text }] })

describe('settleRun', () => {
  it.each([
    [undefined, 'Half of it, and the rest.'],
    ['cut', `${NOT_WHOLE.cut}\n\nHalf of it, and the rest.`],
  ] as const)('answers the session that asked with all there is of the answer (%s)', async (unfinished, text) => {
    m.autoReply.mockClear()
    useCoworkRun.setState({ runs: { s: { runId: 'r' } }, outcomes: {} } as never)
    settleRun({
      sid: 's',
      runId: 'r',
      handle: { pendingAsks: new Map() },
      runTurns: [],
      messages: [],
      outcome: {
        messages: [said('a0', 'Half of it,'), { id: 'n', role: 'user', parts: [] }, said('a1', ' and the rest.')],
        stoppedBy: 'done',
        answer: 'Half of it, and the rest.',
        unfinished,
      } as unknown as RunOutcome,
      thrown: null,
      origins: { reads: new Set() },
      originOfPath: () => 'sandbox',
      recordOrigins: vi.fn(),
      runWorkDone: vi.fn(),
      recordRunEnded: vi.fn(),
      mailLedger: { note: vi.fn(), unanswered: () => [{ sessionId: 'a', displayName: 'A', messageId: 'm1', depth: 0 }] },
      continueWith: null,
      runAgain: vi.fn(),
    } as unknown as SettleRunContext)
    await vi.waitFor(() => expect(m.autoReply).toHaveBeenCalled())
    expect(m.autoReply).toHaveBeenCalledWith({ fromSessionId: 's', replyTo: 'm1', text })
    expect(useCoworkRun.getState().outcomes.s?.unfinished).toBe(unfinished)
  })

  // The model did the stopped work along with whatever was asked next.
  it.each([
    ['aborted', true],
    ['error', false],
    ['done', false],
  ] as const)('leaves the model word of a stop: a run that ended as %s', (stoppedBy, told) => {
    const id = useCoworkSessions.getState().createSession()
    useCoworkRun.setState({ runs: { [id]: { runId: 'r' } }, outcomes: {} } as never)
    const asked = { id: `${id}-user-0`, role: 'user', parts: [{ type: 'text', text: 'Write a story.' }] }
    settleRun({
      sid: id,
      runId: 'r',
      handle: { pendingAsks: new Map() },
      runTurns: [{ role: 'user', content: 'Write a story.' }],
      messages: [asked],
      outcome: { messages: [asked], stoppedBy } as unknown as RunOutcome,
      thrown: null,
      origins: { reads: new Set() },
      originOfPath: () => 'sandbox',
      recordOrigins: vi.fn(),
      runWorkDone: vi.fn(),
      recordRunEnded: vi.fn(),
      mailLedger: { note: vi.fn(), unanswered: () => [] },
      continueWith: null,
      runAgain: vi.fn(),
    } as unknown as SettleRunContext)
    const session = useCoworkSessions.getState().sessions.find((x) => x.id === id)!
    expect(session.messages.map(isAppNote)).toEqual(told ? [false, true] : [false])
    // It is for the model: the transcript has no row for it.
    expect(session.turns).toHaveLength(1)
  })
})
