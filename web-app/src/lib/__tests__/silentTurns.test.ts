/**
 * Replies in which the model said and did nothing. Most services refuse such a
 * message, and with it every later message of the chat; and what the user had
 * asked is still to be done.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UIMessage } from 'ai'
import { Chat, cowork, net, says as asks, selects, type Service } from '@/test/surfaces'
import { answers, delta, httpError, scripted, sends, thinks, type Sent } from '@/test/scriptedServer'
import * as claude from '@/test/claudeServer'
import * as gemini from '@/test/geminiServer'

const at = (provider: string, base_url: string, model: string): Service => ({
  provider,
  base_url,
  model,
})
const house = at('my-server', 'https://llm.example.com/v1', 'house-model')

const stopped = (): UIMessage => ({
  id: 'a1',
  role: 'assistant',
  parts: [{ type: 'reasoning', text: 'Where could the key be', state: 'done' }],
})
const chatStoppedEarly = () => {
  const chat = new Chat()
  chat.messages = [asks('where is the key?', 'u1'), stopped()]
  return chat
}

/** Refuses a message that neither says nor calls anything, as these services put it. */
const wantsWords =
  (refusal: string) =>
  ({ messages }: Sent) =>
    messages.some(
      ({ role, content, tool_calls }) =>
        role === 'assistant' &&
        !tool_calls?.length &&
        !(Array.isArray(content) ? content.some((c) => c.type === 'text') : content)
    )
      ? httpError(400, refusal)
      : undefined

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a chat goes on after a reply that never got past thinking', () => {
  it.each([
    ['DeepSeek', house, 'Invalid assistant message: content or tool_calls must be set'],
    ['Kimi', house, "Invalid request: the message at position 2 with role 'assistant' must not be empty"],
    [
      'Mistral',
      at('mistral', 'https://api.mistral.ai/v1', 'magistral-medium-latest'),
      'Assistant message must have either content or tool_calls, but not none.',
    ],
  ])('with %s', async (_, service, refusal) => {
    selects(service)
    const server = scripted([answers('In the shed.')], wantsWords(refusal))
    net.fetch = server.fetch
    const chat = chatStoppedEarly()
    expect(await chat.say('or the box?')).toBe('In the shed.')
    expect(chat.error).toBeUndefined()
    expect(server.refused).toEqual([])
    // One message: some templates want user and assistant in turns.
    const [asked, ...rest] = server.sent[0].messages.filter((m) => m.role !== 'system')
    expect(rest).toEqual([])
    expect(JSON.stringify(asked)).toMatch(/where is the key\?.*or the box\?/)
  })

  it('with Claude', async () => {
    selects(at('anthropic', 'https://api.anthropic.com/v1', 'claude-sonnet-4-6'))
    const server = claude.claudeServer([[claude.says('In the shed.')]])
    net.fetch = server.fetch
    const chat = chatStoppedEarly()
    expect(await chat.say('or the box?')).toBe('In the shed.')
    expect(chat.error).toBeUndefined()
    expect(server.refused).toEqual([])
  })

  it('with Gemini', async () => {
    selects(at('gemini', 'https://generativelanguage.googleapis.com/v1beta', 'gemini-3.5-pro'))
    const server = gemini.geminiServer([[gemini.says('In the shed.')]])
    net.fetch = server.fetch
    const chat = chatStoppedEarly()
    expect(await chat.say('or the box?')).toBe('In the shed.')
    expect(chat.error).toBeUndefined()
    expect(server.refused).toEqual([])
    expect(server.sent[0].contents.map((c) => c.role)).toEqual(['user'])
  })
})

describe('a Cowork run', () => {
  const lastSaid = ({ messages }: Sent) => {
    expect(messages.map((m) => m.role)).toEqual(['system', 'user'])
    return JSON.stringify(messages[1].content)
  }

  it.each([
    ['was only thinking', sends(thinks('I should look.'), delta({}, 'stop'))],
    ['was empty', sends(delta({}, 'stop'))],
  ])('still has its task after a step that %s', async (_, nothing) => {
    selects(house)
    const server = scripted(
      [nothing, answers('Done.')],
      wantsWords('Invalid assistant message: content or tool_calls must be set')
    )
    net.fetch = server.fetch
    const { outcome } = await cowork([asks('Sort the photos by year.')])
    expect(outcome.errorText).toBeUndefined()
    expect(outcome.stoppedBy).toBe('done')
    expect(server.refused).toEqual([])
    expect(lastSaid(server.sent[1])).toMatch(/Sort the photos by year\..*Your last reply/)
  })

  it('has all that the user said one after the other, and what a failed run was about', async () => {
    selects(house)
    const server = scripted([answers('Done.')])
    net.fetch = server.fetch
    await cowork([asks('Sort the photos by year.', 'u1'), asks('Try again.', 'u2')])
    expect(lastSaid(server.sent[0])).toMatch(/Sort the photos by year\..*Try again\./)
  })
})
