/**
 * Chats and rooms on a server with little room: Ollama and LM Studio start a
 * model with 4,096 tokens unless told otherwise.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, net, offers, room, says, selects } from '@/test/surfaces'
import { EVERYTHING, OWN_TOOLS, textOf } from '@/test/ownTools'
import {
  answers,
  calls,
  completes,
  delta,
  fills,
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
import { useAgentToolsConfig } from '@/hooks/useAgentToolsConfig'
import { AGENT_TOOL_NAMES } from '@/lib/agentTools'
import { ENABLE_TOOLS_NAME, runChatEnableTools } from '@/lib/chatToolGroups'
import { withheld } from '@/lib/rooms/toolCatalog'
import { SESSION_MESSAGING_TOOLS } from '@/lib/sessionMessagingTools'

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

  it('is refused once where the user has set more than there is', async () => {
    selects({ ...service, window: 32_000 })
    const s = serve(4_096, [answers(words(900))])
    const chat = new Chat(words(2_000))
    for (let n = 0; n < 45; n++) {
      await chat.say(`Question ${n}?`)
      expect(chat.error).toBeUndefined()
    }
    expect(s.refusals).toBe(1)
  })

  it('learns of it from a reply that ended where it is full, before anything is refused', async () => {
    const s = serve(8_192, Array.from({ length: 60 }, () => fills(8_192, `${words(2_400)} END`)))
    const chat = new Chat(words(4_000))
    const said: string[] = []
    for (let n = 0; n < 24; n++) {
      said.push(await chat.say(`Question ${n}?`))
      expect(chat.error).toBeUndefined()
    }
    expect(said.filter((one) => !one.endsWith('END'))).toHaveLength(1)
    expect(s.refusals).toBe(0)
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

  // Each kept 2,000 characters however little room there was, and the chat gave up.
  it.each([
    [4_096, 4],
    [6_144, 8],
    [8_192, 12],
  ])('goes on in %i tokens when %i tools bring back a lot at once', async (window, count) => {
    knows(window, service)
    const looks = (step: number): Reply =>
      sends(
        ...Array.from({ length: count }, (_, n) =>
          calls(`c${step}-${n}`, 'look', JSON.stringify({ q: `part ${step} ${n}` }), n)
        ),
        delta({}, 'tool_calls')
      )
    const s = serve(window, [looks(0), looks(1), looks(2), answers('done')])
    const chat = new Chat(words(2_000))
    chat.tools = { look: offers() }
    chat.result = () => words(9_000)
    const said = await chat.say('The code word is amber heron. Look everything up.')
    expect(chat.error).toBeUndefined()
    expect(said).toBe('done')
    expect(s.refusals).toBe(0)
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

describe('a question on the side of a chat that is longer than the window', () => {
  const long = [
    'The code word is amber heron.',
    ...Array.from({ length: 40 }, (_, i) => `${i}: ${words(1_000)}`),
    'The last thing said is teal.',
  ]

  it.each([
    ['nobody knows', false],
    ['is known', true],
  ])('is answered from its beginning and its end where that %s', async (_, known) => {
    selects(own)
    if (known) knows(4_096)
    const server = serve(4_096, [completes('Teal.')])
    const chat = new Chat()
    chat.messages = long.map((said) => says(said))
    expect(await chat.aside('What was said last?')).toBe('Teal.')
    const asked = text(server.sent.at(-1)!)
    expect(asked).toContain('amber heron')
    expect(asked).toContain('The last thing said is teal.')
    expect(asked).toContain('Side question: What was said last?')
    expect(asked).toContain('left out')
    if (known) expect(server.refusals).toBe(0)
    else expect(server.refusals).toBeLessThan(5)
  })
})

describe('a chat in a small window with Agent tools on', () => {
  /** The app's own tools, as they are offered. */
  const ownTools = () =>
    Object.fromEntries(
      Object.entries(OWN_TOOLS)
        .filter(([name]) => /^web_/.test(name) || AGENT_TOOL_NAMES.has(name))
        .filter(([name]) => !SESSION_MESSAGING_TOOLS.has(name))
        .map(([name, tokens]) => [name, offers(textOf(tokens))])
    )
  const names = (sent: Sent) =>
    ((sent.tools ?? []) as { function: { name: string } }[]).map((t) => t.function.name)

  beforeEach(() => {
    selects(own)
    useAgentToolsConfig.setState({ agentToolsEnabled: true })
  })
  afterEach(() => useAgentToolsConfig.setState({ agentToolsEnabled: false }))

  const open = (window: number, replies: Reply[]) => {
    knows(window)
    const chat = new Chat('')
    chat.gated = true
    chat.tools = ownTools()
    return { chat, s: serve(window, replies) }
  }

  // The tools of a plain question took 6,000 tokens, those of a request that
  // names many subjects 15,000, and no message could be sent any more.
  it.each([
    [4_096, 'What does the readme say about errors?'],
    [6_144, 'What does the readme say about errors?'],
    [8_192, 'What does the readme say about errors?'],
    [4_096, EVERYTHING],
    [8_192, EVERYTHING],
    [16_384, EVERYTHING],
  ])('goes on in %i tokens after “%s”', async (window, first) => {
    const { chat, s } = open(window, [answers(words(600))])
    await chat.say(`The code word is amber heron. ${first}`)
    for (let n = 0; n < 4; n++) await chat.say(`Question ${n}?`)
    expect(chat.error).toBeUndefined()
    expect(s.requests.filter((sent) => !text(sent).includes('amber heron'))).toEqual([])
    expect(names(s.requests[0])).toEqual(expect.arrayContaining(['read', ENABLE_TOOLS_NAME]))
    // The same ones every time: a change has the prompt read again from the top.
    for (const sent of s.requests) expect(names(sent)).toEqual(names(s.requests[0]))
    // Its instructions speak of those, not of the ones that wait.
    const told = JSON.stringify(s.requests[0].messages[0])
    expect(told).toContain('act on an isolated scratch workspace')
    for (const name of ['bash', 'edit', 'memory_write', 'skill_write']) {
      expect(told.includes(name)).toBe(names(s.requests[0]).includes(name))
    }
  })

  it('keeps them when the instructions grow by a little', async () => {
    const { chat, s } = open(4_096, [answers('ok')])
    chat.system = words(1_200)
    await chat.say('What does the readme say about errors?')
    chat.system = words(1_700)
    await chat.say('And what else?')
    expect(names(s.requests[0])).toContain('read')
    expect(names(s.requests[1])).toEqual(names(s.requests[0]))
  })

  it('gives the model the tools it asks for in the place of others', async () => {
    const asks = (id: string, group: string): Reply =>
      sends(calls(id, ENABLE_TOOLS_NAME, JSON.stringify({ groups: [group] })), delta({}, 'tool_calls'))
    const { chat, s } = open(4_096, [asks('c1', 'edit'), asks('c2', 'browser'), asks('c3', 'web'), answers('done')])
    chat.result = (call) => {
      const { content, error } = runChatEnableTools('t', call.input)
      if (error) throw new Error(error)
      return content!
    }
    expect(await chat.say('What does the readme say about errors?')).toBe('done')
    const [first, second, third, last] = s.requests.map(names)
    expect(first).toEqual(['read', 'ls', 'find', 'grep', ENABLE_TOOLS_NAME])
    expect(second).toEqual(['write', 'edit', ENABLE_TOOLS_NAME])
    // Larger than the window allows whatever gives way to it: it is told so.
    expect(third).toEqual(second)
    expect(text(s.requests[2])).toContain('Not loaded: browser')
    expect(last).toEqual(['web_search', 'web_fetch', ENABLE_TOOLS_NAME])
  })
})

