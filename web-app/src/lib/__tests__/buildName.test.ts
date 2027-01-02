import { describe, expect, it } from 'vitest'
import { buildName } from '../buildName'

describe('buildName', () => {
  it.each([
    ['v1.2.0-rc6', 'a1b2c3d4e5', 'v1.2.0 (v1.2.0-rc6)'],
    ['nightly-20270102-05', 'a1b2c3d4e5', 'v1.2.0 (nightly-20270102-05)'],
    ['v1.2.0', 'a1b2c3d4e5', 'v1.2.0'],
    // Built on a computer of one's own.
    ['', 'a1b2c3d4e5', 'v1.2.0 (a1b2c3d)'],
    ['', '', 'v1.2.0'],
  ])('tells the build %s %s apart: %s', (tag, commit, name) => {
    expect(buildName('1.2.0', tag, commit)).toBe(name)
  })
})
