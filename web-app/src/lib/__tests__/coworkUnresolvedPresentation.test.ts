import { describe, expect, it } from 'vitest'
import { notOfferedForSummary } from '../coworkUnresolvedPresentation'
import type { UnresolvedItem } from '../coworkRunOutcome'

const notOffered = (target: string): UnresolvedItem => ({
  kind: 'refused',
  tool: 'write',
  target,
  readOnly: true,
})

describe('notOfferedForSummary', () => {
  it('leaves out calls that failed, were refused or stopped, and the stop itself', () => {
    const unresolved: UnresolvedItem[] = [
      { kind: 'stop', reason: 'loop' },
      { kind: 'failed', tool: 'todo', target: '', detail: 'cannot start' },
      { kind: 'failed', tool: 'read', target: 'gone.json' },
      { kind: 'refused', tool: 'bash', target: 'rm -rf x' },
      { kind: 'cancelled', tool: 'bash', target: 'npm test' },
      { kind: 'check-failed', command: 'npm test', exitCode: 1 },
    ]
    expect(notOfferedForSummary({ unresolved })).toEqual([])
  })

  it('keeps changes that a read-only turn did not offer, each file once', () => {
    const unresolved = ['a.ts', 'b.ts', 'a.ts', 'c.ts', 'd.ts'].map(notOffered)
    expect(
      notOfferedForSummary({ unresolved }).map((item) => item.target)
    ).toEqual(['b.ts', 'c.ts', 'd.ts'])
  })
})