// Full access is forty tools, more than a window of 16,384 tokens: every turn
// was refused twice, and after three of them the room gave up.
describe('a room in a small window', () => {
  /** Something new every time: a room ends when its participants repeat themselves. */
  const point = (n: number, length: number) =>
    Array.from({ length: length / 6 }, (_, i) => `w${(n * 7_919 + i * 104_729) % 99_991}`)
      .join(' ')
      .slice(0, length)
  const talk = (length: number) =>
    Array.from({ length: 40 }, (_, n) => answers(point(n, length)))
  const names = (sent: Sent) =>
    ((sent.tools ?? []) as { function: { name: string } }[]).map((t) => t.function.name)
  const tools = (only: (name: string) => boolean) => () =>
    Object.fromEntries(
      Object.entries(OWN_TOOLS)
        .filter(([name]) => !withheld(name) && only(name))
        .map(([name, tokens]) => [name, offers(textOf(tokens))])
    )
  const all = tools(() => true)
  const reads = tools((name) => /^(read|ls|find|grep|web_.*|skill_read)$/.test(name))
  const spoken = (turns: number) => Array.from({ length: turns }, () => 'complete')

  beforeEach(() => selects(own))

  it.each([
    ['full', 6_144, 1_024, all],
    ['full', 8_192, 1_024, all],
    ['full', 16_384, 1_024, all],
    ['full', 24_576, 1_024, all],
    ['read', 6_144, 1_024, reads],
    ['read', 8_192, 1_024, reads],
    // The longest reply a room can be set to gives way to the tools.
    ['read', 8_192, 8_192, reads],
    ['read', 16_384, 8_192, reads],
  ] as const)('goes on with %s access in %i tokens, replies up to %i', async (access, window, replyTokens, own_) => {
    const s = serve(window, talk(3_000))
    const said = await room(own, 12, { access, tools: own_, window, replyTokens })
    expect(said.map(([status]) => status)).toEqual(spoken(12))
    expect(s.refusals).toBe(0)
    const turns = s.sent.filter((sent) => names(sent).length > 0)
    expect(turns.length).toBeGreaterThanOrEqual(12)
    for (const sent of turns) expect(names(sent)).toContain('read')
  })

  it('says again what broke off where the window ends, and from then on fits it', async () => {
    const window = 20_480
    const s = serve(window, Array.from({ length: 40 }, (_, n) => fills(window, `${point(n, 3_000)} END`)))
    const said = await room(own, 12, { access: 'full', tools: all, window: 200_000 })
    expect(said.filter(([status, one]) => status !== 'complete' || !one.endsWith('END'))).toEqual([])
    expect(said).toHaveLength(12)
    expect(s.refusals).toBe(0)
    const turns = s.sent.filter((sent) => !text(sent).includes('You summarise discussions'))
    expect(turns).toHaveLength(13)
  })

  it('is refused for it once, not at every message to the room', async () => {
    const s = serve(8_192, talk(1_500))
    for (let message = 0; message < 3; message++) {
      const said = await room(own, 4, { access: 'full', tools: all, window: 200_000 })
      expect(said.map(([status]) => status)).toEqual(spoken(4))
    }
    expect(s.refusals).toBe(1)
  })

  it('goes on without tools where not even the first have room', async () => {
    const s = serve(4_096, talk(1_500))
    const said = await room(own, 12, { tools: reads, window: 4_096 })
    expect(said.map(([status]) => status)).toEqual(spoken(12))
    expect(s.refusals).toBe(0)
    expect(s.sent.flatMap(names)).toEqual([])
    expect(text(s.sent[0])).toContain('You have no tools in this discussion')
  })

  it('gives a participant the tools it asks for in the place of others', async () => {
    const asks = (id: string, group: string): Reply =>
      sends(calls(id, ENABLE_TOOLS_NAME, JSON.stringify({ groups: [group] })), delta({}, 'tool_calls'))
    const s = serve(8_192, [asks('c1', 'shell'), asks('c2', 'computer'), answers('done')])
    expect(await room(own, 1, { access: 'full', tools: all, window: 8_192 })).toEqual([
      ['complete', 'done'],
    ])
    const [first, second, third] = s.sent.map(names)
    expect(first).toEqual(['read', 'ls', 'find', 'grep', 'write', 'edit', ENABLE_TOOLS_NAME])
    expect(second).toContain('bash')
    expect(third).toEqual(expect.arrayContaining(['computer', 'clipboard']))
    expect(s.refusals).toBe(0)
  })
})
