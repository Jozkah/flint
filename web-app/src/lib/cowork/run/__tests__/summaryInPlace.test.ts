import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UIMessage } from 'ai'

vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: {
    getState: () => ({ getProviderByName: () => ({ base_url: 'https://llm-host/v1' }) }),
  },
}))
vi.mock('@/lib/toolActivity', () => ({ recordLifecycle: vi.fn() }))

import { createCompactRun } from '../compactRun'
import { summaryInPlace } from '../summaryInPlace'
import { APP_NOTE } from '@/lib/appNotes'
import { DEFAULT_COMPACTION_POLICY, summaryTokensIn } from '@/lib/compactionPolicy'
import { forgetAllServerLimits } from '@/lib/contextLimitRecovery'
import { measureContextPack } from '@/lib/coworkContext'

const BRIEF = `<summary>**Found:** ${'the port is 8443. '.repeat(10)}**Open:** try it.</summary>`

const say = (id: string, text: string, role: 'user' | 'assistant' = 'user', metadata?: object) =>
  ({ id, role, parts: [{ type: 'text', text }], ...(metadata ? { metadata } : {}) }) as UIMessage
/** A step whose result comes to about `tokens`. */
const step = (id: string, tokens: number) =>
  ({
    id,
    role: 'assistant',
    parts: [
      {
        type: 'dynamic-tool',
        toolName: 'read',
        toolCallId: id,
        state: 'output-available',
        input: { path: id },
        output: 'x'.repeat(tokens * 3.5),
      },
    ],
  }) as unknown as UIMessage

describe('what is taken for a summary', () => {
  const plan = { pinned: [], summarize: [say('u1', 'find the port')], keep: [step('s9', 10)] }
  const from = (reply: string | null, tokens = 512) => summaryInPlace(plan, async () => reply, tokens)

  it('is what stands between the marks, without them', async () => {
    expect(await from(`Here it is.\n${BRIEF}`)).toMatch(/^\*\*Found:\*\* the port is 8443\.[^<]*try it\.$/)
  })

  it.each([
    ['no answer', null],
    ['an answer that goes on with the work', 'Now I open the next file. '.repeat(20)],
    ['a summary that says nothing', '<summary>(none)</summary>'],
  ])('is not %s', async (_, reply) => {
    expect(await from(reply)).toBeNull()
  })

  it('keeps its beginning and its end where it is far too long', async () => {
    const long = `<summary>BEGIN ${'and so on. '.repeat(2_000)} END</summary>`
    const kept = (await from(long, 512))!
    expect(kept.length).toBeLessThan(512 * 7 + 200)
    expect(kept).toMatch(/^BEGIN[^]*left out of this summary[^]*END$/)
  })
})

describe('what the model is asked about', () => {
  const asked = async (keep: UIMessage[]) => {
    const ask = vi.fn(async () => BRIEF)
    await summaryInPlace({ pinned: [], summarize: [say('u1', 'the first task')], keep }, ask, 1_000)
    return (ask.mock.calls[0] as unknown as [UIMessage[], string])
  }

  it('is what is folded, with the request that is being worked on', async () => {
    const [messages] = await asked([say('u2', 'the second task'), step('s1', 10)])
    expect(messages.map((m) => m.id)).toEqual(['u1', 'u2'])
  })

  it('has no note of the app in it that is not folded', async () => {
    const [messages, question] = await asked([step('s1', 10), say('n1', 'go on', 'user', APP_NOTE)])
    expect(messages.map((m) => m.id)).toEqual(['u1'])
    expect(question).toContain('750 words at most')
  })
})

describe('how long it may be', () => {
  const policy = (summaryMaxTokens: number) => ({
    ...DEFAULT_COMPACTION_POLICY,
    summaryMaxTokens,
    origins: { ...DEFAULT_COMPACTION_POLICY.origins, summaryMaxTokens: 'user' as const },
  })
  it.each([
    [16_384, 512],
    [128_000, 1_280],
    [400_000, 4_000],
    [1_048_576, 4_096],
  ])('goes by a window of %i', (window, tokens) => {
    expect(summaryTokensIn(window, DEFAULT_COMPACTION_POLICY)).toBe(tokens)
  })
  it('is what the user has set, if they have', () => {
    expect(summaryTokensIn(400_000, policy(256))).toBe(256)
  })
})

