import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppState } from '@/hooks/useAppState'
import { useCoworkRun } from '@/hooks/useCoworkRun'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { useThreads } from '@/hooks/useThreads'
import { useMessageQueue, type QueuedMessage } from '@/stores/message-queue-store'
import { registerComposer, resetComposers } from '../composer'
import { sendPhoneQueues } from '../phoneQueue'

const message = (over: Partial<QueuedMessage> = {}): QueuedMessage => ({
  id: crypto.randomUUID(),
  text: 'later',
  createdAt: 1,
  phone: true,
  ...over,
})
const busy = (id: string, on: boolean) =>
  useAppState.setState((s) => ({ busyThreads: { ...s.busyThreads, [id]: on } }) as never)

let bringUp: ReturnType<typeof vi.fn<(kind: 'chat' | 'cowork', id: string) => void>>
let stop: () => void

beforeEach(() => {
  vi.useFakeTimers()
  useThreads.setState({ threads: { c1: { id: 'c1' }, c2: { id: 'c2' } } as never })
  useCoworkSessions.setState({ sessions: [{ id: 'w1', messages: [] }] as never })
  bringUp = vi.fn()
  stop = sendPhoneQueues(bringUp)
})
afterEach(() => {
  stop()
  resetComposers()
  useMessageQueue.setState({ queues: {} })
  useAppState.setState({ busyThreads: {} } as never)
  useCoworkRun.setState({ runs: {} } as never)
  vi.useRealTimers()
})

describe('a message a phone queued', () => {
  it('goes when its reply ends while the computer shows another chat', () => {
    registerComposer('chat', 'c2', { send: vi.fn() })
    busy('c1', true)
    useMessageQueue.getState().enqueue('c1', message())
    vi.advanceTimersByTime(5000)
    expect(bringUp).not.toHaveBeenCalled()
    busy('c1', false)
    vi.advanceTimersByTime(1000)
    expect(bringUp).toHaveBeenCalledExactlyOnceWith('chat', 'c1')
  })

  it('goes when its Cowork run ends while another session is open', () => {
    useCoworkRun.setState({ runs: { w1: { runId: 'r' } } } as never)
    useMessageQueue.getState().enqueue('w1', message({ steer: true }))
    vi.advanceTimersByTime(5000)
    expect(bringUp).not.toHaveBeenCalled()
    useCoworkRun.setState({ runs: {} } as never)
    vi.advanceTimersByTime(1000)
    expect(bringUp).toHaveBeenCalledExactlyOnceWith('cowork', 'w1')
  })

  it('is left to the view when the conversation is on screen', () => {
    registerComposer('chat', 'c1', { send: vi.fn() })
    useMessageQueue.getState().enqueue('c1', message())
    vi.advanceTimersByTime(5000)
    expect(bringUp).not.toHaveBeenCalled()
  })

  it.each([
    ['held for the user', message({ held: true })],
    ['typed at the computer', message({ phone: undefined })],
  ])('does not move the window for one %s', (_, queued) => {
    useMessageQueue.getState().enqueue('c1', queued)
    vi.advanceTimersByTime(5000)
    expect(bringUp).not.toHaveBeenCalled()
  })

  it('is let go with its conversation', () => {
    useMessageQueue.getState().enqueue('gone', message())
    vi.advanceTimersByTime(5000)
    expect(bringUp).not.toHaveBeenCalled()
  })
})
