import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cowork, net, offers, says, selects, subagent } from '@/test/surfaces'
import {
  answers,
  asksForSummary,
  calls,
  delta,
  fills,
  httpError,
  scripted,
  sends,
  sumsUp,
  used,
  type Reply,
  type Sent,
} from '@/test/scriptedServer'
import { forgetAllServerLimits, rememberServerLimit } from '@/lib/contextLimitRecovery'
import { SUMMARY_HEADER } from '@/lib/compaction'
import type { CompactionPolicy } from '@/lib/compactionPolicy'

const SERVICE = { provider: 'gateway', base_url: 'https://llm-host/v1', model: 'house-model' }

/** As many tokens of tools as a Cowork run is given in a small window. */
const tools = () =>
  Object.fromEntries(
    ['write', 'read', 'look', 'list', 'find', 'run'].map((name) => [
      name,
      offers(`${name}: ${'what this tool does and when to use it. '.repeat(80)}`),
    ])
  )

const size = (sent: Sent) => Math.ceil(JSON.stringify([sent.messages, sent.tools]).length / 3.5)

/** The calls a request tells the model it made. */
const told = (sent: Sent) =>
  sent.messages.flatMap((m) => (m.tool_calls ?? []).map((call) => call.id))

const summarized = (sent: Sent) => JSON.stringify(sent.messages).includes(SUMMARY_HEADER)

const NAMES = ['write', 'read', 'look', 'list', 'find', 'run']
/** Step `n` of a run: `many` calls at once, unlike all others. */
const step =
  (n: number, many = 1) =>
  (prompt: number): Reply =>
    sends(
      ...Array.from({ length: many }, (_, at) =>
        calls(
          at ? `c${n}-${at}` : `c${n}`,
          NAMES[(n + at) % NAMES.length],
          JSON.stringify({ q: `part ${n} ${at}` }),
          at
        )
      ),
      delta({}, 'tool_calls'),
      used(20, prompt)
    )

/**
 * A server with `window` tokens for the message and the longest reply to it,
 * that finds `counts` tokens where the app finds one.
 */
const inRoomFor =
  (window: number, counts: number, reply: (prompt: number) => Reply): Reply =>
  (sent) => {
    const prompt = Math.ceil(size(sent) * counts)
    const asked = prompt + (sent.limit ?? 0)
    if (asked <= window) return reply(prompt)(sent)
    return httpError(
      400,
      `This model's maximum context length is ${window} tokens. However, you requested ${asked} tokens ` +
        `(${prompt} in the messages, ${sent.limit ?? 0} in the completion). Please reduce the length of the messages or completion.`
    )(sent)
  }

/** The tokens a run's system prompt, tools and first message come to. */
async function fixedTokens(): Promise<number> {
  const server = scripted([answers('done')])
  net.fetch = server.fetch
  await cowork([says('go')], { tools })
  return size(server.sent[0])
}

