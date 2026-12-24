/**
 * An account with little credit left. OpenRouter sets aside what a reply could
 * cost at most, so a model that may write a lot was refused over a credit that
 * would have paid for the answer a hundred times.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, cowork, net, room, says as asks, selects, subagent, type Service } from '@/test/surfaces'
import { toast } from 'sonner'
import { useAssistant } from '@/hooks/useAssistant'
import { answers, calls, delta, says, scripted, sends, used, type Reply, type Sent } from '@/test/scriptedServer'

const router: Service = {
  provider: 'openrouter',
  base_url: 'https://openrouter.ai/api/v1',
  model: 'vendor/writer',
}

/** Its refusal, in the shape OpenRouter documents. */
const refusal =
  (message: string, metadata?: Record<string, unknown>, headers: Record<string, string> = {}): Reply =>
  () =>
    Response.json({ error: { code: 402, message, metadata } }, { status: 402, headers })

const canAfford = (tokens: number, asked = 65_536): Reply =>
  refusal(
    `This request requires more credits, or fewer max_tokens. You requested up to ${asked} tokens, but can only afford ${tokens}. To increase, visit https://openrouter.ai/settings/credits and add more credits`
  )

/** Pays for replies of up to `tokens`; a request that names no length asks for all the model can write. */
const paysFor = (tokens: number) => (sent: Sent) =>
  (sent.limit ?? 65_536) > tokens ? canAfford(tokens, sent.limit) : undefined

const warnings = () =>
  vi.mocked(toast.warning).mock.calls.map(([text]) => String(text)).filter((text) => /credit/.test(text))

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(toast.warning).mockClear()
  selects(router)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('credit for a part of what the model could write', () => {
  it('is enough for a chat, told of nothing', async () => {
    const server = scripted([answers('Hello!')], paysFor(51_722))
    net.fetch = server.fetch
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('Hello!')
    expect(chat.error).toBeUndefined()
    expect(server.refused).toHaveLength(1)
    expect(server.sent[1].limit).toBeGreaterThan(40_000)
    expect(warnings()).toEqual([])
  })

  it('is enough for a run, a subagent and a room', async () => {
    const work = [sends(calls('c1', 'look', '{"q":"x"}'), delta({}, 'tool_calls')), answers('Done.')]
    net.fetch = scripted(work, paysFor(9000)).fetch
    expect((await cowork([asks('go')])).outcome).toMatchObject({ stoppedBy: 'done' })
    net.fetch = scripted(work, paysFor(9000)).fetch
    expect((await subagent(router)).output).toContain('Done.')
    net.fetch = scripted([answers('Yes.'), answers('No.')], paysFor(9000)).fetch
    expect(await room(router, 2)).toEqual([
      ['complete', 'Yes.'],
      ['complete', 'No.'],
    ])
  })

  it('is followed as it goes down, and the user told once that it is small', async () => {
    let left = 3000
    const server = scripted([answers('one'), answers('two')], (sent) => paysFor(left)(sent))
    net.fetch = server.fetch
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('one')
    left = 1200
    expect(await chat.say('more')).toBe('two')
    expect(server.refused).toHaveLength(2)
    expect(chat.error).toBeUndefined()
    expect(warnings()).toHaveLength(1)
    expect(warnings()[0]).toContain('vendor/writer')
  })

  it('does not lift a limit the user has set', async () => {
    const server = scripted([answers('Hello!')], paysFor(9000))
    net.fetch = server.fetch
    const before = useAssistant.getState().currentAssistant
    useAssistant.setState({ currentAssistant: { id: 'a', parameters: { max_output_tokens: 700 } } as never })
    try {
      expect(await new Chat().say('hi')).toBe('Hello!')
    } finally {
      useAssistant.setState({ currentAssistant: before })
    }
    expect(server.sent[0].limit).toBe(700)
    expect(server.refused).toHaveLength(0)
  })

  it('that is next to nothing is reported in the service’s own words', async () => {
    const server = scripted([answers('no')], paysFor(120))
    net.fetch = server.fetch
    const chat = new Chat()
    await chat.say('hi')
    expect(chat.error?.message).toContain('can only afford 120')
    expect(server.sent).toHaveLength(1)
  })

  it('ends a reply where it ends: the rest cannot be paid for', async () => {
    const cut = sends(says('It begins '), delta({}, 'length'), used(2560))
    const server = scripted([cut], paysFor(2700))
    net.fetch = server.fetch
    expect(await new Chat().say('hi')).toBe('It begins ')
    expect(server.sent).toHaveLength(2)
  })
})

describe('credit too small for the request, no figure given', () => {
  const tooHeavy = refusal('This request would exceed your available credits.', {
    reason: 'weight_exceeds_budget',
    limit_source: 'openrouter_credits',
    remedy_hint: 'Lower max_tokens or the prompt size, or add credits.',
  })

  it('has shorter and shorter replies asked for', async () => {
    const server = scripted([answers('Hello!')], (sent) =>
      (sent.limit ?? 65_536) > 3000 ? tooHeavy : undefined
    )
    net.fetch = server.fetch
    expect(await new Chat().say('hi')).toBe('Hello!')
    expect(server.sent.length).toBeLessThanOrEqual(5)
  })

  it('is reported when no length will do', async () => {
    const server = scripted([tooHeavy])
    net.fetch = server.fetch
    const chat = new Chat()
    await chat.say('hi')
    expect(chat.error?.message).toContain('would exceed your available credits')
    expect(server.sent.length).toBeLessThanOrEqual(6)
  })
})

describe('credit that is only held for requests still running', () => {
  const held = refusal(
    'This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits.',
    { reason: 'in_flight_budget_exhausted', limit_source: 'openrouter_in_flight_budget' },
    { 'Retry-After': '20' }
  )

  it('is waited for', async () => {
    const server = scripted([held, held, answers('Hello!')])
    net.fetch = server.fetch
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('Hello!')
    expect(server.sent).toHaveLength(3)
    expect(server.sent[1].at - server.sent[0].at).toBeGreaterThanOrEqual(20_000)
    expect(server.sent[1].limit).toBeUndefined()
  })

  it('is waited for by a run', async () => {
    net.fetch = scripted([held, answers('Done.')]).fetch
    expect((await cowork([asks('go')])).outcome).toMatchObject({ stoppedBy: 'done' })
  })
})

it('no credit at all is reported at once', async () => {
  const server = scripted([refusal('Insufficient credits. Add more using https://openrouter.ai/credits')])
  net.fetch = server.fetch
  const chat = new Chat()
  await chat.say('hi')
  expect(chat.error?.message).toContain('Insufficient credits')
  expect(server.sent).toHaveLength(1)
})
