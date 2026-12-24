/**
 * Replies that are not quite by the book. Servers that speak OpenAI's protocol
 * each do so in their own way, and a reply that a person could read must not end
 * a chat or a Cowork run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, cowork, net, says as asks, selects, type Service } from '@/test/surfaces'
import { streamText } from 'ai'
import { ModelFactory } from '@/lib/model-factory'
import {
  answers,
  calls,
  delta,
  httpError,
  says,
  scripted,
  sends,
  used,
  type Reply,
} from '@/test/scriptedServer'

const house: Service = {
  provider: 'my-server',
  base_url: 'https://llm.example.com/v1',
  model: 'house-model',
}

/** What the server says word for word, `[DONE]` included. */
const raw =
  (text: string): Reply =>
  () =>
    new Response(text, { headers: { 'content-type': 'text/event-stream' } })

/** A piece of a tool call as the server wrote it. */
const piece = (...tool_calls: Record<string, unknown>[]) => delta({ tool_calls })

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  selects(house)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('is whole although the server never says it is done, for a page that only reads it', async () => {
  net.fetch = scripted([sends(says('Guten Tag.'))]).fetch
  const errors: unknown[] = []
  const { model, base_url } = house
  const { text, finishReason } = streamText({
    model: await ModelFactory.createModel(model, { provider: 'my-server', base_url } as never),
    prompt: 'Translate: good day.',
    onError: ({ error }) => void errors.push(error),
  })
  expect(await text).toBe('Guten Tag.')
  expect(await finishReason).toBe('other')
  expect(errors).toEqual([])
})

describe('a failure told in an event of its own, as LM Studio does', () => {
  const failure =
    (message: string): Reply =>
    (sent) =>
      (sent.stream
        ? raw(`event: error\ndata: ${JSON.stringify({ error: { message }, message })}\n\n`)
        : httpError(400, message))(sent)

  it('is told to the user, in Chat and in Cowork', async () => {
    const crashed = 'The model has crashed without additional information.'
    net.fetch = scripted([failure(crashed)]).fetch
    const chat = new Chat()
    await chat.say('hello')
    expect(chat.error?.message).toBe(crashed)
    expect((await cowork([asks('go')])).outcome.errorText).toBe(crashed)
  })

  it('has room made for the next try when the prompt was too long', async () => {
    const long = 'word '.repeat(20_000)
    const server = scripted([answers('Here it is.')], (sent) =>
      JSON.stringify(sent.messages).length > 60_000
        ? failure(
            'Input does not fit in context length. The input has 31430 tokens, but the context length only supports 30000 tokens.'
          )
        : undefined
    )
    net.fetch = server.fetch
    const chat = new Chat()
    chat.messages = [
      asks(long, 'u1'),
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Read.' }] },
    ]
    expect(await chat.say('and now?')).toBe('Here it is.')
    expect(chat.error).toBeUndefined()
    expect(server.refused).toHaveLength(1)
  })

  it('is told in the words of a server that has a shape of its own', async () => {
    const chat = new Chat()
    for (const said of ['{"detail":"out of memory"}', 'out of memory']) {
      net.fetch = scripted([raw(`event: error\ndata: ${said}\n\n`)]).fetch
      await chat.say('hello')
      expect(chat.error?.message).toBe('out of memory')
    }
  })
})

describe('text is read', () => {
  it.each<[string, unknown[]]>([
    ['with an empty role in every piece', [
      delta({ role: 'assistant', content: 'Hello' }),
      delta({ role: '', content: ' there' }),
      delta({ role: '', content: '' }, 'stop'),
    ]],
    ['in parts', [
      delta({ role: 'assistant', content: [{ type: 'text', text: 'Hello' }] }),
      delta({ content: [{ type: 'text', text: ' there' }] }),
      delta({}, 'stop'),
    ]],
    ['with a last word on usage that has no choices', [
      delta({ role: 'assistant', content: 'Hello there' }),
      delta({}, 'stop'),
      { ...used(3), choices: null },
    ]],
  ])('%s', async (_, events) => {
    net.fetch = scripted([sends(...events)]).fetch
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('Hello there')
    expect(chat.error).toBeUndefined()
  })
})