/** A run of `steps` calls in a window with `room` tokens beside the fixed part. */
async function run({
  room,
  steps,
  many = 1,
  result = 'done',
  counts = 1,
  cap,
  autoCompact = true,
  fails = false,
  policy,
  base_url = SERVICE.base_url,
}: {
  room: number
  steps: number
  /** How many calls the model makes in one step. */
  many?: number
  result?: string
  /** How many tokens the server counts for one of ours. */
  counts?: number
  /** The most the model may write in one reply. */
  cap?: number
  autoCompact?: boolean
  /** Whether every call comes back as failed. */
  fails?: boolean
  /** What the user has set for compaction. */
  policy?: Partial<CompactionPolicy>
  base_url?: string
}) {
  const window = Math.ceil((await fixedTokens()) * counts) + room
  selects({ ...SERVICE, base_url, cap })
  rememberServerLimit(
    { provider: SERVICE.provider, baseUrl: base_url, model: SERVICE.model },
    { contextTokens: window } as never
  )
  const server = scripted(
    [
      ...Array.from({ length: steps }, (_, n) => step(n, many)),
      (prompt: number) => sends(delta({ content: 'all done' }), delta({}, 'stop'), used(20, prompt)),
    ].map((reply) => inRoomFor(window, counts, reply)),
    (sent) => (asksForSummary(sent) ? sumsUp('it went on') : undefined)
  )
  net.fetch = server.fetch
  const { outcome, ran } = await cowork([says('go')], {
    tools,
    window,
    autoCompact,
    result: (call) => `${call.toolCallId}: ${result}`,
    fails,
    policy,
  })
  const requests = server.sent.filter((sent) => !asksForSummary(sent))
  return {
    outcome,
    ran,
    window,
    requests,
    refused: requests.length - steps - 1,
    summaries: server.sent.length - requests.length,
    /** Requests that leave out a call the model made, without a word. */
    forgetful: requests.filter((sent) => {
      const known = told(sent)
      const first = known.length > 0 ? Number(known[0].slice(1)) : Infinity
      return first > 0 && ran.length > 0 && sent !== requests[0] && !summarized(sent)
    }),
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  forgetAllServerLimits()
  selects(SERVICE)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a Cowork run in a window its tools almost fill', () => {
  it('tells the model of every step it took', async () => {
    const { outcome, requests, summaries } = await run({ room: 3400, steps: 4 })
    expect(outcome.stoppedBy).toBe('done')
    expect(requests.map(told)).toEqual([
      [],
      ['c0'],
      ['c0', 'c1'],
      ['c0', 'c1', 'c2'],
      ['c0', 'c1', 'c2', 'c3'],
    ])
    expect(summaries).toBe(0)
  })

  it('sums up what no longer fits, and never just leaves it out', async () => {
    const { outcome, ran, forgetful, summaries } = await run({
      room: 3400,
      steps: 16,
      result: 'a line of what it found. '.repeat(20),
    })
    expect(outcome.stoppedBy).toBe('done')
    expect(ran).toHaveLength(16)
    expect(forgetful).toEqual([])
    // Not before every step: each of them costs a request.
    expect(summaries).toBeGreaterThan(0)
    expect(summaries).toBeLessThan(8)
  })

  it('sums up as well where a summary may run to more than there is room for', async () => {
    const { outcome, ran, refused, forgetful, summaries } = await run({
      room: 3400,
      steps: 16,
      result: 'a line of what it found. '.repeat(20),
      policy: { summaryMaxTokens: 4_096 },
    })
    expect(outcome.stoppedBy).toBe('done')
    expect(ran).toHaveLength(16)
    expect(refused).toBe(0)
    expect(forgetful).toEqual([])
    expect(summaries).toBeGreaterThan(0)
    expect(summaries).toBeLessThan(8)
  })

  it('goes on after a command that failed with a long log', async () => {
    const { outcome, ran } = await run({
      room: 5_000,
      steps: 3,
      result: 'error: expected `;`, found `}` in src/main.rs\n'.repeat(1_400),
      fails: true,
    })
    expect(outcome.stoppedBy).toBe('done')
    expect(ran).toHaveLength(3)
  })

  it('asks for no longer a reply than there is room for', async () => {
    const { outcome, ran, requests, refused, forgetful, summaries } = await run({
      room: 3400,
      steps: 16,
      result: 'a line of what it found. '.repeat(20),
      cap: 4096,
    })
    expect(outcome.stoppedBy).toBe('done')
    expect(ran).toHaveLength(16)
    expect(refused).toBe(0)
    expect(forgetful).toEqual([])
    expect(Math.min(...requests.map((sent) => sent.limit ?? 0))).toBeGreaterThanOrEqual(512)
    expect(summaries).toBeLessThan(5)
  })

  // Each step was allowed for once more on top of a long reply, and what was
  // folded made room for one step: a run was summed up before every one.
  describe.each([
    ['a hosted service', SERVICE.base_url],
    ['a server of one\u2019s own', 'http://127.0.0.1:8000/v1'],
  ])('at %s', (_whose, base_url) => {
    it.each([
      ['a little', 5_000, 1_400, 4],
      ['a lot', 7_000, 3_400, 8],
    ])('is seldom summed up where a step brings back %s', async (_much, room, chars, most) => {
      const result = 'a line of what it found. '.repeat(chars / 25)
      const { outcome, ran, refused, forgetful, summaries } = await run({
        room,
        steps: 16,
        result,
        base_url,
      })
      expect(outcome.stoppedBy).toBe('done')
      expect(ran).toHaveLength(16)
      expect(refused).toBe(0)
      expect(forgetful).toEqual([])
      expect(summaries).toBeGreaterThan(0)
      expect(summaries).toBeLessThanOrEqual(most)
    })
  })

  // A quarter of its room was held back for a step as large as the last ones.
  it('is not summed up while there is room for the step it has done', async () => {
    const { outcome, ran, refused, summaries } = await run({
      room: 40_000,
      steps: 24,
      result: 'a line of what it found. '.repeat(840),
    })
    expect(outcome.stoppedBy).toBe('done')
    expect(ran).toHaveLength(24)
    expect(refused).toBe(0)
    expect(summaries).toBeGreaterThan(0)
    expect(summaries).toBeLessThanOrEqual(6)
  })

  it('goes by what the server counts, not only by its own estimate', async () => {
    const { outcome, ran, refused, forgetful, summaries } = await run({
      room: 14_000,
      steps: 40,
      result: 'a line of what it found. '.repeat(60),
      counts: 1.45,
    })
    expect(outcome.stoppedBy).toBe('done')
    expect(ran).toHaveLength(40)
    expect(forgetful).toEqual([])
    expect(summaries).toBeGreaterThan(0)
    expect(refused).toBe(0)
  })

  // A server may count fewer tokens in these texts than this app does. In 8K the
  // difference is all the room there is: the run ended by its own estimate.
  it('sends what the server has room for, whatever its own estimate says', async () => {
    const { outcome, ran, refused } = await run({
      room: 2000,
      steps: 12,
      result: 'a line of what it found. '.repeat(120),
      counts: 0.877,
    })
    expect(outcome.stoppedBy).toBe('done')
    expect(ran).toHaveLength(12)
    expect(refused).toBe(0)
  })
})

