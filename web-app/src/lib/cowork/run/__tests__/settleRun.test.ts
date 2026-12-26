import { describe, expect, it, vi } from 'vitest'
import { NOT_WHOLE, type RunOutcome } from '@/lib/coworkRunner'

const m = vi.hoisted(() => ({ autoReply: vi.fn(async () => ({ messageId: 'x' })) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }))
vi.mock('@/lib/sessionMailbox', () => ({ sessionMailbox: { autoReply: m.autoReply } }))

import { useCoworkRun } from '@/hooks/useCoworkRun'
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
})
