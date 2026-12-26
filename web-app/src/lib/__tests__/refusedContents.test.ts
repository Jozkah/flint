/**
 * Servers, and the chat templates of models, that take only the plainest form
 * of a conversation: contents that are text and nothing else, and no message
 * from the system.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UIMessage } from 'ai'
import { Chat, cowork, net, says as asks, selects, type Service } from '@/test/surfaces'
import { plainContents } from '@/lib/model/refusedContents'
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

/** What Cowork sends when the user, or Flint, says something after a step. */
const looked = (): UIMessage[] => [
  asks('look for the key', 'u1'),
  {
    id: 'a1',
    role: 'assistant',
    parts: [
      { type: 'text', text: 'Let me look.' },
      ...['c1', 'c2'].map((toolCallId) => ({
        type: 'tool-look' as const,
        toolCallId,
        state: 'output-available' as const,
        input: { q: toolCallId },
        output: 'found',
      })),
    ],
  } as UIMessage,
]

describe('a server that is particular about who speaks after whom', () => {
  const mistral = {
    provider: 'mistral',
    base_url: 'https://api.mistral.ai/v1',
    model: 'mistral-large-latest',
  }

  it.each([
    ['Mistral', mistral],
    ['a Mistral on a server of one’s own', own],
  ])('takes no word from the user right after a result (%s)', async (_, service) => {
    selects(service)
    const server = scripted([answers('one'), answers('two')], ({ messages }) => {
      const at = messages.findIndex((m, i) => m.role === 'user' && messages[i - 1]?.role === 'tool')
      return at < 0 ? undefined : httpError(400, "Unexpected role 'user' after role 'tool'")
    })
    net.fetch = server.fetch
    const history = [...looked(), asks('and the box?', 'u2')]
    expect((await cowork(history)).outcome).toMatchObject({ stoppedBy: 'done' })
    expect(server.refused).toHaveLength(1)
    const { messages } = server.sent.at(-1)!
    expect(messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'tool',
      'assistant',
      'user',
    ])
    // Asked at once the right way from then on.
    expect((await cowork(history)).outcome).toMatchObject({ stoppedBy: 'done' })
    expect(server.refused).toHaveLength(1)
  })

  it.each<[string, { role: string; content: string }[]]>([
    [
      'After the optional system message, conversation roles must alternate user and assistant roles except for tool calls and results.',
      // A result is nobody's turn, so the user would speak twice in a row.
      [{ role: 'assistant', content: ' ' }],
    ],
    [
      'deepseek-reasoner does not support successive user or assistant messages (messages[1] and messages[2] in your input). You should interleave the user/assistant messages in the message sequence.',
      [],
    ],
  ])('wants turns, and has the calls and the system message kept: %s', (refusal, between) => {
    const quirk = plainContents({ baseUrl: 'https://x', modelId: refusal })
    const call = (id: string) => ({ id, function: { name: 'look', arguments: '{}' } })
    const system = { role: 'system', content: 'Be brief.' }
    const called = [
      { role: 'assistant', content: 'Let me look.', tool_calls: [call('c1'), call('c2')] },
      { role: 'tool', tool_call_id: 'c1', content: 'found' },
      { role: 'tool', tool_call_id: 'c2', content: 'found' },
    ]
    const user = (content: string) => ({ role: 'user', content })
    const sent = {
      messages: [system, user('one'), user('two'), ...called, user('three'), user('four')],
    }
    expect(quirk.fit(sent)).toBe(sent)
    expect(quirk.learn(refusal, sent)).toBe(true)
    expect(quirk.fit(sent).messages).toEqual([
      system,
      user('one\n\ntwo'),
      ...called,
      ...between,
      user('three\n\nfour'),
    ])
  })

  it('is told of the calls in words only when it has its turns and still refuses', () => {
    const refusal =
      'After the optional system message, conversation roles must alternate user/assistant/user/assistant/...'
    const quirk = plainContents({ baseUrl: 'https://x', modelId: 'a-template-without-tools' })
    const messages = [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'one' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c', function: { name: 'look', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c', content: 'found' },
    ]
    expect(quirk.learn(refusal, { messages })).toBe(true)
    const sent = quirk.fit({ messages })
    expect(sent.messages).toEqual(messages)
    expect(quirk.learn(refusal, sent)).toBe(true)
    const last = quirk.fit({ messages })
    // In one message with the request, the results read like a part of it, and
    // the model made the same calls again.
    expect(last.messages).toEqual([
      messages[0],
      { role: 'user', content: 'one' },
      { role: 'assistant', content: '…' },
      { role: 'user', content: '[look({}) returned]\nfound' },
    ])
    expect(quirk.learn(refusal, last)).toBe(false)
  })

  it('has what was said before a call said with it', () => {
    const quirk = plainContents({ baseUrl: 'https://x', modelId: 'said-before-a-call' })
    const call = { id: 'c', function: { name: 'look', arguments: '{}' } }
    const messages = [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'Let me look.' },
      { role: 'assistant', content: '', tool_calls: [call] },
      { role: 'tool', tool_call_id: 'c', content: 'found' },
      { role: 'assistant', content: 'There.' },
    ]
    quirk.learn('After the optional system message, conversation roles must alternate …', { messages })
    expect(quirk.fit({ messages }).messages).toEqual([
      messages[0],
      { role: 'assistant', content: 'Let me look.', tool_calls: [call] },
      ...messages.slice(3),
    ])
  })

  it('takes words and calls only in messages of their own', async () => {
    selects(own)
    const server = scripted([answers('one')], ({ messages }) =>
      messages.some((m) => m.content && m.tool_calls?.length)
        ? httpError(400, 'Assistant message must have either content or tool_calls, but not both.')
        : undefined
    )
    net.fetch = server.fetch
    expect((await cowork(looked())).outcome).toMatchObject({ stoppedBy: 'done' })
    const { messages } = server.sent.at(-1)!
    expect(messages.slice(2, 4)).toMatchObject([
      { role: 'assistant', content: 'Let me look.' },
      { role: 'assistant', tool_calls: [{ id: 'c1' }, { id: 'c2' }] },
    ])
  })

  it('does not take the thinking of another model back', async () => {
    selects(mistral)
    const server = scripted([answers('one'), answers('two')], ({ messages }) =>
      JSON.stringify(messages).includes('"thinking"')
        ? httpError(
            400,
            'Thinking chunks in assistant message are not supported by this tokenizer: missing special token [THINK]'
          )
        : undefined
    )
    net.fetch = server.fetch
    const chat = new Chat()
    chat.messages = [
      asks('where is the key?', 'u1'),
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: 'Where could it be' },
          { type: 'text', text: 'In the shed.' },
        ],
      },
    ]
    expect(await chat.say('and the box?')).toBe('one')
    expect(chat.error).toBeUndefined()
    expect(server.sent.at(-1)!.messages[2].content).toEqual('In the shed.')
    expect(await chat.say('more')).toBe('two')
    expect(server.refused).toHaveLength(1)
  })
})