// Each result kept 2,000 characters, however little room there was for them all.
it.each([4, 8, 16])('goes on when %i tools bring back a lot at once', async (many) => {
  const { outcome, ran, refused } = await run({
    room: 3000,
    steps: 5,
    many,
    result: 'a line of what it found. '.repeat(360),
  })
  expect(outcome.stoppedBy).toBe('done')
  expect(ran).toHaveLength(5 * many)
  expect(refused).toBe(0)
})

it.each([4, 8, 16])('goes on in a subagent as well when %i tools bring back a lot', async (many) => {
  const result = 'a line of what it found. '.repeat(360)
  const first = scripted([answers('done')])
  net.fetch = first.fetch
  await subagent(SERVICE, { tools })
  const window = size(first.sent[0]) + 3000

  const steps = Array.from({ length: 5 }, (_, n) => step(n, many))
  const last = (prompt: number) =>
    sends(delta({ content: 'all done' }), delta({}, 'stop'), used(20, prompt))
  const server = scripted(
    [...steps, last].map((reply) => inRoomFor(window, 1, reply)),
    (sent) => (asksForSummary(sent) ? sumsUp('it went on') : undefined)
  )
  net.fetch = server.fetch
  const { output, isError } = await subagent(SERVICE, { tools, window, result })
  expect([output, isError]).toEqual(['all done', undefined])
  expect(server.sent.filter((sent) => !asksForSummary(sent))).toHaveLength(6)
})

// Only the run that sends a subagent off compared its estimate with the server's
// count. The subagent took dense output for less than it is, up to a refusal.
it('goes by what the server counts in a subagent as well', async () => {
  const counts = 1.45
  const result = 'a line of what it found. '.repeat(60)
  const first = scripted([answers('done')])
  net.fetch = first.fetch
  await subagent(SERVICE, { tools })
  const window = Math.ceil(size(first.sent[0]) * counts) + 14_000

  const refused: Sent[] = []
  const last = (prompt: number) =>
    sends(delta({ content: 'all done' }), delta({}, 'stop'), used(20, prompt))
  const server = scripted(
    [...Array.from({ length: 40 }, (_, n) => step(n)), last].map((reply) => (sent) => {
      if (size(sent) * counts > window) refused.push(sent)
      return inRoomFor(window, counts, reply)(sent)
    }),
    (sent) => (asksForSummary(sent) ? sumsUp('it went on') : undefined)
  )
  net.fetch = server.fetch
  expect(await subagent(SERVICE, { tools, window, result })).toMatchObject({ output: 'all done' })
  expect(server.sent.some(asksForSummary)).toBe(true)
  expect(refused).toHaveLength(0)
})

