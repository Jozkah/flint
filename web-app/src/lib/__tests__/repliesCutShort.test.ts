/**
 * Many hosted services end a reply after 1,024 or 2,048 tokens unless the
 * request says how long it may be, and a model that thinks can spend all of
 * that before its first word. Flint says nothing of a length nobody chose, so
 * chats stopped in the middle of a sentence and Cowork in the middle of a file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, cowork, net, says as asks, selects, subagent, type Service } from '@/test/surfaces'
import {
  answers,
  brief,
  calls,
  delta,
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
