/**
 * A chat reply that works through more than the window holds is compacted on
 * the way, more than once if need be, and has to know what it did all along.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, net, offers, says as asks, selects } from '@/test/surfaces'
import {
  answers,
  calls,
  completes,
  delta,
  scripted,
  sends,
  within,
  type Reply,
  type Sent,
} from '@/test/scriptedServer'
import { writeChatCompaction } from '@/lib/chatCompaction'
import { cancelPrecompute, resetCompactionBreaker } from '@/lib/compactionGuard'
import { forgetAllServerLimits, rememberServerLimit } from '@/lib/contextLimitRecovery'

const WINDOW = 32_000

const text = (sent: Sent) => JSON.stringify(sent.messages)
const forSummary = (sent: Sent) => text(sent).includes('Summarize this earlier part')

/** The steps a text speaks of: the calls in it, and what a summary says was done. */
const stepsIn = (said: string): number[] => {
  const calls = [...said.matchAll(/part (\d+)/g)].map((m) => Number(m[1]))
  const done = [...said.matchAll(/did: ([\d ]+)/g)].flatMap((m) => m[1].trim().split(' '))
  return [...new Set([...calls, ...done.map(Number)])].sort((a, b) => a - b)
}

/** Step `n` of the reply: one call, unlike every other. */
const looks = (n: number): Reply =>
  sends(calls(`c${n}`, 'look', JSON.stringify({ q: `part ${n}` })), delta({}, 'tool_calls'))

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  forgetAllServerLimits()
  writeChatCompaction('t', null)
  resetCompactionBreaker('t')
  cancelPrecompute('t')
})
afterEach(() => {
  writeChatCompaction('t', null)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe.each([
  ['a server of one’s own', 'my-server', 'http://192.168.1.20:1234/v1'],
  // The summary goes into its system prompt.
  ['a service that takes a system message', 'groq', 'https://api.groq.com/openai/v1'],
])('a long chat reply over %s', (_, provider, base_url) => {
  const service = { provider, base_url, model: 'house-model' }

  /** A server that has the model take `steps` steps, and lists them when it sums up. */
  function serve(steps: number) {
    const server = scripted(
      [...Array.from({ length: steps }, (_, n) => looks(n)), answers('done')].map((reply) =>
        within(WINDOW, reply)
      ),
      (sent) =>
        forSummary(sent)
          ? completes(`<summary>did: ${stepsIn(text(sent)).join(' ')}</summary>`)
          : undefined
    )
    net.fetch = server.fetch
    return {
      get requests() {
        return server.sent.filter((sent) => !forSummary(sent))
      },
      get summaries() {
        return server.sent.filter(forSummary).length
      },
    }
  }

  function chat() {
    const chat = new Chat()
    chat.tools = { look: offers() }
    chat.result = () => 'a line of what it found. '.repeat(120)
    return chat
  }

  beforeEach(() => {
    selects(service)
    rememberServerLimit({ provider, baseUrl: base_url, model: service.model }, {
      contextTokens: WINDOW,
    } as never)
  })

  it('knows every step it took, however often it was compacted', async () => {
    const server = serve(60)
    const going = chat()
    expect(await going.say('Look everything up.')).toBe('done')
    expect(going.error).toBeUndefined()

    expect(server.requests).toHaveLength(61)
    server.requests.forEach((sent, n) => {
      expect(stepsIn(text(sent)), `request ${n}`).toEqual(Array.from({ length: n }, (_, i) => i))
    })
    expect(server.summaries).toBeGreaterThan(2)
  })

  it('goes on from its own calls when what was said before it was summed up', async () => {
    const server = serve(4)
    const going = chat()
    going.messages = Array.from({ length: 10 }, (_, n) => [
      asks(`Question ${n}?`),
      {
        id: `a-${n}`,
        role: 'assistant' as const,
        parts: [{ type: 'text' as const, text: 'a line of its answer. '.repeat(400) }],
      },
    ]).flat()
    expect(await going.say('Look everything up.')).toBe('done')

    expect(server.summaries).toBe(1)
    expect(server.requests).toHaveLength(5)
    server.requests.forEach((sent, n) => {
      expect(
        sent.messages.flatMap((m) => (m.tool_calls ?? []).map((call) => call.id)),
        `request ${n}`
      ).toEqual(Array.from({ length: n }, (_, i) => `c${i}`))
    })
  })
})