describe('a window nobody told of', () => {
  /** Something new at every step: a model that repeats itself is not asked to go on. */
  const words = (n: number) =>
    Array.from({ length: 400 }, (_, i) => `w${(n * 7_919 + i * 104_729) % 99_991}`).join(' ')
  /** So many steps on a server with `window` tokens, and what it refused of them. */
  const steps = (window: number, count: number) => {
    const refused: Sent[] = []
    const server = scripted(
      Array.from({ length: count + 10 }, (_, n) => (sent) => {
        if (size(sent) > window) refused.push(sent)
        const over = told(sent).length >= count || n >= count
        const call = calls(`c${n}`, 'look', JSON.stringify({ q: `part ${n}` }))
        return fills(window, over ? 'all done' : words(n), over ? undefined : call)(sent)
      }),
      (sent) => (asksForSummary(sent) ? sumsUp('it went on') : undefined)
    )
    net.fetch = server.fetch
    return { server, refused }
  }

  it('is learned from a reply that ended where it is full', async () => {
    // One size of many: at 12,400 or 12,600 the server does refuse a request or
    // more before the run has learned, and the run goes on after that.
    const { refused } = steps(13_000, 16)
    const { outcome } = await cowork([says('go')], { tools, window: 200_000 })
    expect(outcome.stoppedBy).toBe('done')
    expect(outcome.answer).toContain('all done')
    expect(refused).toEqual([])
  })

  it('is learned by a subagent as well', async () => {
    const { refused } = steps(8_000, 16)
    expect(await subagent(SERVICE, { window: 200_000 })).toMatchObject({ output: 'all done' })
    expect(refused).toEqual([])
  })
})

describe('an answer longer than the room there is for it', () => {
  const TASK = 'write the two hundred lines about the towers'
  const line = (n: number) => `Line ${n} of it says one more thing about the towers by the sea.\n`
  /** The last line a text speaks of. */
  const lastLine = (text: string) => Number(text.match(/Line (\d+)(?!.*Line \d)/s)?.[1] ?? 0)

  it('is written to its end, each piece from where the last one stopped', async () => {
    const window = (await fixedTokens()) + 2500
    rememberServerLimit(
      { provider: SERVICE.provider, baseUrl: SERVICE.base_url, model: SERVICE.model },
      { contextTokens: window } as never
    )
    // Goes on after the line the last message speaks of, until the window is full.
    const writes: Reply = (sent) => {
      const prompt = size(sent)
      const from = lastLine(JSON.stringify(sent.messages.at(-1))) + 1
      const lines = Array.from({ length: 201 - from }, (_, n) => line(from + n))
      const piece = lines.slice(0, Math.max(1, Math.floor(((window - prompt) * 3.5) / line(10).length)))
      const whole = piece.length === lines.length
      return sends(
        delta({ content: piece.join('') }),
        delta({}, whole ? 'stop' : 'length'),
        used(Math.ceil(piece.join('').length / 3.5), prompt)
      )(sent)
    }
    const server = scripted(
      Array.from({ length: 20 }, () => writes),
      (sent) => (asksForSummary(sent) ? sumsUp('it went on') : undefined)
    )
    net.fetch = server.fetch
    const { outcome } = await cowork([says(TASK)], { tools, window })
    const requests = server.sent.filter((sent) => !asksForSummary(sent))
    expect(server.sent.length - requests.length).toBeGreaterThan(0)
    expect(outcome).toMatchObject({ stoppedBy: 'done' })
    expect(outcome.unfinished).toBeUndefined()
    const written = server.sent
      .filter((sent) => !asksForSummary(sent))
      .map((sent) => lastLine(JSON.stringify(sent.messages.at(-1))))
    // Each request goes on further down, and knows word for word what it is for.
    expect(written).toEqual([...new Set(written)].sort((a, b) => a - b))
    expect(requests.filter((sent) => !JSON.stringify(sent.messages).includes(TASK))).toEqual([])
  })
})

// Switched off for the project alone, such a run was still taken for one that
// sums itself up: 512 tokens were left for the reply.
describe('a run that is not to sum itself up', () => {
  it.each([
    ['on a hosted server', SERVICE.base_url, 8_000],
    ['on one of the own network', 'http://192.168.1.7:8000/v1', undefined],
  ])('leaves out what there is no room for beside a reply, %s', async (_, base_url, cap) => {
    const { outcome, refused, requests, window } = await run({
      room: 14_000,
      steps: 16,
      result: 'found it here. '.repeat(260),
      autoCompact: false,
      cap,
      base_url,
    })
    expect(outcome.stoppedBy).toBe('done')
    expect(refused).toBe(0)
    const left = requests.map((sent) => window - size(sent))
    expect(Math.min(...left)).toBeGreaterThan(cap ?? 2_000)
  })
})
