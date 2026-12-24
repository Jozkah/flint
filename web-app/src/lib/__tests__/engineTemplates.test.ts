/**
 * Flint's own engine puts a conversation into the chat template of its model,
 * and a template refuses what its maker did not think of: a word from the user
 * right after a tool's result, two calls at once, the id another model gave a
 * call. The rules below are those of the templates llama.cpp ships, and so are
 * the words.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonSchema, tool, type UIMessage } from 'ai'
import { Chat, cowork, net, room, says as asks, selects, subagent } from '@/test/surfaces'
import { invoke } from '@tauri-apps/api/core'
import { answers, calls, delta, httpError, scripted, sends, type Sent } from '@/test/scriptedServer'

const engine = { provider: 'llamacpp', base_url: '', model: 'a-model' }
const mlx = { ...engine, provider: 'mlx' }

type Rule = (messages: Sent['messages']) => string | undefined

/**
 * What the engine says of an exception in a template. One it has a reader of
 * its own for fails as if the engine itself had.
 */
const refusedBy =
  (rule: Rule) =>
  ({ messages }: Sent) => {
    const why = rule(messages)
    if (why === undefined) return undefined
    const told =
      '\n------------\nWhile executing CallExpression at line 44, column 28 in source:\n' +
      `...%}\n        {{- raise_exception("${why.slice(0, 20)}...\n` +
      `                              ^\nError: Jinja Exception: ${why}`
    return rule === ministral
      ? httpError(500, told)
      : httpError(
          400,
          `Unable to generate parser for this template. Automatic parser generation failed: ${told}`
        )
  }

const takesTurns = (messages: Sent['messages']) => {
  const [first, ...rest] = messages
  const said = (first.role === 'system' ? rest : messages).filter(
    (m) => m.role !== 'tool' && !m.tool_calls?.length
  )
  return said.every((m, i) => m.role === (i % 2 ? 'assistant' : 'user'))
}

const nemo: Rule = (messages) => {
  if (!takesTurns(messages)) {
    return 'After the optional system message, conversation roles must alternate user/assistant/user/assistant/...'
  }
  const ids = messages.flatMap((m) => [m.tool_call_id, ...(m.tool_calls ?? []).map((c) => c.id)])
  return ids.some((id) => id !== undefined && !/^[A-Za-z0-9]{9}$/.test(id))
    ? 'Tool call IDs should be alphanumeric strings with length 9!'
    : undefined
}

const ministral: Rule = (messages) =>
  takesTurns(messages)
    ? undefined
    : 'After the optional system message, conversation roles must alternate user and assistant roles except for tool calls and results.'

const llama: Rule = (messages) =>
  messages.some((m) => (m.tool_calls?.length ?? 0) > 1)
    ? 'This model only supports single tool-calls at once!'
    : undefined

const horizon: Rule = (messages) =>
  messages.some((m) => m.role === 'assistant' && !(m as { reasoning_content?: string }).reasoning_content)
    ? 'Assistant message is missing a thinking field. Provide one of: think, reasoning, reasoning_content, think_fast, think_faster.'
    : undefined

/** The engine itself has put the system message into the next one. */
const gemma: Rule = (messages) => {
  const said = messages.filter((m) => m.role !== 'system')
  return said.every((m, i) => m.role === (i % 2 ? 'assistant' : 'user'))
    ? undefined
    : 'Conversation roles must alternate user/assistant/user/assistant/...'
}

