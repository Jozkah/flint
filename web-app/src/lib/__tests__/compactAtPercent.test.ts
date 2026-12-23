import { describe, expect, it } from 'vitest'
import {
  DEFAULT_COMPACTION_POLICY,
  clampCompactAtPercent,
  compactThresholdFor,
} from '@/lib/compactionPolicy'
import { DEFAULT_COMPACT_THRESHOLD, compactionTriggerTokens } from '@/lib/compaction'

const WINDOW = 100_000

describe('compact at N% of the context window', () => {
  it('defaults to automatic, so the built-in trigger is unchanged', () => {
    expect(DEFAULT_COMPACTION_POLICY.compactAtPercent).toBe(0)
    expect(compactThresholdFor(DEFAULT_COMPACTION_POLICY, DEFAULT_COMPACT_THRESHOLD)).toBe(
      DEFAULT_COMPACT_THRESHOLD
    )
    expect(compactThresholdFor(undefined, 0.8)).toBe(0.8)
    expect(compactionTriggerTokens(WINDOW)).toBe(80_000)
  })

  it('compacts at the chosen percentage', () => {
    const policy = { ...DEFAULT_COMPACTION_POLICY, compactAtPercent: 60 }
    const share = compactThresholdFor(policy, DEFAULT_COMPACT_THRESHOLD)
    expect(share).toBe(0.6)
    expect(compactionTriggerTokens(WINDOW, 0, share)).toBe(60_000)
  })

  it('clamps out-of-range values to 50-95 and keeps 0 as automatic', () => {
    expect(clampCompactAtPercent(0)).toBe(0)
    expect(clampCompactAtPercent(-5)).toBe(0)
    expect(clampCompactAtPercent(Number.NaN)).toBe(0)
    expect(clampCompactAtPercent(10)).toBe(50)
    expect(clampCompactAtPercent(99)).toBe(95)
    expect(clampCompactAtPercent(72.4)).toBe(72)
    const high = { ...DEFAULT_COMPACTION_POLICY, compactAtPercent: 100 }
    expect(compactThresholdFor(high, 0.8)).toBe(0.95)
  })
})
