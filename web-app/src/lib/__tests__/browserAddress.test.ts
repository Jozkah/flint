import { describe, expect, it } from 'vitest'
import { toWebAddress } from '../browserAddress'

describe('toWebAddress', () => {
  it('keeps a whole address and completes the usual short ones', () => {
    expect(toWebAddress('https://example.com/a?b=1#c')).toBe('https://example.com/a?b=1#c')
    expect(toWebAddress('  example.com ')).toBe('https://example.com/')
    expect(toWebAddress('docs.example.com/guide')).toBe('https://docs.example.com/guide')
    expect(toWebAddress('example.com:8443')).toBe('https://example.com:8443/')
    expect(toWebAddress('HTTP://Example.com')).toBe('http://example.com/')
  })

  it('takes http for this machine and for bare numbers, which have no certificate', () => {
    expect(toWebAddress('localhost')).toBe('http://localhost/')
    expect(toWebAddress('localhost:5173/radar?x=1')).toBe('http://localhost:5173/radar?x=1')
    expect(toWebAddress('127.0.0.1:3000')).toBe('http://127.0.0.1:3000/')
    expect(toWebAddress('[::1]:8080/x')).toBe('http://[::1]:8080/x')
    expect(toWebAddress('app.localhost:3000')).toBe('http://app.localhost:3000/')
    expect(toWebAddress('devbox:3000')).toBe('http://devbox:3000/')
  })

  it('is null for anything that is not a web address', () => {
    for (const typed of [
      '',
      '   ',
      'weather tomorrow',
      'weather',
      'file:///C:/Users/me/secret.txt',
      'javascript:alert(1)',
      'data:text/html,<h1>hi',
      'mailto:me@example.com',
      'https://',
      'http://user:pw@example.com/',
      'user:pw@example.com',
      'about:blank',
    ]) {
      expect(toWebAddress(typed), typed).toBeNull()
    }
  })
})