/** The user asks, a model calls twice at once, and the user has more to say. */
const history = (): UIMessage[] => [
  asks('where is the key?', 'u1'),
  {
    id: 'a1',
    role: 'assistant',
    parts: [
      { type: 'text', text: 'Let me look.' },
      ...['shed', 'house'].map((q) => ({
        type: 'tool-look' as const,
        toolCallId: `call_${q}_0123456789`,
        state: 'output-available' as const,
        input: { q },
        output: `nothing in the ${q}`,
      })),
    ],
  } as UIMessage,
  asks('and the car?', 'u2'),
]

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(invoke).mockImplementation(async (command) =>
    /find_(mlx_)?session_by_model$/.test(command)
      ? { pid: 1, port: 3999, model_id: engine.model, api_key: 'k' }
      : []
  )
  selects(engine)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a local model whose template', () => {
  it.each([
    ['Mistral Nemo and Small', nemo],
    ['Ministral', ministral],
    ['Llama 3', llama],
    ['Gemma 2', gemma],
    ['K2 Horizon', horizon],
  ])('is that of %s takes a conversation with calls in it', async (_, rule) => {
    const server = scripted([answers('one'), answers('two'), answers('three')], refusedBy(rule))
    net.fetch = server.fetch
    const chat = new Chat()
    chat.messages = history()
    expect(await chat.goOn()).toBe('one')
    expect(chat.error).toBeUndefined()
    const told = JSON.stringify(server.sent.at(-1)!.messages)
    for (const words of ['where is the key?', 'Let me look.', 'shed', 'nothing in the house', 'and the car?'])
      expect(told).toContain(words)
    const refused = server.refused.length
    expect(await chat.say('more')).toBe('two')

    expect((await cowork(history())).outcome).toMatchObject({ stoppedBy: 'done' })
    // It is known by then.
    expect(server.refused).toHaveLength(refused)
  })

  it.each([
    ['Mistral Nemo and Small', nemo],
    ['Ministral', ministral],
    ['Llama 3', llama],
  ])('is that of %s sees its calls as calls', async (_, rule) => {
    const server = scripted([answers('one')], refusedBy(rule))
    net.fetch = server.fetch
    await cowork(history())
    const { messages } = server.sent.at(-1)!
    const made = messages.flatMap((m) => m.tool_calls ?? [])
    expect(made.map((c) => c.function.arguments)).toEqual(['{"q":"shed"}', '{"q":"house"}'])
    // Each result is found behind its call.
    for (const [at, words] of ['nothing in the shed', 'nothing in the house'].entries()) {
      const result = messages.findIndex((m) => m.role === 'tool' && m.content === words)
      expect(messages[result].tool_call_id).toBe(made[at].id)
      expect(messages.findIndex((m) => m.tool_calls?.includes(made[at]))).toBeLessThan(result)
    }
  })

  it('is on Flint’s other engine is treated the same', async () => {
    selects(mlx)
    const server = scripted([answers('one'), answers('two')], refusedBy(nemo))
    net.fetch = server.fetch
    const chat = new Chat()
    chat.messages = history()
    expect(await chat.goOn()).toBe('one')
    expect(chat.error).toBeUndefined()
    expect((await cowork(history())).outcome).toMatchObject({ stoppedBy: 'done' })
  })

  it('wants one call at a time is told of two in the order of their results', async () => {
    const server = scripted([answers('one')], refusedBy(llama))
    net.fetch = server.fetch
    await cowork(history().slice(0, 2))
    expect(
      server.sent
        .at(-1)!
        .messages.slice(2)
        .map((m) => [m.role, m.content || m.tool_calls?.[0].function.arguments])
    ).toEqual([
      ['assistant', 'Let me look.'],
      ['tool', 'nothing in the shed'],
      ['assistant', '{"q":"house"}'],
      ['tool', 'nothing in the house'],
    ])
  })

  it.each([
    ['Mistral Nemo and Small', nemo],
    ['Gemma 2', gemma],
    ['K2 Horizon', horizon],
  ])('is that of %s takes a chat whose first message was deleted', async (_, rule) => {
    const server = scripted([answers('one'), answers('two')], refusedBy(rule))
    net.fetch = server.fetch
    const chat = new Chat()
    chat.messages = [
      { id: 'a0', role: 'assistant', parts: [{ type: 'text', text: 'It is in the shed.' }] },
    ]
    expect(await chat.say('and the car?')).toBe('one')
    expect(chat.error).toBeUndefined()
    expect(JSON.stringify(server.sent.at(-1)!.messages)).toContain('It is in the shed.')
    expect(await chat.say('more')).toBe('two')
  })

  it('wants turns goes on after the conversation was compacted', async () => {
    const server = scripted([answers('one')], refusedBy(nemo))
    net.fetch = server.fetch
    const chat = new Chat()
    const summary = { ...asks('Summary of what was said', 's'), metadata: { compaction: {} } }
    chat.messages = [summary as UIMessage, asks('go on', 'u1')]
    expect(await chat.goOn()).toBe('one')
    expect(chat.error).toBeUndefined()
  })

  it('is fine, but not a tool’s schema, does without what is wrong with that', async () => {
    const server = scripted([answers('one')], ({ tools }) =>
      JSON.stringify(tools).includes('"pattern"')
        ? httpError(
            400,
            'Unable to generate parser for this template. Automatic parser generation failed: JSON schema conversion failed:\nInvalid pattern ^[a-z$: unterminated character class'
          )
        : undefined
    )
    net.fetch = server.fetch
    const chat = new Chat()
    chat.tools.look = tool({
      description: 'looks something up',
      inputSchema: jsonSchema({
        type: 'object',
        properties: { q: { type: 'string', pattern: '^[a-z$' } },
      } as never),
    }) as never
    expect(await chat.say('hi')).toBe('one')
    expect(chat.error).toBeUndefined()
    expect(server.sent.at(-1)!.tools).toHaveLength(1)
  })

  it('wants turns does a subagent’s work and a room’s', async () => {
    const step = sends(calls('call_0', 'look', '{"q":"x"}'), delta({}, 'tool_calls'))
    net.fetch = scripted([step, answers('found it')], refusedBy(nemo)).fetch
    expect(await subagent(engine)).toMatchObject({ output: expect.stringContaining('found it') })

    net.fetch = scripted([step, answers('one'), answers('two')], refusedBy(ministral)).fetch
    expect((await room(engine, 4)).map(([status]) => status)).not.toContain('failed')
  })
})
