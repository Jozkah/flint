/**
 * Gemini 3 and newer sign the calls they make, and refuse the results of a call
 * whose signature did not come back with it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UIMessage } from 'ai'
import { Chat, cowork, net, room, says as asks, selects, subagent, type Service } from '@/test/surfaces'
import { calls, geminiServer, says, signaturesIn, type Part } from '@/test/geminiServer'
import * as chatApi from '@/test/scriptedServer'

const gemini: Service = {
  provider: 'gemini',
  base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
  model: 'gemini-3.5-pro',
}
const STAND_IN = 'skip_thought_signature_validator'

const serve = (...replies: Part[][]) => {
  const server = geminiServer(replies)
  net.fetch = server.fetch
  return server
}

/** A turn that is under way: a call another model, or an earlier start of the app, made. */
const underWay: UIMessage[] = [
  asks('go'),
  {
    id: 'a',
    role: 'assistant',
    parts: [
      { type: 'tool-look', toolCallId: 'c0', state: 'output-available', input: { q: 'x' }, output: 'found' },
    ],
  } as unknown as UIMessage,
]

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('the signature of a call', () => {
  it('goes back with every step of a Cowork run', async () => {
    selects(gemini)
    const server = serve([calls('look')], [says('More.'), calls('look'), calls('look')], [says('done')])
    const { outcome, ran } = await cowork([asks('go')])
    expect(outcome.errorText).toBeUndefined()
    expect(outcome.stoppedBy).toBe('done')
    expect(ran).toHaveLength(3)
    expect(server.refused).toEqual([])
    expect(signaturesIn(server.sent[2])).toEqual(['sig-1', 'sig-2', undefined])
  })

  it('goes back with every step of a subagent', async () => {
    const server = serve([calls('look')], [calls('look')], [says('found it')])
    const result = await subagent(gemini)
    expect(result.output).toContain('found it')
    expect(server.refused).toEqual([])
    expect(signaturesIn(server.sent[2])).toEqual(['sig-1', 'sig-2'])
  })

  it('goes back in a chat and in a room', async () => {
    selects(gemini)
    let server = serve([calls('look')], [calls('look')], [says('done')])
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('done')
    expect(chat.error).toBeUndefined()
    expect(server.refused).toEqual([])

    server = serve([calls('look')], [says('Apples keep well.')], [calls('look')], [says('Pears do not.')])
    expect(await room(gemini, 2)).toEqual([
      ['complete', 'Apples keep well.'],
      ['complete', 'Pears do not.'],
    ])
    expect(server.refused).toEqual([])
  })
})

describe('a call without a signature', () => {
  it('does not end the run it is part of', async () => {
    selects(gemini)
    const server = serve([calls('look')], [says('done')])
    const { outcome } = await cowork(underWay)
    expect(outcome.errorText).toBeUndefined()
    expect(server.refused).toEqual([])
    expect(signaturesIn(server.sent[1])).toEqual([STAND_IN, 'sig-1'])
  })

  it('does not end a chat that is taken up again', async () => {
    selects(gemini)
    const server = serve([says('done')])
    const chat = new Chat()
    chat.messages = underWay.slice(0, 1)
    chat.messages.push(structuredClone(underWay[1]))
    expect(await chat.goOn()).toBe('done')
    expect(chat.error).toBeUndefined()
    expect(server.refused).toEqual([])
  })

  it('is learned of a name that gives nothing away', async () => {
    selects({ ...gemini, model: 'house-helper' })
    const server = serve([calls('look')], [says('done')])
    const { outcome } = await cowork(underWay)
    expect(outcome.errorText).toBeUndefined()
    expect(server.refused).toHaveLength(1)
  })

  it('is left alone for a model that does not sign', async () => {
    selects({ ...gemini, model: 'gemini-2.5-pro' })
    const server = geminiServer([[says('done')]])
    const bodies: string[] = []
    net.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body))
      return server.fetch('', { body: '{"contents":[]}' })
    }) as unknown as typeof fetch
    const { outcome } = await cowork(underWay)
    expect(outcome.errorText).toBeUndefined()
    expect(bodies.join()).not.toContain('thoughtSignature')
  })
})

it('does not fail over a signature the service no longer knows', async () => {
  selects(gemini)
  const server = serve([says('done')])
  const [question, call] = structuredClone(underWay)
  Object.assign(call.parts[0], { callProviderMetadata: { google: { thoughtSignature: 'of-another-account' } } })
  const { outcome } = await cowork([question, call])
  expect(outcome.errorText).toBeUndefined()
  expect(server.refused).toEqual(['Corrupted thought signature.'])
  expect(signaturesIn(server.sent[1])).toEqual([STAND_IN])
})

