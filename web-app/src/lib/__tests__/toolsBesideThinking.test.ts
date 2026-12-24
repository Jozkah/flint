/**
 * OpenAI's models from GPT-5.4 on call tools and think at one of its two
 * endpoints only. A gateway is asked at the other one, and refused every message
 * of a chat, a run or a room as soon as a tool was offered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, cowork, net, room, says as asks, selects, subagent, type Service } from '@/test/surfaces'
import { toast } from 'sonner'
import { answers, calls, httpError, scripted, sends, type Sent } from '@/test/scriptedServer'
import { calls as callsNext, responsesServer, says } from '@/test/responsesServer'
import { shouldSwitchApiFormat } from '@/lib/apiFormat'

const gateway: Service = {
  provider: 'my-gateway',
  base_url: 'https://gateway.example/v1',
  model: 'gpt-6-luna',
}
const REFUSAL =
  "Function tools with reasoning_effort are not supported for gpt-6-luna in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'."
const NO_NONE =
  "Unsupported value: 'reasoning_effort' does not support 'none' with this model. Supported values are: 'low', 'medium', 'high', and 'xhigh'."

type Thinks = Sent & { effort?: string }

/** Answers at `/chat/completions`, and at `/responses` where `next` is given. */
function endpoints(
  chat: ReturnType<typeof scripted>,
  next?: ReturnType<typeof responsesServer>
): { asked: string[]; efforts: unknown[] } {
  const seen = { asked: [] as string[], efforts: [] as unknown[] }
  net.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    if (!url.endsWith('/responses')) {
      seen.asked.push('chat')
      seen.efforts.push(body.reasoning_effort)
      return chat.fetch(input, init)
    }
    seen.asked.push('responses')
    if (next) return next.fetch(input, init)
    return new Response('{"detail":"Not Found"}', {
      status: 404,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof globalThis.fetch
  return seen
}

/** Takes tools only from a model that does not think. */
function picky(takesNone: boolean, efforts: () => unknown) {
  return (sent: Sent) => {
    if (!takesNone && efforts() === 'none') return httpError(400, NO_NONE)
    return sent.tools.length > 0 && efforts() !== 'none' ? httpError(400, REFUSAL) : undefined
  }
}

const told = () =>
  vi.mocked(toast.info).mock.calls.map(([text]) => String(text)).filter((text) => /thinking/.test(text))

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(toast.info).mockClear()
  selects(gateway)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it.each([
  REFUSAL,
  'Function tools with reasoning_effort are not supported for gpt-6.3-astra in /v1/chat/completions. Please use /v1/responses instead or set reasoning_effort to \'none\'.',
])('the refusal names the other endpoint: %s', (message) => {
  expect(shouldSwitchApiFormat(Object.assign(new Error(message), { statusCode: 400 }), 'chat')).toBe(true)
})

describe('a gateway that has the newer endpoint', () => {
  const refusesTools = () => scripted([answers('never')], ({ tools }) => (tools.length ? httpError(400, REFUSAL) : undefined))

  it('is asked there, and a chat goes on with its tools', async () => {
    const next = responsesServer([[callsNext('c1', 'look')], [says('Found it.')], [says('Sure.')]])
    const seen = endpoints(refusesTools(), next)
    const chat = new Chat()
    expect(await chat.say('look for it')).toBe('Found it.')
    expect(chat.error).toBeUndefined()
    expect(await chat.say('thanks')).toBe('Sure.')
    expect(seen.asked.filter((which) => which === 'chat')).toHaveLength(1)
    expect(next.sent[0].tools?.map(({ name }) => name)).toEqual(['look'])
    expect(told()).toEqual([])
  })

  it('is waited for while it is busy', async () => {
    const next = responsesServer([[says('Hello!')]])
    let busy = 2
    endpoints(refusesTools(), {
      ...next,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        busy-- > 0
          ? new Response('{"error":{"message":"Overloaded"}}', { status: 503 })
          : next.fetch(input, init)) as typeof globalThis.fetch,
    })
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('Hello!')
    expect(chat.error).toBeUndefined()
  })

  it('so do a run, a subagent and a room', async () => {
    endpoints(refusesTools(), responsesServer([[callsNext('c1', 'look')], [says('Done.')]]))
    const { outcome, ran } = await cowork([asks('look for it')])
    expect(outcome).toMatchObject({ stoppedBy: 'done' })
    expect(ran).toHaveLength(1)

    selects(gateway)
    endpoints(refusesTools(), responsesServer([[callsNext('c1', 'look')], [says('Report.')]]))
    expect((await subagent(gateway)).output).toContain('Report.')

    selects(gateway)
    endpoints(refusesTools(), responsesServer([[says('Hello')], [says('Hi there')]]))
    const said = await room(gateway, 2)
    expect(said.map(([status]) => status)).toEqual(['complete', 'complete'])
  })
})

describe('a gateway that has only the older endpoint', () => {
  const only = (takesNone: boolean, replies: Parameters<typeof scripted>[0]) => {
    let effort: unknown
    const server = scripted(replies, picky(takesNone, () => effort))
    const seen = endpoints({
      ...server,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        effort = (JSON.parse(String(init?.body)) as { reasoning_effort?: unknown }).reasoning_effort
        return server.fetch(input, init)
      }) as typeof globalThis.fetch,
    })
    return { server, seen }
  }

  it('is asked for replies without thinking, and tools stay', async () => {
    const { server, seen } = only(true, [sends(calls('c1', 'look', '{"q":"x"}')), answers('Found it.'), answers('Sure.')])
    const chat = new Chat()
    expect(await chat.say('look for it')).toBe('Found it.')
    expect(chat.error).toBeUndefined()
    const before = seen.asked.length
    expect(await chat.say('thanks')).toBe('Sure.')
    // Known by then: one request, as it is taken.
    expect(seen.asked.slice(before)).toEqual(['chat'])
    expect(seen.efforts.at(-1)).toBe('none')
    expect(server.sent.at(-1)?.tools).toHaveLength(1)
    expect(told()).toEqual([
      'gpt-6-luna cannot think and use tools at the same time on this server, so it answers without thinking while tools are on.',
    ])
  })

  it('runs, subagents and rooms go on the same way', async () => {
    only(true, [sends(calls('c1', 'look', '{"q":"x"}')), answers('Done.')])
    expect((await cowork([asks('look for it')])).outcome).toMatchObject({ stoppedBy: 'done' })

    selects(gateway)
    only(true, [sends(calls('c1', 'look', '{"q":"x"}')), answers('Report.')])
    expect((await subagent(gateway)).output).toContain('Report.')

    selects(gateway)
    only(true, [answers('Hello'), answers('Hi there')])
    expect((await room(gateway, 2)).map(([status]) => status)).toEqual(['complete', 'complete'])
  })

  it('and whose model always thinks: a chat goes on without tools', async () => {
    const { server } = only(false, [answers('Hello!'), answers('Sure.')])
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('Hello!')
    expect(chat.error).toBeUndefined()
    expect(server.sent.at(-1)?.tools).toHaveLength(0)
    expect(await chat.say('more')).toBe('Sure.')
  })

  it('and whose model always thinks: a room goes on, a run says what is wrong', async () => {
    only(false, [answers('Hello'), answers('Hi there')])
    expect((await room(gateway, 2)).map(([status]) => status)).toEqual(['complete', 'complete'])

    selects(gateway)
    only(false, [answers('never')])
    const { outcome } = await cowork([asks('look for it')])
    expect(outcome.stoppedBy).toBe('error')
    expect(outcome.errorText).toMatch(/tool-calling model/)
  })
})

it.each<[string, Service]>([
  ['a gateway', gateway],
  ['OpenAI itself', { ...gateway, provider: 'openai', base_url: 'https://api.openai.com/v1' }],
  ['an older Azure address', { ...gateway, provider: 'azure', base_url: 'https://mine.openai.azure.com/openai/deployments/luna?api-version=2026-01-01' }],
])('a model set to the older endpoint by hand stays there: %s', async (_, service) => {
  selects({
    ...service,
    over: { models: [{ id: gateway.model, capabilities: ['tools'], apiFormat: 'chat' }] },
  })
  let effort: unknown
  const server = scripted([answers('Hello!')], picky(true, () => effort))
  const seen = endpoints({
    ...server,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      effort = (JSON.parse(String(init?.body)) as Thinks & { reasoning_effort?: unknown }).reasoning_effort
      return server.fetch(input, init)
    }) as typeof globalThis.fetch,
  })
  expect(await new Chat().say('hi')).toBe('Hello!')
  expect(new Set(seen.asked)).toEqual(new Set(['chat']))
})
