/**
 * Over Claude's API a reply is over when the server says so. A gateway that is
 * restarted, or that runs into a limit of its own, closes the stream without
 * that, and without an error either. The SDK then passes on no end at all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, cowork, net, says as asks, selects, subagent, type Service } from '@/test/surfaces'
import { breaksOff, calls, claudeServer, says, thinks, type Reply } from '@/test/claudeServer'

const gateway: Service = {
  provider: 'my gateway',
  base_url: 'https://llm.example.com/v1',
  model: 'claude-sonnet-4-6',
  over: { api_type: 'anthropic' },
}

const serve = (...replies: Reply[]) => {
  // It goes on from its own words here, whatever it thought before.
  const server = claudeServer(replies, () => undefined)
  net.fetch = server.fetch
  return server
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  selects(gateway)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a reply over Claude’s API that just stops', () => {
  it('while the model thinks is asked for again', async () => {
    const server = serve([thinks('Let me see.'), breaksOff], [says('Here it is.')])
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('Here it is.')
    expect(chat.error).toBeUndefined()
    expect(server.sent).toHaveLength(2)
  })

  it('in the middle of its text goes on from there', async () => {
    const server = serve([says('Hello.')], [says('The first half, '), breaksOff], [says('and the second.')])
    const chat = new Chat()
    await chat.say('hi')
    expect(await chat.say('go on')).toBe('The first half, and the second.')
    expect(server.sent).toHaveLength(3)
  })

  it('does not end a Cowork run', async () => {
    const server = serve(
      [thinks('Let me see.'), breaksOff],
      [calls('t1', 'look', { q: 'a' })],
      [calls('t2', 'look', { q: 'b' }), breaksOff],
      [calls('t3', 'look', { q: 'b' })],
      [says('It is '), breaksOff],
      [says('done.')]
    )
    const { outcome } = await cowork([asks('go')])
    expect(outcome.errorText).toBeUndefined()
    expect(server.sent).toHaveLength(6)
  })

  it('does not end a subagent', async () => {
    serve([thinks('Let me see.'), breaksOff], [says('My report.')])
    expect(JSON.stringify(await subagent(gateway))).toContain('My report.')
  })

  it('again and again says what happened in the end', async () => {
    const server = serve([thinks('Let me see.'), breaksOff])
    const { outcome } = await cowork([asks('go')])
    expect(outcome.errorText).toContain('ended before it finished')
    expect(server.sent).toHaveLength(3)
  })

  // Perhaps this server never says so: asking a finished reply to go on spoils it.
  it('in the first text of all is shown as cut off', async () => {
    const server = serve([says('The first half, '), breaksOff])
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('The first half, ')
    expect(chat.messages.at(-1)?.metadata).toMatchObject({ streamCutOff: true })
    expect(server.sent).toHaveLength(1)
  })

  it('is whole when the server says so', async () => {
    const server = serve([thinks('Let me see.'), says('All of it.')])
    expect(await new Chat().say('hi')).toBe('All of it.')
    expect(server.sent).toHaveLength(1)
  })
})
