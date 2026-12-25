import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWaitAtMost } from '../useWaitAtMost'

describe('useWaitAtMost', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  const waitFor = (waiting: boolean, key: string) => ({ waiting, key })
  const start = () =>
    renderHook(({ waiting, key }) => useWaitAtMost(waiting, 5_000, key), { initialProps: waitFor(true, 'a') })

  it('waits until it is there', () => {
    const { result, rerender } = start()
    expect(result.current).toBe(true)
    rerender(waitFor(false, 'a'))
    expect(result.current).toBe(false)
  })

  it('goes on without it after the time, and waits anew for something else', () => {
    const { result, rerender } = start()
    act(() => void vi.advanceTimersByTime(4_999))
    expect(result.current).toBe(true)
    act(() => void vi.advanceTimersByTime(1))
    expect(result.current).toBe(false)
    rerender(waitFor(true, 'b'))
    expect(result.current).toBe(true)
  })
})
