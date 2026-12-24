import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cowork, net, selects } from '@/test/surfaces'
import { answers, scripted } from '@/test/scriptedServer'
import { checkpoint, recover } from '@/lib/coworkInflight'
import type { CoworkTurn } from '@/types/coworkSession'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

/** The app was closed in the middle of an answer that came in pieces. */
describe('a recovered run', () => {
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
  const turns: CoworkTurn[] = [
    { role: 'user', content: 'write it' },
    // The words of the first piece have moved on to the row of the next one.
    { role: 'assistant', content: '', usage },
    { role: 'assistant', content: 'Half of it' },
  ]

  it.each([
    ['continue', ['Half of it']],
    ['discard-partial', []],
  ] as const)('sends no reply without words (%s)', async (choice, replies) => {
    selects({ provider: 'my-vllm', base_url: 'https://llm.example.com/v1', model: 'house-model' })
    const server = scripted([answers('and the rest.')])
    net.fetch = server.fetch
    const { messages } = recover([], checkpoint('run-1', 1, 0, turns, 5), choice, 's1')
    await cowork(messages)
    const said = server.sent[0].messages.filter((m) => m.role === 'assistant')
    expect(said.map((m) => m.content)).toEqual(replies)
  })
})
