/**
 * Chats on a server with little room: Ollama and LM Studio start a model with
 * 4,096 tokens unless told otherwise.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, net, offers, selects } from '@/test/surfaces'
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
import { SUMMARY_HEADER } from '@/lib/compaction'
import { cancelPrecompute, resetCompactionBreaker } from '@/lib/compactionGuard'
import { forgetAllServerLimits, rememberServerLimit } from '@/lib/contextLimitRecovery'
import { MCP_FIND_TOOLS_NAME, resetMcpDeck } from '@/lib/mcp-orchestrator/tool-budget'

const own = { provider: 'my-server', base_url: 'http://192.168.1.20:1234/v1', model: 'house-model' }
const hosted = { provider: 'gateway', base_url: 'https://llm-host/v1', model: 'house-model' }

const size = (sent: Sent) => Math.ceil(JSON.stringify([sent.messages, sent.tools]).length / 3.5)
const text = (sent: Sent) => JSON.stringify(sent.messages)
const forSummary = (sent: Sent) => text(sent).includes('Summarize this earlier part')

const words = (n: number) => 'some words of an answer '.repeat(Math.ceil(n / 24)).slice(0, n)

/** A server with room for `window` tokens, that says so when it is asked for more. */
function serve(window: number, replies: Reply[], summary = 'the code word is amber heron') {
  let refused = 0
  const server = scripted(
    replies.map((reply) => (sent) => {
      if (size(sent) > window) refused++
      return within(window, reply)(sent)
    }),
    (sent) => (forSummary(sent) ? completes(`<summary>${summary}</summary>`) : undefined)
  )
  net.fetch = server.fetch
  return {
    ...server,
    get refusals() {
      return refused
    },
    get summaries() {
      return server.sent.filter(forSummary)
    },
    get requests() {
      return server.sent.filter((sent) => !forSummary(sent))
    },
  }
}

const knows = (window: number, service = own) =>
  rememberServerLimit(
    { provider: service.provider, baseUrl: service.base_url, model: service.model },
    { contextTokens: window } as never
  )

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  forgetAllServerLimits()
  writeChatCompaction('t', null)
  resetCompactionBreaker('t')
  cancelPrecompute('t')
  resetMcpDeck('t')
})
afterEach(() => {
  writeChatCompaction('t', null)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe.each([
  ['a server of one’s own', own],
  ['a hosted service', hosted],
])('a chat in a small window of %s', (_, service) => {
  beforeEach(() => selects(service))

  it('is refused once for the window nobody knew, not at every message', async () => {
    const s = serve(2_500, [answers(words(900))])
    const chat = new Chat()
    await chat.say('The code word is amber heron.')
    for (let n = 0; n < 12; n++) {
      await chat.say(`Question ${n}?`)
      expect(chat.error).toBeUndefined()
    }
    expect(s.refusals).toBe(1)
  })

  it('still knows what was said first', async () => {
    knows(4_096, service)
    const s = serve(4_096, [answers(words(1_200))])
    const chat = new Chat(words(4_000))
    await chat.say('The code word is amber heron.')
    for (let n = 0; n < 12; n++) await chat.say(`Question ${n}?`)
    expect(chat.error).toBeUndefined()
    expect(s.requests.filter((sent) => !text(sent).includes('amber heron'))).toEqual([])
    expect(s.summaries.length).toBeLessThan(7)
  })

  it('goes on with a reply whose tools bring back more than the window', async () => {
    knows(4_096, service)
    const looks = (n: number): Reply =>
      sends(calls(`c${n}`, 'look', JSON.stringify({ q: `part ${n}` })), delta({}, 'tool_calls'))
    const s = serve(4_096, [...Array.from({ length: 10 }, (_, n) => looks(n)), answers('done')])
    const chat = new Chat(words(2_000))
    chat.tools = { look: offers() }
    chat.result = () => words(6_000)
    const said = await chat.say('The code word is amber heron. Look everything up.')
    expect(chat.error).toBeUndefined()
    expect(said).toBe('done')
  })

  // Half a dozen tools of one MCP server took 2,000 of 4,096 tokens whatever else
  // was in the request, and no message could be sent any more.
  it('leaves room for the conversation beside the tools of a server', async () => {
    knows(4_096, service)
    const s = serve(4_096, [answers(words(600))])
    const chat = new Chat(words(3_000))
    chat.tools = { look: offers(words(4_000)) }
    for (let n = 0; n < 6; n++) {
      chat.tools[`issue_${n}`] = offers(`Issue helper ${n}: ${words(1_400)}`)
      chat.servers[`issue_${n}`] = 'tracker'
    }
    await chat.say('The code word is amber heron. Tell me about the issue.')
    for (let n = 0; n < 5; n++) await chat.say(`Question ${n} on the issue?`)
    expect(chat.error).toBeUndefined()
    expect(s.requests.filter((sent) => !text(sent).includes('amber heron'))).toEqual([])
    // The model can still ask for one of them.
    expect(JSON.stringify(s.requests[0].tools)).toContain(MCP_FIND_TOOLS_NAME)
  })

  // Each says up to 4,096 characters, on every request.
  it('leaves room for it beside what those servers say about their tools', async () => {
    knows(4_096, service)
    const s = serve(4_096, [answers(words(600))])
    const chat = new Chat(words(3_000))
    for (const name of ['alpha', 'beta', 'gamma']) {
      chat.tools[`${name}_ping`] = offers('Ping it.')
      chat.servers[`${name}_ping`] = name
      chat.guides[name] = `${name} goes first. ${words(4_000)}`
    }
    await chat.say('The code word is amber heron. Ping them all.')
    for (let n = 0; n < 5; n++) await chat.say(`Question ${n}?`)
    expect(chat.error).toBeUndefined()
    expect(s.requests.filter((sent) => !text(sent).includes('amber heron'))).toEqual([])
    expect(text(s.requests[0])).toContain('alpha goes first.')
  })

  it('answers once more when asked to, however full the window is', async () => {
    knows(4_096, service)
    const s = serve(4_096, [answers(words(400))])
    const chat = new Chat(words(8_000))
    for (let n = 0; n < 4; n++) await chat.say(`Question ${n}? ${words(500)}`)
    for (let n = 0; n < 3; n++) {
      chat.messages = chat.messages.slice(0, -1)
      expect(await chat.goOn()).toBe(words(400))
    }
    expect(chat.error).toBeUndefined()
    expect(s.refusals).toBe(0)
  })

  it('does not sum up a conversation shorter than its own summary', async () => {
    knows(4_096, service)
    const s = serve(4_096, [answers('Fine.')])
    const chat = new Chat(words(8_400))
    for (let n = 0; n < 12; n++) await chat.say(`Question ${n}?`)
    expect(chat.error).toBeUndefined()
    expect(s.summaries).toEqual([])
  })
})
