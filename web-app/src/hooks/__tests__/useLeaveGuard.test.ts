import { describe, it, expect, beforeEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { shouldWarnBeforeLeaving, useLeaveGuard } from '../useLeaveGuard'
import { useCoworkRun } from '../useCoworkRun'
import { useAppState } from '../useAppState'
import { useRoomsStore } from '@/lib/rooms/store'
import { useChatSessions } from '@/stores/chat-session-store'

const h = vi.hoisted(() => ({ desktop: true }))
vi.mock('@/lib/platform/utils', async (original) => ({
  ...(await original<typeof import('@/lib/platform/utils')>()),
  isPlatformTauri: () => h.desktop,
}))

const unload = () => {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event
}

describe('leaving the page while a run is live', () => {
  beforeEach(() => {
    useCoworkRun.setState({ runs: {} })
  })

  it('warns only when a run is live', () => {
    expect(shouldWarnBeforeLeaving(0)).toBe(false)
    expect(shouldWarnBeforeLeaving(1)).toBe(true)
  })

  it('asks the browser to confirm while a run is live, and not otherwise', () => {
    const { unmount } = renderHook(() => useLeaveGuard())
    expect(unload().defaultPrevented).toBe(false)

    act(() => {
      useCoworkRun.setState({ runs: { s1: { runId: 'r1', startedAt: Date.now() } } })
    })
    expect(unload().defaultPrevented).toBe(true)

    act(() => {
      useCoworkRun.setState({ runs: {} })
    })
    expect(unload().defaultPrevented).toBe(false)
    unmount()
  })

  describe('by a key that reloads it', () => {
    const press = (key: string, held: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', { key, cancelable: true, bubbles: true, ...held })
      document.body.dispatchEvent(event)
      return event.defaultPrevented
    }
    const idle = () => {
      h.desktop = true
      useAppState.setState({ busyThreads: {}, currentStreamThreadId: undefined })
      useRoomsStore.setState({ runningRoomIds: [] })
      useChatSessions.setState({ sessions: {} })
    }
    beforeEach(idle)

    // On Windows the app keeps the browser from asking, so the key ended every
    // run in the window at once.
    it('does not happen in the app while anything is running', () => {
      const { unmount } = renderHook(() => useLeaveGuard())
      const working: [string, () => void][] = [
        ['a Cowork run', () => useCoworkRun.setState({ runs: { s1: { runId: 'r1', startedAt: 1 } } })],
        ['a chat reply', () => useAppState.setState({ busyThreads: { t1: true } })],
        ['a chat reply that streams', () => useAppState.setState({ currentStreamThreadId: 't1' })],
        // The marker above holds one chat, and is cleared by the next that ends.
        ['one of two chats', () => useChatSessions.setState({ sessions: { t1: { isStreaming: true }, t2: { isStreaming: false } } as never })],
        ['a room', () => useRoomsStore.setState({ runningRoomIds: ['room-1'] })],
      ]
      for (const [what, start] of working) {
        expect(press('F5'), what).toBe(false)
        act(start)
        expect(press('F5'), what).toBe(true)
        expect(press('F5', { ctrlKey: true }), what).toBe(true)
        expect(press('r', { ctrlKey: true }), what).toBe(true)
        expect(press('R', { ctrlKey: true, shiftKey: true }), what).toBe(true)
        expect(press('r'), what).toBe(false)
        expect(press('F4'), what).toBe(false)
        act(() => {
          useCoworkRun.setState({ runs: {} })
          idle()
        })
      }
      unmount()
      useCoworkRun.setState({ runs: { s1: { runId: 'r1', startedAt: 1 } } })
      expect(press('F5')).toBe(false)
    })

    it('is asked about in a browser, which can', () => {
      h.desktop = false
      useCoworkRun.setState({ runs: { s1: { runId: 'r1', startedAt: 1 } } })
      const { unmount } = renderHook(() => useLeaveGuard())
      expect(press('F5')).toBe(false)
      expect(unload().defaultPrevented).toBe(true)
      unmount()
    })
  })

  it('stops asking once the page that mounted the guard is gone', () => {
    useCoworkRun.setState({ runs: { s1: { runId: 'r1', startedAt: Date.now() } } })
    const { unmount } = renderHook(() => useLeaveGuard())
    expect(unload().defaultPrevented).toBe(true)
    unmount()
    expect(unload().defaultPrevented).toBe(false)
  })
})
