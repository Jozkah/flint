/**
 * Thinking that only its maker can read, and that it takes back only behind
 * exactly what it was written after.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, cowork, net, offers, says as asks, selects, type Service } from '@/test/surfaces'
import {
  calls,
  claudeServer,
  isThinking,
  says,
  thinks,
  type Reply,
  type Sent,
} from '@/test/claudeServer'
import * as chatApi from '@/test/scriptedServer'
import { sealedThinking } from '../model/earlierThinking'

const claude: Service = {
  provider: 'anthropic',
  base_url: 'https://api.anthropic.com/v1',
  model: 'claude-fable-5-2',
}

const serve = (replies: Reply[], rule?: (sent: Sent) => string | undefined) => {
  const server = claudeServer(replies, rule)
  net.fetch = server.fetch
  return server
}
const thoughtsIn = (sent: Sent) =>
  sent.messages.flatMap((m) => m.content.filter(isThinking).map((b) => b.thinking))

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a chat with a model that ties its thinking to the conversation', () => {
  const changes: [string, (chat: Chat) => void][] = [
    ['tools were added', (chat) => (chat.tools = { ...chat.tools, more: offers('more') })],
    ['the instructions changed', (chat) => (chat.system = 'Be thorough.')],
  ]

  it.each(changes)('goes on when %s', async (_, change) => {
    selects(claude)
    const server = serve([
      [thinks('first'), says('one')],
      [thinks('second'), says('two')],
      [thinks('third'), says('three')],
    ])
    const chat = new Chat()
    await chat.say('hi')
    change(chat)
    expect(await chat.say('again')).toBe('two')
    expect(chat.error).toBeUndefined()
    expect(await chat.say('and again')).toBe('three')
    // The old thinking is given up once; what came after it is not.
    expect(server.refused).toHaveLength(1)
    expect(thoughtsIn(server.sent.at(-1)!)).toEqual(['second'])
  })

  it('goes on when tools were added between a call and its result', async () => {
    selects(claude)
    const server = serve([
      [thinks('first'), calls('t1', 'look', { q: 'x' })],
      [thinks('second'), says('done')],
    ])
    const chat = new Chat()
    chat.ran = () => (chat.tools = { ...chat.tools, more: offers('more') })
    expect(await chat.say('hi')).toBe('done')
    expect(chat.error).toBeUndefined()
    expect(server.refused).toHaveLength(1)
  })

  it('goes on after a reply stopped while the model was thinking', async () => {
    selects(claude)
    serve([[thinks('a long thought'), says('one')], [says('two')]])
    const chat = new Chat()
    await chat.say('hi', (reply) => reply.parts.some((p) => p.type === 'reasoning' && p.text !== ''))
    expect(chat.messages.at(-1)?.parts.some((p) => p.type === 'text' && p.text)).toBe(false)
    await chat.say('again')
    expect(chat.error).toBeUndefined()
  })
})

/** The same models behind OpenRouter, where the thinking travels as `reasoning_details`. */
it('goes on through OpenRouter when Cowork loads more tools', async () => {
  selects({
    provider: 'openrouter',
    base_url: 'https://openrouter.ai/api/v1',
    model: 'anthropic/claude-fable-5.2',
  })
  type Details = { reasoning_details?: { signature?: string }[] }
  const detailsIn = (sent: chatApi.Sent) =>
    sent.messages.flatMap((m) => (m as Details).reasoning_details ?? [])
  let tools = 0
  const server = chatApi.scripted(
    [
      chatApi.sends(
        chatApi.delta({
          role: 'assistant',
          reasoning_details: [
            { type: 'reasoning.text', text: 'first', signature: 'sig-1', format: 'anthropic-claude-v1', index: 0 },
          ],
        }),
        chatApi.calls('c1', 'look', '{"q":"x"}'),
        chatApi.delta({}, 'tool_calls')
      ),
      chatApi.answers('done'),
    ],
    (sent) => {
      tools ||= sent.tools.length
      return sent.tools.length === tools || detailsIn(sent).length === 0
        ? undefined
        : () =>
            new Response(
              JSON.stringify({
                error: {
                  message: 'Provider returned error',
                  code: 400,
                  metadata: {
                    provider_name: 'Anthropic',
                    raw: '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to \\"drop_block\\"."}}',
                  },
                },
              }),
              { status: 400, headers: { 'content-type': 'application/json' } }
            )
    }
  )
  net.fetch = server.fetch
  let steps = 0
  const { outcome } = await cowork([asks('go')], {
    tools: () => (steps++ === 0 ? { look: offers() } : { look: offers(), more: offers('more') }),
  })
  expect(outcome.errorText).toBeUndefined()
  expect(outcome.stoppedBy).toBe('done')
  expect(server.refused).toHaveLength(1)
})