describe('when a run asks its model', () => {
  beforeEach(() => forgetAllServerLimits())

  const WINDOW = 60_000
  const setup = (over: { selectedProvider?: string; standsIn?: boolean } = {}) => {
    const summarize = vi.fn(async () => 'from the transcript')
    const ask = vi.fn(async () => BRIEF)
    const compact = createCompactRun({
      sid: 's',
      runId: 'r',
      autoCompact: true,
      runWindow: WINDOW,
      compactionPolicy: DEFAULT_COMPACTION_POLICY,
      selectedProvider: over.selectedProvider ?? 'gateway',
      selectedModelId: 'm',
      transport: {
        measureContext: (messages, window) =>
          measureContextPack({
            systemPrompt: 'You work.',
            toolSchemas: {},
            messages,
            configuredContextTokens: window,
          }),
        toolsFor: () => ({}),
        askedOf: { provider: 'gateway', baseUrl: 'https://llm-host/v1', model: 'm', standsIn: !!over.standsIn },
      },
      summarize,
      getLearnedWindow: () => null,
      setLearnedWindow: () => {},
      setCompacting: () => {},
      pushLive: () => {},
    })
    const signal = new AbortController().signal
    return {
      ask,
      summarize,
      before: (messages: UIMessage[], counted?: number) =>
        compact(messages, 'threshold', signal, undefined, counted, ask),
      refused: (messages: UIMessage[]) =>
        compact(messages, 'context-error', signal, new Error('The prompt is too long'), undefined, ask),
    }
  }
  const begun = [say('u', 'look'), step('s1', 12_000), step('s2', 12_000)]

  it('has the summary from it', async () => {
    const run = setup()
    expect(await run.before(begun)).toBeNull()
    const out = await run.before([...begun, step('s3', 25_000)])
    expect(run.ask).toHaveBeenCalledTimes(1)
    expect(run.summarize).not.toHaveBeenCalled()
    expect(JSON.stringify(out)).toContain('the port is 8443')
  })

  it.each([
    ['an external agent, which would set to work', { selectedProvider: 'acp' }],
    ['a model that stands in, which may not know all of it', { standsIn: true }],
  ])('does not ask %s', async (_, over) => {
    const run = setup(over)
    await run.before(begun)
    await run.before([...begun, step('s3', 25_000)])
    expect(run.ask).not.toHaveBeenCalled()
    expect(run.summarize).toHaveBeenCalled()
  })

  it('does not ask about more than fits', async () => {
    const run = setup()
    await run.before([say('u', 'look'), step('s1', 40_000), step('s2', 40_000), step('s3', 100)])
    expect(run.ask).not.toHaveBeenCalled()
    expect(run.summarize).toHaveBeenCalled()
  })

  // By the server's count the request before was over the window that is set. It
  // took it all the same, and this is a part of it.
  it('asks about what the server took before, whatever that comes to', async () => {
    const run = setup()
    const large = [say('u', 'look'), step('s1', 16_000), step('s2', 16_000)]
    await run.before(large)
    await run.before([...large, step('s3', 100)], 62_000)
    expect(run.ask).toHaveBeenCalledTimes(1)
  })

  // A server that refuses a request has said nothing of the one before it.
  it('asks after a refusal about what the server took before, and about nothing else', async () => {
    const first = setup()
    await first.refused([...begun, step('s3', 10_000)])
    expect(first.ask).not.toHaveBeenCalled()

    const later = setup()
    await later.before(begun)
    await later.before([...begun, step('s3', 10_000)])
    await later.refused([...begun, step('s3', 10_000)])
    expect(later.ask).toHaveBeenCalledTimes(1)
  })
})
