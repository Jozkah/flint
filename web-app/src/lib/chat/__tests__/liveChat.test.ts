import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const closeBrowserSession = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@/lib/browserTool', () => ({ closeBrowserSession }))

import { BROWSER_IDLE_CLOSE_MS, chatIsWorking, chatShown } from '../liveChat'
import { useAppState } from '@/hooks/useAppState'
import { useToolCallRuntime } from '@/hooks/useToolCallRuntime'
import { useChatSessions } from '@/stores/chat-session-store'

/** The chat runs a tool, or stops doing so. */
const tools = (running: boolean) =>
  useAppState.setState({ busyThreads: running ? { a: true } : {} })
const reply = (streaming: boolean) =>
  useChatSessions.setState({ sessions: { a: { isStreaming: streaming } } } as never)
/** Whose tool cards still have their live details. */
const ownersKept = () => Object.values(useToolCallRuntime.getState().owners).sort()

beforeEach(() => {
  vi.useFakeTimers()
  closeBrowserSession.mockClear()
  tools(false)
  reply(false)
  useToolCallRuntime.setState({ owners: { c1: 'a', c2: 'b' } })
})
afterEach(() => {
  // Ends any watch a test left behind.
  chatShown('a')
  vi.useRealTimers()
})

it('works while its reply comes in and while a tool runs', () => {
  expect(chatIsWorking('a')).toBe(false)
  reply(true)
  expect(chatIsWorking('a')).toBe(true)
  reply(false)
  tools(true)
  expect(chatIsWorking('a')).toBe(true)
  expect(chatIsWorking('b')).toBe(false)
})

describe('leaving a chat', () => {
  it('clears up after an idle one at once, and after no other', () => {
    chatShown('a')()
    expect(closeBrowserSession).toHaveBeenCalledExactlyOnceWith('a', true)
    expect(ownersKept()).toEqual(['b'])
  })

  it('leaves a working one its browser until it is done', () => {
    tools(true)
    chatShown('a')()
    vi.advanceTimersByTime(BROWSER_IDLE_CLOSE_MS * 10)
    expect(closeBrowserSession).not.toHaveBeenCalled()
    expect(ownersKept()).toEqual(['a', 'b'])

    // Between a tool's result and the next request it looks done for a moment.
    tools(false)
    vi.advanceTimersByTime(BROWSER_IDLE_CLOSE_MS - 1)
    reply(true)
    vi.advanceTimersByTime(BROWSER_IDLE_CLOSE_MS * 10)
    expect(closeBrowserSession).not.toHaveBeenCalled()

    reply(false)
    vi.advanceTimersByTime(BROWSER_IDLE_CLOSE_MS)
    expect(closeBrowserSession).toHaveBeenCalledExactlyOnceWith('a', true)
  })

  it('is taken back when the chat is opened again', () => {
    tools(true)
    chatShown('a')()
    chatShown('a')
    tools(false)
    vi.advanceTimersByTime(BROWSER_IDLE_CLOSE_MS * 10)
    expect(closeBrowserSession).not.toHaveBeenCalled()
  })
})
