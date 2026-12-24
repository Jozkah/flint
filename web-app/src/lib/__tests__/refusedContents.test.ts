/**
 * Servers, and the chat templates of models, that take only the plainest form
 * of a conversation: contents that are text and nothing else, and no message
 * from the system.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, net, selects, type Service } from '@/test/surfaces'
import {
  answers,
  calls,
  delta,
  httpError,
  scripted,
  sends,
  type Sent,
} from '@/test/scriptedServer'

const own: Service = {
  provider: 'my-vllm',
  base_url: 'https://llm.example.com/v1',
  model: 'house-model',
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const twoParts = (chat: Chat) => {
  const last = chat.messages.at(-1)!
  last.parts = [...last.parts, { type: 'text', text: 'and the document' }]
}

describe('a chat with a server that takes', () => {
  it.each([
    ['Groq', "'messages.1' : for 'role:user' the following must be satisfied[('messages.1.content' : value must be a string)]"],
    ['NVIDIA', 'messages.1.content: Input should be a valid string'],
    ['a server in Rust', 'Failed to deserialize the JSON body into the target type: messages[1].content: invalid type: sequence, expected a string'],
  ])('only text for a content gets it as text (%s)', async (_, refusal) => {
    selects(own)
    const plain = ({ messages }: Sent) =>
      messages.some((m) => typeof m.content !== 'string') ? httpError(400, refusal) : undefined
    const server = scripted([answers('one'), answers('two')], plain)
    net.fetch = server.fetch
    const chat = new Chat()
    chat.messages = [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'read this' }] }]
    twoParts(chat)
    expect(await chat.goOn()).toBe('one')
    expect(chat.error).toBeUndefined()
    expect(server.sent.at(-1)?.messages.at(-1)?.content).toMatch(/read this\s+and the document/)
    expect(await chat.say('more')).toBe('two')
    expect(server.refused).toHaveLength(1)
  })

  it.each([
    ['Gemma', 'System role not supported'],
    ['an early Mistral', 'Conversation roles must alternate user/assistant/user/assistant/...'],
    ['Gemma at Google', 'Developer instruction is not enabled for models/gemma-3-27b-it'],
  ])('no system message gets those words from the user (%s)', async (_, refusal) => {
    selects(own)
    const templated = ({ messages }: Sent) =>
      messages.some((m) => m.role === 'system') ? httpError(400, refusal) : undefined
    const server = scripted([answers('one'), answers('two')], templated)
    net.fetch = server.fetch
    const chat = new Chat('Answer in French.')
    expect(await chat.say('hi')).toBe('one')
    expect(chat.error).toBeUndefined()
    const [first, ...rest] = server.sent.at(-1)!.messages
    expect(first).toMatchObject({ role: 'user' })
    expect(first.content).toMatch(/^Answer in French\.[^]*\n\nhi$/)
    expect(rest).toEqual([])
    expect(await chat.say('more')).toBe('two')
    expect(server.refused).toHaveLength(1)
  })

  it.each([
    ['said something first', 'Let me look.'],
    ['said nothing first', ''],
  ])('no tool messages is told what a model before it did (it %s)', async (_, first) => {
    selects({ ...own, model: 'the-model-before' })
    net.fetch = scripted([
      sends(
        ...(first ? [delta({ content: first })] : []),
        calls('c1', 'look', '{"q":"x"}'),
        delta({}, 'tool_calls')
      ),
      answers('It is in the shed.'),
    ]).fetch
    const chat = new Chat()
    await chat.say('where is it?')

    selects(own)
    const inTurns = ({ messages }: Sent) =>
      messages.some((m, i) => m.role !== (i % 2 ? 'assistant' : 'user'))
        ? httpError(400, 'Conversation roles must alternate user/assistant/user/assistant/...')
        : undefined
    const server = scripted([answers('one'), answers('two')], inTurns)
    net.fetch = server.fetch
    expect(await chat.say('and the key?')).toBe('one')
    expect(chat.error).toBeUndefined()
    const { messages } = server.sent.at(-1)!
    const told = JSON.stringify(messages)
    for (const words of ['where is it?', first, 'look', 'found', 'It is in the shed.', 'and the key?'])
      expect(told).toContain(words)
    expect(told).not.toContain('tool_calls')
    expect(await chat.say('more')).toBe('two')
  })
})