/** Google serves Gemini from two places, and neither can read what the other sealed. */
describe('when OpenRouter moves Gemini to another host', () => {
  type Details = { reasoning_details?: { data?: string }[] }
  const sealsIn = (sent: chatApi.Sent) =>
    sent.messages.flatMap((m) => ((m as Details).reasoning_details ?? []).map((d) => d.data))
  const google = '{"error":{"code":400,"message":"Corrupted thought signature.","status":"INVALID_ARGUMENT"}}'
  const advice = `Gemini models require OpenRouter reasoning details to be preserved in each request. Please refer to our docs: https://openrouter.ai/docs/guides/best-practices/reasoning-tokens#preserving-reasoning-blocks. Upstream error: ${google}`
  /** Answers each request from the next host in line. */
  const serve = (hosts: string[], replies: ((host: string) => chatApi.Reply)[], raw = advice) => {
    let host = ''
    const server = chatApi.scripted(
      replies.map((reply) => (sent: chatApi.Sent) => reply(host)(sent)),
      (sent) => {
        host = hosts.shift() ?? host
        return sealsIn(sent).every((seal) => seal?.startsWith(host))
          ? undefined
          : async () =>
              new Response(
                JSON.stringify({
                  error: {
                    message: 'Provider returned error',
                    code: 400,
                    metadata: { raw, provider_name: host },
                  },
                }),
                { status: 400, headers: { 'content-type': 'application/json' } }
              )
      }
    )
    net.fetch = server.fetch
    return server
  }
  const looks = (id: string) => (host: string) =>
    chatApi.sends(
      chatApi.delta({
        role: 'assistant',
        reasoning_details: [
          { type: 'reasoning.encrypted', id, data: `${host}-${id}`, format: 'google-gemini-v1', index: 0 },
        ],
      }),
      chatApi.calls(id, 'look', '{"q":"x"}'),
      chatApi.delta({}, 'tool_calls')
    )
  const done = () => chatApi.answers('done')

  beforeEach(() =>
    selects({
      provider: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'google/gemini-4-carbon',
    })
  )

  it('a Cowork run goes on', async () => {
    const server = serve(['Vertex', 'Studio', 'Studio', 'Studio'], [looks('c1'), looks('c2'), done])
    const { outcome } = await cowork([asks('go')])
    expect(outcome.errorText).toBeUndefined()
    expect(outcome.stoppedBy).toBe('done')
    expect(server.refused).toHaveLength(1)
    // What the new host sealed itself still goes back to it.
    expect(sealsIn(server.sent.at(-1)!)).toEqual(['Studio-c2'])
  })

  it.each([
    ['its own advice', advice],
    ['the words of Google alone', google],
  ])('a chat goes on after %s', async (_, raw) => {
    const server = serve(['Vertex', 'Studio', 'Studio'], [looks('c1'), done], raw)
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('done')
    expect(chat.error).toBeUndefined()
    expect(server.refused).toHaveLength(1)
  })
})

it('is given up in the format of Bedrock too, and leaves no empty reply behind', () => {
  const thought = (signature: string) => ({
    reasoningContent: { reasoningText: { text: 'hm', signature } },
  })
  const user = { role: 'user', content: [{ text: 'hi' }] }
  const body = {
    messages: [
      user,
      { role: 'assistant', content: [thought('sig-1'), { text: 'one' }] },
      user,
      { role: 'assistant', content: [{ reasoningContent: { redactedReasoning: { data: 'sig-2' } } }] },
      user,
    ],
  }
  const model = sealedThinking({
    baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    modelId: 'us.anthropic.claude-opus-5-6',
  })
  expect(model.fit(body)).toBe(body)
  expect(model.learn('messages.1.content.0: max_tokens is too large', body)).toBe(false)
  expect(
    model.learn('`thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified.', body)
  ).toBe(true)
  expect(model.fit(body).messages).toEqual([
    user,
    { role: 'assistant', content: [{ text: 'one' }] },
    user,
    user,
  ])
  const next = { role: 'assistant', content: [thought('sig-3'), { text: 'two' }] }
  expect(model.fit({ messages: [user, next] })).toEqual({ messages: [user, next] })
})

/** DeepSeek and Kimi speak this protocol too, and want every thought back there as well. */
describe('a service that wants its thinking back in the same protocol', () => {
  const deepseek: Service = {
    provider: 'deepseek messages',
    base_url: 'https://api.deepseek.com/anthropic/v1',
    model: 'deepseek-v4-pro',
    over: { api_type: 'anthropic' },
  }
  const missing = (sent: Sent) =>
    sent.messages.some((m) => m.role === 'assistant' && !m.content.some(isThinking))
      ? 'The `content[].thinking` in the thinking mode must be passed back to the API.'
      : undefined

  it('gets it from Cowork', async () => {
    selects(deepseek)
    const server = serve(
      [
        [thinks('first'), calls('t1', 'look', { q: 'x' })],
        [thinks('second'), calls('t2', 'look', { q: 'y' })],
        [thinks('third'), says('done')],
      ],
      missing
    )
    const { outcome } = await cowork([asks('go')])
    expect(outcome.errorText).toBeUndefined()
    expect(server.refused).toEqual([])
    expect(thoughtsIn(server.sent[2])).toEqual(['first', 'second'])
  })

  it('goes on with a session another model began', async () => {
    selects(deepseek)
    serve([[thinks('first'), calls('t1', 'look', { q: 'x' })], [says('done')]], missing)
    const { outcome } = await cowork([
      asks('go'),
      { id: 'a', role: 'assistant', parts: [{ type: 'text', text: 'I am at it.' }] },
      asks('and now?'),
    ])
    expect(outcome.errorText).toBeUndefined()
    expect(outcome.stoppedBy).toBe('done')
  })
})
