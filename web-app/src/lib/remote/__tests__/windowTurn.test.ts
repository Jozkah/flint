import { afterEach, describe, expect, it, vi } from 'vitest'
import { inWindowTurn } from '../windowTurn'

afterEach(() => vi.useRealTimers())

const deferred = () => {
  let done!: () => void
  const promise = new Promise<void>((r) => (done = r))
  return { promise, done }
}

describe('inWindowTurn', () => {
  it('lets one conversation have the window until it is served', async () => {
    const log: string[] = []
    const first = deferred()
    const a = inWindowTurn(async () => {
      log.push('open a')
      await first.promise
      log.push('sent a')
      return 'a'
    })
    const b = inWindowTurn(() => {
      log.push('open b')
      return 'b'
    })
    await new Promise((r) => setTimeout(r, 5))
    expect(log).toEqual(['open a'])
    first.done()
    expect(await Promise.all([a, b])).toEqual(['a', 'b'])
    expect(log).toEqual(['open a', 'sent a', 'open b'])
  })

  it('goes on after one that failed, and tells only its own caller', async () => {
    const a = inWindowTurn(() => Promise.reject(new Error('no view')))
    const b = inWindowTurn(() => 'b')
    await expect(a).rejects.toThrow('no view')
    expect(await b).toBe('b')
  })

  it('does not wait forever for one that hangs', async () => {
    vi.useFakeTimers()
    void inWindowTurn(() => new Promise(() => {}))
    const next = vi.fn(() => 'b')
    const b = inWindowTurn(next)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(next).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await b).toBe('b')
  })
})