describe('behind a gateway that speaks Chat Completions', () => {
  const gateway: Service = {
    provider: 'my gateway',
    base_url: 'https://llm.example.com/v1',
    model: 'google/gemini-3.5-pro',
  }
  type Call = { id: string; extra_content?: { google?: { thought_signature?: string } } }
  const signatureOf = (call: Call) => call.extra_content?.google?.thought_signature
  const callsOf = (sent: chatApi.Sent) =>
    sent.messages.flatMap((m) => ((m.tool_calls ?? []) as Call[]).slice(0, 1))
  const unsigned = (sent: chatApi.Sent) => {
    const turn = sent.messages.map((m) => m.role).lastIndexOf('user')
    return callsOf({ ...sent, messages: sent.messages.slice(turn) }).every(signatureOf)
      ? undefined
      : chatApi.httpError(
          400,
          'Function call is missing a thought_signature in functionCall parts. This is required for tools to work correctly.'
        )
  }
  const signed = (id: string) =>
    chatApi.sends(
      chatApi.delta({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id,
            type: 'function',
            function: { name: 'look', arguments: '{"q":"x"}' },
            extra_content: { google: { thought_signature: `sig-${id}` } },
          },
        ],
      }),
      chatApi.delta({}, 'tool_calls')
    )
  const start = (model = gateway.model) => {
    selects({ ...gateway, model })
    const server = chatApi.scripted([signed('1'), signed('2'), chatApi.answers('done')], unsigned)
    net.fetch = server.fetch
    return server
  }

  it('goes back from Cowork', async () => {
    const server = start()
    const { outcome } = await cowork([asks('go')])
    expect(outcome.errorText).toBeUndefined()
    expect(server.refused).toHaveLength(0)
    expect(callsOf(server.sent[2]).map(signatureOf)).toEqual(['sig-1', 'sig-2'])
  })

  it('goes back to a model that goes by another name', async () => {
    const server = start('house-helper')
    const { outcome } = await cowork([asks('go')])
    expect(outcome.errorText).toBeUndefined()
    expect(server.refused).toHaveLength(0)
  })

  it('goes back from a chat', async () => {
    const server = start()
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('done')
    expect(chat.error).toBeUndefined()
    expect(server.refused).toHaveLength(0)
  })

  it('is replaced for a call that has none', async () => {
    const server = start()
    const { outcome } = await cowork(underWay)
    expect(outcome.errorText).toBeUndefined()
    // Not before it asks: a gateway that gives no signatures out may not take any.
    expect(server.refused).toHaveLength(1)
    expect(callsOf(server.sent[1]).map(signatureOf)).toEqual([STAND_IN])
  })
})

/** Strict servers take nothing in a request that they do not know. */
describe('a chat that Gemini began', () => {
  type Signed = { extra_content?: unknown }
  const strict = (words: (at: number) => unknown) => (sent: chatApi.Sent) => {
    const at = sent.messages.findIndex((m) => ((m.tool_calls ?? []) as Signed[]).some((c) => c.extra_content))
    return at < 0
      ? undefined
      : async () =>
          new Response(JSON.stringify(words(at)), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          })
  }

  it.each<[string, Service, (at: number) => unknown]>([
    [
      'Groq',
      { provider: 'groq', base_url: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b' },
      (at) => ({
        error: {
          message: `'messages.${at}' : for 'role:assistant' the following must be satisfied[('messages.${at}.tool_calls.0.extra_content' : property 'extra_content' is unsupported)]`,
          type: 'invalid_request_error',
        },
      }),
    ],
    [
      'a server at work',
      { provider: 'work', base_url: 'https://llm.example.com/v1', model: 'house-model' },
      (at) => ({
        detail: [
          {
            type: 'extra_forbidden',
            loc: ['body', 'messages', at, 'assistant', 'tool_calls', 0, 'extra_content'],
            msg: 'Extra inputs are not permitted',
            input: { google: { thought_signature: 'sig-1' } },
          },
        ],
      }),
    ],
  ])('goes on with %s', async (_, service, words) => {
    selects(gemini)
    serve([calls('look')], [says('done')])
    const chat = new Chat()
    await chat.say('hi')

    selects(service)
    const server = chatApi.scripted([chatApi.answers('here too')], strict(words))
    net.fetch = server.fetch
    expect(await chat.say('and you?')).toBe('here too')
    expect(chat.error).toBeUndefined()
    expect(server.refused).toHaveLength(0)
  })
})
