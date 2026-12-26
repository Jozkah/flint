/**
 * The id that ties a tool call to its result. Servers give them out by rules of
 * their own, and some take back no other kind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, cowork, net, room, says as asks, selects, subagent, type Service } from '@/test/surfaces'
import {
  answers,
  calls,
  delta,
  httpError,
  scripted,
  sends,
  type Sent,
} from '@/test/scriptedServer'
import * as claude from '@/test/claudeServer'
import { plainCallIds } from '@/lib/model/callIds'

const kimi: Service = {
  provider: 'my-sglang',
  base_url: 'https://kimi.example.com/v1',
  model: 'kimi-k3',
}
const anthropic: Service = {
  provider: 'anthropic',
  base_url: 'https://api.anthropic.com/v1',
  model: 'claude-sonnet-4-6',
}
const strict: Service = {
  provider: 'my-vllm',
  base_url: 'https://strict.example.com/v1',
  model: 'house-model',
}

/** A reply that calls `look` once for each id. */
const callsWith = (...ids: string[]) =>
  sends(
    ...ids.map((id, index) => calls(id, 'look', `{"q":"${index}"}`, index)),
    delta({}, 'tool_calls')
  )

/** The ids in a request: of its calls, and of the results. */
const idsIn = ({ messages }: Sent) => ({
  made: messages.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []),
  answered: messages
    .filter((m) => m.role === 'tool')
    .map((m) => (m as unknown as { tool_call_id: string }).tool_call_id),
})
const paired = (sent: Sent, howMany: number) => {
  const { made, answered } = idsIn(sent)
  expect(new Set(made).size).toBe(howMany)
  expect(answered).toEqual(made)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a server that counts its calls from zero in every reply', () => {
  const steps = () => [
    callsWith('functions.look:0'),
    callsWith('functions.look:0'),
    answers('Both looked at.'),
  ]

  it('has every call of a chat kept', async () => {
    selects(kimi)
    const server = scripted(steps())
    net.fetch = server.fetch
    const chat = new Chat()
    expect(await chat.say('look twice')).toBe('Both looked at.')
    paired(server.sent[2], 2)
    expect(idsIn(server.sent[2]).made).toEqual(['functions.look:0', 'functions.look:1'])
    const shown = chat.messages.at(-1)!.parts.filter((p) => p.type === 'tool-look')
    expect(shown).toHaveLength(2)
  })

  it('has every call of a Cowork run and of a subagent kept', async () => {
    selects(kimi)
    let server = scripted(steps())
    net.fetch = server.fetch
    const { outcome, ran } = await cowork([asks('look twice')])
    expect(outcome.stoppedBy).toBe('done')
    expect(ran).toHaveLength(2)
    paired(server.sent[2], 2)

    server = scripted(steps())
    net.fetch = server.fetch
    expect((await subagent(kimi)).output).toContain('Both looked at.')
    paired(server.sent[2], 2)
  })

  it('has every call of a room turn kept', async () => {
    selects(kimi)
    const server = scripted([...steps(), answers('I agree.')])
    net.fetch = server.fetch
    expect(await room(kimi, 2)).toEqual([
      ['complete', 'Both looked at.'],
      ['complete', 'I agree.'],
    ])
    paired(server.sent[2], 2)
  })
})

it('has what OpenRouter says of each call go back with that call', async () => {
  const openrouter = { provider: 'openrouter', base_url: 'https://openrouter.ai/api/v1', model: 'g/m' }
  selects(openrouter)
  const step = (data: string) =>
    sends(
      delta({ reasoning_details: [{ type: 'reasoning.encrypted', data }] }),
      calls('tool_0_look', 'look', '{"q":"x"}'),
      delta({}, 'tool_calls')
    )
  const server = scripted([step('first'), step('second'), answers('done')])
  net.fetch = server.fetch
  expect((await cowork([asks('go')])).outcome.stoppedBy).toBe('done')
  paired(server.sent[2], 2)
  const kept = server.sent[2].messages.flatMap(
    (m) => (m as { reasoning_details?: { data: string }[] }).reasoning_details ?? []
  )
  expect(kept.map((d) => d.data)).toEqual(['first', 'second'])
})

describe('calls of one reply under one id', () => {
  it.each([['x'], ['']])('all run in Cowork (%j)', async (id) => {
    selects(kimi)
    const server = scripted([callsWith(id, id), answers('done')])
    net.fetch = server.fetch
    const { outcome, ran } = await cowork([asks('go')])
    expect(outcome.errorText).toBeUndefined()
    expect(outcome.stoppedBy).toBe('done')
    expect(ran.map((c) => c.input)).toEqual([{ q: '0' }, { q: '1' }])
    paired(server.sent[1], 2)
  })
})

