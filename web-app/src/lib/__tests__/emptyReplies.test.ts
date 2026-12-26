/**
 * Replies with neither a word nor a call in them. Gemini, Kimi and gpt-oss end
 * one now and then as if they were done, more often than not right after a
 * tool's result, and a chat was left without its answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, cowork, net, room, says as asks, selects, subagent, type Service } from '@/test/surfaces'
import { answers, calls, delta, scripted, sends, thinks, type Reply, type Sent } from '@/test/scriptedServer'
import { geminiServer, type Part } from '@/test/geminiServer'

const house: Service = {
  provider: 'my-server',
  base_url: 'https://llm.example.com/v1',
  model: 'house-model',
}

const nothing: Reply = sends(delta({ role: 'assistant', content: '' }), delta({}, 'stop'))
const onlyThinks: Reply = sends(thinks('The user greets me.'), delta({}, 'stop'))
const looks: Reply = sends(calls('c1', 'look', '{"q":"x"}'), delta({}, 'tool_calls'))
const HINT = 'no text and no tool call'

/** What the last message of a request says. */
const lastWords = ({ messages }: Sent) => JSON.stringify(messages.at(-1))

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  selects(house)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a chat whose model says nothing', () => {
  it.each<[string, Reply]>([
    ['an empty reply', nothing],
    ['only thinking', onlyThinks],
    ['a line break', sends(delta({ role: 'assistant', content: '\n' }), delta({}, 'stop'))],
    ['the word of a call that never came', sends(delta({ role: 'assistant' }), delta({}, 'tool_calls'))],
  ])('is answered all the same: %s', async (_what, silence) => {
    const server = scripted([silence, answers('Hello!')])
    net.fetch = server.fetch
    const chat = new Chat()
    expect((await chat.say('hi there')).trim()).toBe('Hello!')
    expect(chat.error).toBeUndefined()
    expect(server.sent).toHaveLength(2)
    expect(lastWords(server.sent[1])).toContain('hi there')
    expect(lastWords(server.sent[1])).toContain(HINT)
    // The user never said that.
    expect(JSON.stringify(chat.messages)).not.toContain(HINT)
  })

  it('is answered after a tool’s result', async () => {
    const server = scripted([looks, nothing, answers('It is there.')])
    net.fetch = server.fetch
    const chat = new Chat()
    expect(await chat.say('look for it')).toBe('It is there.')
    expect(server.sent).toHaveLength(3)
    expect(server.sent[2].messages.map((m) => m.role)).toEqual([
      'system', 'user', 'assistant', 'tool', 'user',
    ])
    expect(lastWords(server.sent[2])).toContain(HINT)
  })

  it('may call a tool when asked again', async () => {
    const server = scripted([nothing, looks, answers('It is there.')])
    net.fetch = server.fetch
    const chat = new Chat()
    expect(await chat.say('look for it')).toBe('It is there.')
    expect(chat.messages.at(-1)?.parts).toContainEqual(
      expect.objectContaining({ type: 'tool-look', output: 'found' })
    )
  })

  it('is asked twice more and then left as it is', async () => {
    const server = scripted([nothing])
    net.fetch = server.fetch
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('')
    expect(chat.error).toBeUndefined()
    expect(server.sent).toHaveLength(3)
  })

  it('is left as it is when nobody answers the second time', async () => {
    const down: Reply = () => new Response('no', { status: 400 })
    const server = scripted([nothing, down])
    net.fetch = server.fetch
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('')
    expect(chat.error).toBeUndefined()
  })

  it('is asked in words alone where it has no tools', async () => {
    const server = scripted([nothing, answers('Hello!')])
    net.fetch = server.fetch
    const chat = new Chat()
    chat.tools = {}
    expect(await chat.say('hi')).toBe('Hello!')
    expect(lastWords(server.sent[1])).toContain(HINT)
    expect(lastWords(server.sent[1])).not.toContain('or call a tool')
  })

  it('is not asked again once the user pressed Stop', async () => {
    const server = scripted([sends(thinks('Hm.'), thinks(' Well.'), delta({}, 'stop')), answers('no')])
    net.fetch = server.fetch
    const chat = new Chat()
    await chat.say('hi', (reply) => reply.parts.some((p) => p.type === 'reasoning'))
    expect(server.sent).toHaveLength(1)
  })
})

describe('a reply that is not asked for again', () => {
  it.each(['no', '4', 'Ja.', '…'])('is short: %s', async (word) => {
    const server = scripted([answers(word)])
    net.fetch = server.fetch
    expect(await new Chat().say('hi')).toBe(word)
    expect(server.sent).toHaveLength(1)
  })

  it('is the rest of one that was whole already', async () => {
    const server = scripted([nothing])
    net.fetch = server.fetch
    const chat = new Chat()
    chat.messages = [asks('tell me a story')]
    expect(await chat.resume('It was a dark night.')).toBe('It was a dark night.')
    expect(server.sent).toHaveLength(1)
  })

  it('was declined', async () => {
    const server = scripted([sends(delta({ role: 'assistant' }), delta({}, 'content_filter'))])
    net.fetch = server.fetch
    await new Chat().say('hi')
    expect(server.sent).toHaveLength(1)
  })

  it('is a picture', async () => {
    const google: Service = {
      provider: 'gemini',
      base_url: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-3-pro-image',
      over: { api_type: 'google' },
    }
    selects(google)
    const picture = { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } } as Part
    const server = geminiServer([[picture]])
    net.fetch = server.fetch
    const chat = new Chat()
    await chat.say('draw a cat')
    expect(chat.error).toBeUndefined()
    expect(chat.messages.at(-1)?.parts.map((p) => p.type)).toContain('file')
    expect(server.sent).toHaveLength(1)
  })
})

describe('elsewhere', () => {
  it('a participant of a room is asked again', async () => {
    const server = scripted([nothing, answers('I say yes.'), onlyThinks, answers('I say no.')])
    net.fetch = server.fetch
    expect(await room(house, 2)).toEqual([
      ['complete', 'I say yes.'],
      ['complete', 'I say no.'],
    ])
    expect(server.sent).toHaveLength(4)
  })

  it('a Cowork run and a subagent see to it themselves, and only once', async () => {
    const server = scripted([nothing])
    net.fetch = server.fetch
    await cowork([asks('go')])
    expect(server.sent).toHaveLength(3)
    server.sent.length = 0
    await subagent(house)
    expect(server.sent).toHaveLength(3)
  })
})
