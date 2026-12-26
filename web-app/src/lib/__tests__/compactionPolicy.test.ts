import { describe, expect, it } from 'vitest'
import { compactionTriggerTokens } from '../compaction'
import {
  DEFAULT_COMPACTION_POLICY,
  effectiveReserve,
  getCompactionPolicy,
  outputHeadroom,
  replyCapWithin,
  replyReserve,
} from '../compactionPolicy'

describe('compactionPolicy (AH-076)', () => {
  it('uses the same defaults the backend does outside the desktop', async () => {
    const p = await getCompactionPolicy()
    expect(p).toEqual(DEFAULT_COMPACTION_POLICY)
    expect([p.reserveTokens, p.keepRecent, p.summaryMaxTokens, p.strategy, p.auto]).toEqual([
      16384, 8, 512, 'summarize', true,
    ])
  })

  it('keeps the larger of the reserve and the model output cap free', () => {
    expect(outputHeadroom(100_000, 2048, { reserveTokens: 16384 })).toBe(16384)
    expect(outputHeadroom(100_000, 32_000, { reserveTokens: 16384 })).toBe(32_000)
  })

  it('scales the autocompact buffer with the window', () => {
    const p = { reserveTokens: 16384 }
    const sizes = [8_192, 16_384, 32_768, 50_000, 128_000, 262_144]
    expect(sizes.map((w) => effectiveReserve(w, p))).toEqual([2048, 2048, 3276, 5000, 12_800, 16_384])
    for (const w of [1024, 4096, ...sizes]) {
      expect(effectiveReserve(w, p)).toBeLessThanOrEqual(Math.floor(w / 4))
    }
    expect(effectiveReserve(12_000, p)).toBe(2048)
    // A user-set smaller reserve still wins.
    expect(effectiveReserve(128_000, { reserveTokens: 4096 })).toBe(4096)
  })

  it('compacts before the buffer line at every window size', () => {
    const p = { reserveTokens: 16384 }
    for (const w of [8_192, 16_384, 32_768, 50_000, 128_000, 262_144]) {
      const reserve = effectiveReserve(w, p)
      const trigger = compactionTriggerTokens(w, reserve)
      expect(trigger).toBeLessThan(w - reserve)
      expect(trigger).toBeGreaterThan(w * 0.5)
    }
  })

  it('reserves only the user cap, else min(2048, 10%), for a local model', () => {
    const policy = { reserveTokens: 16384 }
    // The user's case: a 32K local Gemma kept 8192 free and refused 25K prompts.
    expect(replyReserve(32_768, undefined, policy, true)).toBe(2048)
    expect(replyReserve(8_192, undefined, policy, true)).toBe(819)
    expect(replyReserve(32_768, 1024, policy, true)).toBe(1024)
    expect(replyReserve(32_768, 0, policy, true)).toBe(2048)
  })

  it('never keeps more than half of the window for a reply', () => {
    const policy = { reserveTokens: 16384 }
    // Listed as 131,072 for both (gpt-oss-120b): the reply cap says nothing.
    expect(replyCapWithin(131_072, 131_072)).toBeUndefined()
    expect(replyReserve(131_072, 131_072, policy, false)).toBe(replyReserve(131_072, undefined, policy, false))
    // GLM-4.5: 98,304 of 131,072 left a quarter of the window to talk in.
    expect(replyCapWithin(131_072, 98_304)).toBe(65_536)
    expect(replyReserve(131_072, 98_304, policy, false)).toBe(65_536)
    // The model's cap over the small window its server runs it in.
    expect(replyReserve(8_192, 65_536, policy, true)).toBe(819)
    // One that fits is kept as it is, and so is "no cap" and an unknown window.
    expect(replyCapWithin(200_000, 64_000)).toBe(64_000)
    expect(replyCapWithin(200_000, 0)).toBe(0)
    expect(replyCapWithin(0, 64_000)).toBe(64_000)
  })

  it('keeps the cloud headroom unchanged', () => {
    const policy = { reserveTokens: 16384 }
    expect(replyReserve(200_000, undefined, policy, false)).toBe(outputHeadroom(200_000, 2048, policy))
    expect(replyReserve(32_768, 4096, policy, false)).toBe(8192)
  })

  it('takes no more than a quarter of a small window that nobody asked for', () => {
    const policy = { reserveTokens: 16384 }
    // Half of what LM Studio and Ollama start a model with.
    expect(replyReserve(4_096, undefined, policy, false)).toBe(1024)
    expect(replyReserve(8_192, undefined, policy, false)).toBe(2048)
    expect(replyReserve(4_096, 2048, policy, false)).toBe(2048)
  })

  it('gives way where every request already carries most of the window', () => {
    const policy = { reserveTokens: 16384 }
    // 10,589 tokens, 7,189 of them prompt and tools: a reply of 4,096 left
    // nothing to talk in.
    const left = 10_589 - 1_024 - 7_189
    expect(replyReserve(10_589, 4096, policy, false, left)).toBe(1188)
    expect(replyReserve(10_589, undefined, policy, false, left)).toBe(1188)
    expect(replyReserve(10_589, undefined, policy, true, left)).toBe(1058)
    expect(replyReserve(10_589, 4096, policy, false, 100)).toBe(512)
    // Nor is there anything to give way for in a window nobody knows.
    expect(replyReserve(0, 700, policy, false, -7_189)).toBe(700)
  })
})

