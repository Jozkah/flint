/**
 * Many hosted services end a reply after 1,024 or 2,048 tokens unless the
 * request says how long it may be, and a model that thinks can spend all of
 * that before its first word. Flint says nothing of a length nobody chose, so
 * chats stopped in the middle of a sentence and Cowork in the middle of a file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, cowork, net, room, says as asks, selects, subagent, type Service } from '@/test/surfaces'
import {
  answers,
  brief,
  calls,
  delta,
  httpError,
  ponders,
  says,
  scripted,
  sends,
  thinks,
  used,
} from '@/test/scriptedServer'

const nim: Service = {
  provider: 'nvidia',
  base_url: 'https://integrate.api.nvidia.com/v1',
  model: 'meta/llama-3.3-70b-instruct',
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const looks = (q: string) =>
  sends(calls('c-whole', 'look', JSON.stringify({ q })), delta({}, 'tool_calls'))

describe('a service that ends replies at a length of its own', () => {
  it('gives a chat the whole reply', async () => {
    selects(nim)
    const server = scripted([brief([says('The first half, ')], answers('and the second.'))])
    net.fetch = server.fetch
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('The first half, and the second.')
    expect(chat.messages.at(-1)?.metadata).toMatchObject({ finishReason: 'stop' })
  })

  // Its prompt has the first half in it: the app took its own estimate for far
  // too small, and planned for a window a third smaller than it is.
  it('does not take the prompt of the second half for that of the message', async () => {
    selects(nim)
    const ratioAfter = async (...replies: Parameters<typeof scripted>[0]) => {
      net.fetch = scripted(replies).fetch
      const chat = new Chat()
      await chat.say('hi')
      expect(chat.error).toBeUndefined()
      return (
        chat as unknown as { transport: { estimateRatio: () => number } }
      ).transport.estimateRatio()
    }
    const rest = sends(says('and the second.'), delta({}, 'stop'), used(10, 5_000))
    expect(await ratioAfter(rest)).toBeGreaterThan(1.5)
    const half = brief([says('The first half, ')])
    expect(await ratioAfter(half, rest)).toBe(1)
  })

  it('lets a model that thinks for long get to its answer', async () => {
    selects(nim)
    const server = scripted([brief([thinks('hm')], answers('done'))])
    net.fetch = server.fetch
    expect(await new Chat().say('hi')).toBe('done')
  })

  it('lets Cowork write a file longer than that', async () => {
    selects(nim)
    const file = brief(
      [says('Writing it now.'), calls('c1', 'look', '{"q":"a lo')],
      looks('a long one')
    )
    const server = scripted([file, file, answers('Done.')])
    net.fetch = server.fetch
    const { outcome, ran } = await cowork([asks('write it')])
    expect(outcome).toMatchObject({ stoppedBy: 'done' })
    expect(ran.map((c) => c.input)).toEqual([{ q: 'a long one' }])
    expect(JSON.stringify(outcome.messages)).not.toMatch(/cut off/i)
  })

  it('lets a subagent write as long a report', async () => {
    selects(nim)
    const report = brief([says('It is in the first ')], answers('place I looked.'))
    const server = scripted([looks('it'), report])
    net.fetch = server.fetch
    expect(JSON.stringify(await subagent(nim))).toContain('It is in the first place I looked.')
  })
})

describe('a report of a subagent that reached a limit all the same', () => {
  it('gets to the one who asked from its beginning', async () => {
    selects(nim)
    const server = scripted([
      looks('it'),
      sends(says('It is in the first '), delta({}, 'length'), used(1037)),
      answers('place I looked.'),
    ])
    net.fetch = server.fetch
    const { output } = (await subagent(nim)) as { output: string }
    expect(output).toBe('It is in the first place I looked.')
  })
})

describe('a reply that spent all it was allowed on thinking', () => {
  it('has Cowork told so, not that it said nothing', async () => {
    selects(nim)
    const most = sends(thinks('hm'), delta({}, 'length'), used(4096))
    const server = scripted([most, most, answers('Done.')])
    net.fetch = server.fetch
    const { outcome } = await cowork([asks('write it')])
    expect(outcome).toMatchObject({ stoppedBy: 'done' })
    const told = JSON.stringify(server.sent.at(-1)?.messages.at(-1))
    expect(told).toMatch(/limit/)
    expect(told).toMatch(/[Tt]hink/)
    expect(told).not.toMatch(/denied/)
  })
})

describe('a room, which holds each reply to a length of its own', () => {
  const house: Service = { provider: 'house', base_url: 'http://10.0.0.7:8000/v1', model: 'qwen3' }
  beforeEach(() => selects(house))

  it('does not take it out of what a participant says that it thought first', async () => {
    const lines = ['First line.', 'Second line.', 'Third line.']
    const server = scripted([
      ponders(1_500, lines[0]),
      ...lines.map((line) => ponders(1_500, line)),
    ])
    net.fetch = server.fetch
    expect(await room(house, 3)).toEqual(lines.map((line) => ['complete', line]))
    expect(server.sent.map((r) => r.limit! > 1_024)).toEqual([false, true, true, true])
  })

  it('does not run its tools again for that', async () => {
    const server = scripted([
      looks('it'),
      ponders(1_500, 'It is there.'),
      ponders(1_500, 'It is there.'),
    ])
    net.fetch = server.fetch
    expect(await room(house, 1)).toEqual([['complete', 'It is there.']])
    expect(server.sent).toHaveLength(3)
    expect(server.sent[2].messages).toEqual(server.sent[1].messages)
  })

  it('runs the call that is whole rather than ask again', async () => {
    const server = scripted([
      sends(
        thinks('hm'),
        calls('c1', 'look', '{"q":"it"}'),
        calls('c2', 'look', '{"q":"mo', 1),
        delta({}, 'length')
      ),
      answers('It is there.'),
    ])
    net.fetch = server.fetch
    expect(await room(house, 1)).toEqual([['complete', 'It is there.']])
    expect(server.sent).toHaveLength(2)
    expect(server.sent[1].messages).toContainEqual(expect.objectContaining({ content: 'found' }))
  })

  it('asks for no more than the credit pays for', async () => {
    const server = scripted([ponders(1_500, 'Done.')], ({ limit }) =>
      limit! > 700
        ? httpError(
            402,
            `This request requires more credits, or fewer max_tokens. You requested up to ${limit} tokens, but can only afford 700.`
          )
        : undefined
    )
    net.fetch = server.fetch
    await room(house, 1)
    expect(server.sent.map((r) => r.limit)).toEqual([1_024, expect.any(Number)])
  })

  it.each([4_096, 8_192, 32_768])('keeps to a window of %s', async (window) => {
    const lines = Array.from({ length: 6 }, (_, i) => `Point ${i}: ${'reason '.repeat(60)}`.trim())
    const server = scripted([looks('it'), ...lines.map((line) => ponders(1_100, line))])
    net.fetch = server.fetch
    expect((await room(house, 5, { window })).map(([status]) => status)).toEqual(
      Array(5).fill('complete')
    )
    for (const { messages, tools, limit } of server.sent) {
      const asked = JSON.stringify([messages, tools]).length / 3.5
      expect(asked + limit!).toBeLessThan(window)
    }
  })

  it.each([
    [1_024, 8_192],
    [8_192, 16_384],
  ])('lets a reply of %s run to %s with the thinking in it', async (replyTokens, most) => {
    const server = scripted([ponders(500, 'Done.')])
    net.fetch = server.fetch
    await room(house, 2, { window: 100_000, replyTokens })
    expect(server.sent.map((r) => r.limit)).toEqual([replyTokens, most])
  })

  it('gives a model whose longest reply is known no more than that', async () => {
    const server = scripted([ponders(1_500, 'Done.'), ponders(1_500, 'Done.')])
    net.fetch = server.fetch
    expect(await room({ ...house, cap: 2_000 }, 1)).toEqual([['complete', 'Done.']])
    expect(server.sent[1].limit).toBe(2_000)
  })
})
