import { describe, expect, it } from 'vitest'
import { clockParts, msToNextMinute } from '../startClock'

const at = new Date(2026, 11, 30, 17, 46, 12).getTime()

describe('clockParts', () => {
  it('sets the time apart from its half of the day', () => {
    expect(clockParts(at, 'en')).toMatchObject({ time: '5:46', period: 'PM', date: 'Wed, Dec 30' })
  })

  it('writes both the way the language does', () => {
    expect(clockParts(at, 'de-DE')).toMatchObject({ time: '17:46', period: '', date: 'Mi., 30. Dez.' })
    expect(clockParts(at, 'ja')).toMatchObject({ time: '17:46', period: '' })
    // Shipped as `vn`, a name no clock knows.
    expect(clockParts(at, 'vn').date).toBe(clockParts(at, 'vi').date)
    expect(clockParts(at, 'not a language').time).toMatch(/46/)
    expect(clockParts(at, undefined).time).toMatch(/46/)
  })
})

describe('msToNextMinute', () => {
  it('is just after the minute has changed', () => {
    const wait = msToNextMinute(at)
    expect(new Date(at + wait).getMinutes()).toBe(47)
    expect(wait).toBeLessThanOrEqual(48_020)
    expect(msToNextMinute(new Date(2026, 0, 1, 0, 0, 0).getTime())).toBe(60_020)
  })
})