describe('a reserve the user set', () => {
  const origins = (reserveTokens: 'default' | 'user' | 'project') => ({
    ...DEFAULT_COMPACTION_POLICY.origins,
    reserveTokens,
  })

  it('is not scaled down; only the default is', () => {
    const user = { ...DEFAULT_COMPACTION_POLICY, reserveTokens: 8_000, origins: origins('user') }
    expect(effectiveReserve(128_000, user)).toBe(8_000)
    expect(effectiveReserve(16_384, user)).toBe(4_096)
    const project = { ...user, origins: origins('project') }
    expect(effectiveReserve(50_000, project)).toBe(8_000)
    const dflt = { ...DEFAULT_COMPACTION_POLICY, reserveTokens: 8_000 }
    expect(effectiveReserve(50_000, dflt)).toBe(5_000)
  })

  // "Headroom kept free": at a server of one's own only the reply was counted.
  it.each([true, false])('is kept free wherever the model runs (its own server: %s)', (own) => {
    const user = { ...DEFAULT_COMPACTION_POLICY, reserveTokens: 8_000, origins: origins('user') }
    const project = { ...user, origins: origins('project') }
    for (const policy of [user, project]) {
      expect(replyReserve(65_536, undefined, policy, own)).toBe(8_000)
      expect(replyReserve(65_536, 1_024, policy, own)).toBe(8_000)
      // A longer reply is still allowed for.
      expect(replyReserve(65_536, 12_000, policy, own)).toBe(12_000)
    }
    const dflt = { ...DEFAULT_COMPACTION_POLICY, reserveTokens: 8_000 }
    expect(replyReserve(65_536, 1_024, dflt, own)).toBe(own ? 1_024 : 8_000)
  })

  it('moves the compaction trigger', () => {
    const user = { ...DEFAULT_COMPACTION_POLICY, reserveTokens: 30_000, origins: origins('user') }
    // 128K window at a 95% share: their 30K reserve puts the trigger under 98K,
    // the scaled default's 12.8K leaves it above 100K.
    const trigger = (policy: typeof DEFAULT_COMPACTION_POLICY) =>
      compactionTriggerTokens(128_000, effectiveReserve(128_000, policy), 0.95)
    expect(trigger(user)).toBeLessThan(98_000)
    expect(trigger(DEFAULT_COMPACTION_POLICY)).toBeGreaterThan(100_000)
  })
})