describe('a chat in which another model called tools goes on', () => {
  const startedBy = async (...ids: string[]) => {
    selects(kimi)
    net.fetch = scripted([callsWith(...ids), answers('It is in the shed.')]).fetch
    const chat = new Chat()
    await chat.say('where is it?')
    return chat
  }

  it('with Claude, which takes only letters, digits, - and _', async () => {
    const chat = await startedBy('functions.look:0', 'functions.look:1')
    selects(anthropic)
    const server = claude.claudeServer([[claude.says('one')], [claude.says('two')]], ({ messages }) => {
      for (const [at, { content }] of messages.entries())
        for (const [i, block] of content.entries()) {
          const id = block.id ?? block.tool_use_id
          if (id !== undefined && !/^[a-zA-Z0-9_-]+$/.test(String(id)))
            return `messages.${at}.content.${i}.${block.type}.id: String should match pattern '^[a-zA-Z0-9_-]+$'`
        }
      return undefined
    })
    net.fetch = server.fetch
    expect(await chat.say('and the key?')).toBe('one')
    expect(chat.error).toBeUndefined()
    const blocks = server.sent.at(-1)!.messages.flatMap((m) => m.content)
    const made = blocks.filter((b) => b.type === 'tool_use').map((b) => b.id)
    expect(new Set(made).size).toBe(2)
    expect(blocks.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id)).toEqual(made)
    expect(await chat.say('more')).toBe('two')
    expect(server.refused).toHaveLength(1)
  })

  it.each([
    [
      'a Mistral, which takes nine letters and digits',
      /^[a-zA-Z0-9]{9}$/,
      'Tool call id was functions.look:0 but must be a-z, A-Z, 0-9, with a length of 9.',
    ],
    [
      'the template of a Mistral',
      /^[a-zA-Z0-9]{9}$/,
      'Error: Jinja Exception: Tool call IDs should be alphanumeric strings with length 9!',
    ],
    [
      'the one vLLM has for it',
      /^[a-zA-Z0-9]{9,}$/,
      'Tool call IDs should be alphanumeric strings with length >= 9!',
    ],
    [
      'OpenAI, which takes no long ones',
      /^.{1,12}$/,
      "Invalid 'messages[2].tool_calls[0].id': string too long. Expected a string with maximum length 12, but got a string with length 16 instead.",
    ],
  ])('with %s', async (_, taken, refusal) => {
    const chat = await startedBy('functions.look:0', 'functions.look:1')
    selects(strict)
    const server = scripted([answers('one'), answers('two')], (sent) =>
      idsIn(sent).made.every((id) => taken.test(id)) ? undefined : httpError(400, refusal)
    )
    net.fetch = server.fetch
    expect(await chat.say('and the key?')).toBe('one')
    expect(chat.error).toBeUndefined()
    paired(server.sent.at(-1)!, 2)
    expect(await chat.say('more')).toBe('two')
    expect(server.refused).toHaveLength(1)
  })

  it.each([
    [
      'the Responses API',
      "Invalid 'input[2].call_id': string too long. Expected a string with maximum length 64, but got a string with length 71 instead.",
      {
        input: [
          { role: 'user', content: 'go' },
          { type: 'function_call', call_id: 'a:0', name: 'look', arguments: '{}' },
          { type: 'function_call_output', call_id: 'a:0', output: 'found' },
        ],
      },
    ],
    [
      'Bedrock',
      "1 validation error detected: Value 'a:0' at 'messages.2.member.content.1.member.toolUse.toolUseId' failed to satisfy constraint: Member must satisfy regular expression pattern: [a-zA-Z0-9_-]+",
      {
        messages: [
          { role: 'assistant', content: [{ text: 'hm' }, { toolUse: { toolUseId: 'a:0', name: 'look', input: {} } }] },
          { role: 'user', content: [{ toolResult: { toolUseId: 'a:0', content: [{ text: 'found' }] } }] },
        ],
      },
    ],
  ])('with %s, in the form its requests have', (modelId, refusal, body) => {
    const quirk = plainCallIds({ baseUrl: 'https://x', modelId })
    expect(quirk.fit(body)).toBe(body)
    expect(quirk.learn('temperature is not supported', body)).toBe(false)
    expect(quirk.learn(refusal, body)).toBe(true)
    const sent = JSON.stringify(quirk.fit(body))
    expect(sent).not.toContain('a:0')
    const ids = [...sent.matchAll(/"(?:call_id|toolUseId)":"([^"]*)"/g)].map((m) => m[1])
    expect(ids).toEqual([ids[0], ids[0]])
    expect(ids[0]).toMatch(/^[a-z0-9]{9}$/)
    // Everything else as it was.
    expect(JSON.parse(sent.replaceAll(ids[0], 'a:0'))).toEqual(body)
  })

  it('with one that wants every id once, where an earlier version kept some twice', async () => {
    const chat = await startedBy('x')
    await chat.say('and the key?')
    // As the history was stored before calls were told apart.
    const twice = (chat.messages[1].parts.find((p) => p.type === 'tool-look') as { toolCallId: string })
    chat.messages.splice(2, 0, asks('look again', 'u-again'), {
      ...structuredClone(chat.messages[1]),
      id: 'a-again',
    })
    expect(twice.toolCallId).toBe('x')
    selects(strict)
    const server = scripted([answers('one')], (sent) => {
      const { made } = idsIn(sent)
      return new Set(made).size < made.length
        ? httpError(400, 'messages.3.content.0: `tool_use` ids must be unique')
        : undefined
    })
    net.fetch = server.fetch
    expect(await chat.say('more')).toBe('one')
    paired(server.sent.at(-1)!, 2)
  })
})
