/**
 * What a model thought in its earlier replies goes back with the history, and
 * the services that speak Chat Completions want opposite things of it. The
 * refusals are imitated in the services' own words.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, cowork, net, room, says as asks, selects, subagent, type Service } from '@/test/surfaces'
import {
  answers,
  calls,
  delta,
  httpError,
  refuses,
  scripted,
  sends,
  thinks,
  says,
  type Reply,
  type Sent,
} from '@/test/scriptedServer'

const deepseek: Service = {
  provider: 'deepseek',
  base_url: 'https://api.deepseek.com/v1',
  model: 'deepseek-flash',
}
const kimi: Service = {
  provider: 'moonshot',
  base_url: 'https://api.moonshot.ai/v1',
  model: 'kimi-k3',
}
/** A gateway of the user's own, with a model whose name gives nothing away. */
const gateway: Service = {
  provider: 'my gateway',
  base_url: 'https://llm.example.com/v1',
  model: 'house-model',
}

const without = (sent: Sent, which: (m: Sent['messages'][number]) => boolean) =>
  sent.tools.length === 0
    ? -1
    : sent.messages.findIndex((m) => m.role === 'assistant' && which(m) && !m.reasoning_content)

/** With tools in the request, every earlier reply must come with its thinking. */
const everyReply =
  (refusal: Reply = httpError(400, 'The `reasoning_content` in the thinking mode must be passed back to the API.')) =>
  (sent: Sent) =>
    without(sent, () => true) < 0 ? undefined : refusal
/** Every earlier reply that called a tool must. */
const everyCall = (sent: Sent) => {
  const at = without(sent, (m) => !!m.tool_calls)
  return at < 0
    ? undefined
    : httpError(
        400,
        `thinking is enabled but reasoning_content is missing in assistant tool call message at index ${at}`
      )
}
/** The field is none of theirs. */
const none = (sent: Sent) => {
  const at = sent.messages.findIndex((m) => 'reasoning_content' in m)
  return at < 0
    ? undefined
    : httpError(
        400,
        `messages.${at}.assistant.reasoning_content: property 'messages.${at}.assistant.reasoning_content' is unsupported`
      )
}

const looks = (id: string, thought: string) =>
  sends(thinks(thought), calls(id, 'look', '{"q":"x"}'), delta({}, 'tool_calls'))
const concludes = (text: string, thought = 'enough') =>
  sends(thinks(thought), says(text), delta({}, 'stop'))

const serve = (replies: Reply[], objection?: (sent: Sent) => Reply | undefined) => {
  const server = scripted(replies, objection)
  net.fetch = server.fetch
  return server
}
const thoughtsIn = (sent: Sent) =>
  sent.messages.filter((m) => m.role === 'assistant').map((m) => m.reasoning_content)

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a service that wants the earlier thinking back', () => {
  it.each([
    ['DeepSeek', deepseek, everyReply()],
    ['Kimi', kimi, everyCall],
  ])('%s gets it from a Cowork run, and refuses nothing', async (_, service, objection) => {
    selects(service)
    const server = serve([looks('c1', 'first'), looks('c2', 'second'), concludes('done')], objection)
    const { outcome } = await cowork([asks('go')])
    expect(outcome.errorText).toBeUndefined()
    expect(outcome.stoppedBy).toBe('done')
    expect(server.refused).toHaveLength(0)
    expect(thoughtsIn(server.sent[2])).toEqual(['first', 'second'])
  })

  it('goes on with a session another model began', async () => {
    selects(deepseek)
    serve([looks('c1', 'first'), concludes('done')], everyReply())
    const { outcome } = await cowork([
      asks('go'),
      { id: 'a', role: 'assistant', parts: [{ type: 'text', text: 'I am at it.' }] },
      asks('and now?'),
    ])
    expect(outcome.errorText).toBeUndefined()
    expect(outcome.stoppedBy).toBe('done')
  })

  it('is learned of a gateway from its first refusal', async () => {
    selects(gateway)
    const server = serve(
      [looks('c1', 'first'), looks('c2', 'second'), looks('c3', 'third'), concludes('done')],
      everyCall
    )
    const { outcome } = await cowork([asks('go')])
    expect(outcome.errorText).toBeUndefined()
    expect(server.refused).toHaveLength(1)
    // From then on what the model really thought.
    expect(thoughtsIn(server.sent.at(-1)!)).toEqual([' ', 'second', 'third'])
  })

  it('is understood when a gateway hides the reason', async () => {
    selects({ ...gateway, model: 'deepseek-v4-pro' })
    serve(
      [looks('c1', 'first'), concludes('done')],
      everyReply(refuses({ error: { message: 'Error from provider: Upstream request failed' } }))
    )
    const { outcome } = await cowork([
      asks('go'),
      { id: 'a', role: 'assistant', parts: [{ type: 'text', text: 'I am at it.' }] },
      asks('and now?'),
    ])
    expect(outcome.errorText).toBeUndefined()
    expect(outcome.stoppedBy).toBe('done')
  })

  it('is given to it by a subagent', async () => {
    const server = serve([looks('c1', 'first'), looks('c2', 'second'), concludes('found it')], everyReply())
    const result = await subagent(deepseek)
    expect(result.isError).toBeFalsy()
    expect(result.output).toContain('found it')
    expect(server.refused).toHaveLength(0)
  })

  it('does not end a chat after a reply that came without thinking', async () => {
    selects(deepseek)
    serve([answers('hello'), answers('hello again')], everyReply())
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('hello')
    expect(await chat.say('hi again')).toBe('hello again')
    expect(chat.error).toBeUndefined()
  })

  it('lets every participant of a room speak more than once', async () => {
    // Each says something new, or the room takes the discussion for finished.
    const lines = ['Apples keep well.', 'Pears bruise early.', 'Then store them apart.', 'Agreed, in the cellar.']
    serve(lines.map((line) => concludes(line)), everyReply())
    expect(await room(deepseek)).toEqual(lines.map((line) => ['complete', line]))
  })
})

describe('a server that does not take the earlier thinking', () => {
  it('is asked again without it, once', async () => {
    selects(gateway)
    const server = serve([concludes('hello'), concludes('hello again'), concludes('and again')], none)
    const chat = new Chat()
    await chat.say('hi')
    expect(await chat.say('hi again')).toBe('hello again')
    expect(await chat.say('once more')).toBe('and again')
    expect(chat.error).toBeUndefined()
    expect(server.refused).toHaveLength(1)
  })
})

it('leaves a refusal about anything else as it is', async () => {
  selects(gateway)
  const server = serve([concludes('hello'), httpError(400, 'invalid temperature: only 1 is allowed for this model')])
  const chat = new Chat()
  await chat.say('hi')
  await chat.say('hi again')
  expect(chat.error?.message).toContain('invalid temperature')
  expect(server.sent).toHaveLength(2)
})