describe('tool calls are made', () => {
  const whole = { name: 'look', arguments: '{"q":"x"}' }
  const begins = (id: string, more: object = {}) =>
    piece({ ...more, id, type: 'function', function: { name: 'look', arguments: '' } })
  const goesOn = (args: string, more: object = {}) =>
    piece({ ...more, function: { arguments: args } })
  it.each<[string, unknown[], string[]]>([
    ['without an id', [piece({ index: 0, type: 'function', function: whole })], ['x']],
    [
      'whose last piece is filed under another number',
      [
        calls('c1', 'look', ''),
        piece({ index: 0, function: { arguments: '{"q":' } }),
        piece({ index: 1, function: { arguments: '"x"}' } }),
      ],
      ['x'],
    ],
    ['whose pieces have no number', [begins('c1'), goesOn('{"q":'), goesOn('"x"}')], ['x']],
    [
      'side by side, their pieces without a number',
      [begins('c1'), goesOn('{"q":'), goesOn('"x"}'), begins('c2'), goesOn('{"q":"y"}')],
      ['x', 'y'],
    ],
    [
      'side by side under one number',
      [
        piece({ index: 0, id: 'c1', type: 'function', function: whole }),
        piece({ index: 0, id: 'c2', type: 'function', function: { name: 'look', arguments: '{"q":"y"}' } }),
      ],
      ['x', 'y'],
    ],
    [
      'side by side under one number, piece by piece',
      [
        begins('c1', { index: 0 }),
        goesOn('{"q":"x"}', { index: 0 }),
        begins('c2', { index: 0 }),
        goesOn('{"q":', { index: 0 }),
        goesOn('"y"}', { index: 0 }),
      ],
      ['x', 'y'],
    ],
    [
      'by turns, a piece of each',
      [
        begins('c1', { index: 0 }),
        begins('c2', { index: 1 }),
        goesOn('{"q":', { index: 0 }),
        goesOn('{"q":', { index: 1 }),
        goesOn('"x"}', { index: 0 }),
        goesOn('"y"}', { index: 1 }),
      ],
      ['x', 'y'],
    ],
    [
      'whose id and name are in every piece',
      ['{"q":', '"x"', '}', ''].map((args) =>
        piece({ index: 0, id: 'c1', type: 'function', function: { name: 'look', arguments: args } })
      ),
      ['x'],
    ],
    [
      'whose arguments begin with an empty object',
      [
        piece({ index: 0, id: 'c1', type: 'function', function: { name: 'look', arguments: '{}' } }),
        goesOn('{"q":"x"}', { index: 0 }),
      ],
      ['x'],
    ],
    [
      'whose arguments go on after their end',
      [begins('c1', { index: 0 }), goesOn('{"q":"x"}', { index: 0 }), goesOn('{"q":"x"}', { index: 0 })],
      ['x'],
    ],
    [
      'without arguments',
      [piece({ index: 0, id: 'c1', type: 'function', function: { name: 'look', arguments: '{}' } })],
      [undefined],
    ],
    [
      'whose name comes after the id',
      [piece({ index: 0, id: 'c1', function: { arguments: '' } }), piece({ index: 0, function: whole })],
      ['x'],
    ],
    [
      'next to one that never gets a name',
      [
        calls('c1', 'look', '{"q":"x"}'),
        piece({ index: 1, id: 'c2', type: 'function', function: { name: null, arguments: '' } }),
      ],
      ['x'],
    ],
    [
      'with arguments that are not text',
      [piece({ index: 0, id: 'c1', type: 'function', function: { name: 'look', arguments: { q: 'x' } } })],
      ['x'],
    ],
  ])('%s', async (_, events, asked) => {
    const last = structuredClone(events.pop()) as ReturnType<typeof delta>
    last.choices[0].finish_reason = 'tool_calls'
    const server = scripted([sends(...events, last), answers('done')])
    net.fetch = server.fetch
    const { outcome, ran } = await cowork([asks('go')])
    expect(outcome.errorText).toBeUndefined()
    expect(ran.map((call) => call.input)).toEqual(asked.map((q) => ({ q })))
    expect(outcome.stoppedBy).toBe('done')
  })
})
