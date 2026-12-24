/**
 * The Responses API lets a request name earlier items instead of holding them.
 * What a name stands for is not always there: a reply that was stopped is never
 * stored, some organizations and servers store nothing, and another service
 * knows none of them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UIMessage } from 'ai'
import { Chat, cowork, net, says as asks, selects, type Service } from '@/test/surfaces'
import { calls, responsesServer, says, thinks, type Item, type Sent } from '@/test/responsesServer'

const openai: Service = {
  provider: 'openai',
  base_url: 'https://api.openai.com/v1',
  model: 'gpt-5',
}
/** A server of the user's own, or a gateway, on the same API. */
const gateway: Service = {
  provider: 'my gateway',
  base_url: 'https://llm.example.com/v1',
  model: 'house-model',
  over: { models: [{ id: 'house-model', capabilities: ['tools'], apiFormat: 'responses' }] },
}

const serve = (replies: Item[][], options?: { keeps: boolean }) => {
  const server = responsesServer(replies, options)
  net.fetch = server.fetch
  return server
}
const kinds = (sent: Sent) => sent.input.map((item) => item.type ?? item.role)
const isThinking = (reply: UIMessage) =>
  reply.parts.some((p) => p.type === 'reasoning' && p.text !== '')

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const services: [string, Service, { keeps: boolean }][] = [
  ['OpenAI', openai, { keeps: true }],
  ['OpenAI without data retention', openai, { keeps: false }],
  ['a server of the user’s own', gateway, { keeps: false }],
]

describe.each(services)('a chat with %s', (_, service, options) => {
  it('goes on after a reply that was stopped while the model was thinking', async () => {
    selects(service)
    const server = serve([[thinks('a long thought'), says('one')], [says('two')], [says('three')]], options)
    const chat = new Chat()
    await chat.say('hi', isThinking)
    expect(await chat.say('again')).toBe('two')
    expect(chat.error).toBeUndefined()
    expect(await chat.say('and again')).toBe('three')
    expect(server.refused).toEqual([])
  })

  it('goes on after a reply that was stopped while the model was writing', async () => {
    selects(service)
    const server = serve([[thinks('a thought'), says('one'), says('more')], [says('two')]], options)
    const chat = new Chat()
    await chat.say('hi', (reply) => reply.parts.some((p) => p.type === 'text' && p.text !== ''))
    expect(await chat.say('again')).toBe('two')
    expect(chat.error).toBeUndefined()
    expect(server.refused).toEqual([])
    // What it had said by then is part of the conversation.
    expect(JSON.stringify(server.sent[1].input)).toContain('"one"')
  })

  it('runs tools and answers the next message', async () => {
    selects(service)
    const server = serve(
      [
        [thinks('first'), calls('c1', 'look')],
        [thinks('second'), calls('c2', 'look'), calls('c3', 'look')],
        [thinks('third'), says('done')],
        [says('more')],
      ],
      options
    )
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('done')
    expect(await chat.say('again')).toBe('more')
    expect(chat.error).toBeUndefined()
    expect(server.refused).toEqual([])
    expect(server.sent.flatMap(kinds)).not.toContain('item_reference')
  })
})

it('keeps what the model thought on the way to a result', async () => {
  selects(openai)
  const server = serve([[thinks('first'), calls('c1', 'look')], [says('done')]])
  await new Chat().say('hi')
  expect(kinds(server.sent[1]).slice(-3)).toEqual(['reasoning', 'function_call', 'function_call_output'])
  // Nothing of the conversation stays behind at the service.
  expect(server.sent.every((sent) => sent.store === false)).toBe(true)
})

it('goes on when the chat moves to another service', async () => {
  selects(openai)
  serve([[thinks('first'), calls('c1', 'look')], [thinks('second'), says('done')]])
  const chat = new Chat()
  await chat.say('hi')
  selects(gateway)
  const other = serve([[says('hello from here')]], { keeps: false })
  expect(await chat.say('again')).toBe('hello from here')
  expect(chat.error).toBeUndefined()
  expect(other.refused).toHaveLength(1)
  expect(await chat.say('and again')).toBe('hello from here')
  expect(other.refused).toHaveLength(1)
})

it('carries a Cowork run through its steps', async () => {
  selects(openai)
  const server = serve(
    [[thinks('first'), calls('c1', 'look')], [thinks('second'), calls('c2', 'look')], [says('done')]],
    { keeps: false }
  )
  const { outcome } = await cowork([asks('go')])
  expect(outcome.errorText).toBeUndefined()
  expect(outcome.stoppedBy).toBe('done')
  expect(server.refused).toEqual([])
})
