/**
 * Tool calls a server passes on as text. It does so when it has no parser for
 * the model, or when the call is not one it offered. To the app such a reply
 * was a finished answer, so the work ended there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, cowork, net, offers, room, says as asks, selects, subagent, type Service } from '@/test/surfaces'
import { answers, delta, scripted, sends, thinks, type Sent } from '@/test/scriptedServer'
import * as claude from '@/test/claudeServer'
import * as gemini from '@/test/geminiServer'
import * as responses from '@/test/responsesServer'
import cases from '@/lib/textToolCalls.fixtures.json'

const house: Service = {
  provider: 'my-server',
  base_url: 'https://llm.example.com/v1',
  model: 'house-model',
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  selects(house)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** What the model is told of the calls it made so far. */
const told = (sent: Sent) =>
  sent.messages
    .filter((message) => message.role === 'tool')
    .map((message) => JSON.stringify(message.content))

/** Writes `text`, then answers. */
const writes = (text: string) => scripted([answers(text), answers('All done.')])
const tools = () => ({ look: offers() })

describe('a call to a tool that is offered', () => {
  it.each(cases.run)('$name: is run in Chat', async ({ text, calls }) => {
    net.fetch = writes(text).fetch
    const chat = new Chat()
    const passed: unknown[] = []
    chat.result = ({ input }) => (passed.push(input), 'found')
    expect(await chat.say('look for it')).toBe('All done.')
    expect(passed).toEqual(calls.map(({ args }) => args))
  })

  it.each(cases.run)('$name: is run in Cowork', async ({ text, calls }) => {
    net.fetch = writes(text).fetch
    const { outcome, ran } = await cowork([asks('look for it')], { tools })
    expect(ran.map(({ input }) => input)).toEqual(calls.map(({ args }) => args))
    expect(outcome.answer).toBe('All done.')
  })
})

describe('a call that cannot be run', () => {
  it.each(cases.refuse)('$name: is answered, and the work goes on', async ({ text, calls }) => {
    const server = writes(text)
    net.fetch = server.fetch
    expect(await new Chat().say('look for it')).toBe('All done.')
    expect(told(server.sent[1])).toHaveLength(calls.length)

    const run = writes(text)
    net.fetch = run.fetch
    const { outcome, ran } = await cowork([asks('look for it')], { tools })
    expect(ran).toEqual([])
    expect(told(run.sent[1])).toHaveLength(calls.length)
    expect(outcome.answer).toBe('All done.')
  })

  it('is answered in a room and for a subagent as well', async () => {
    const text = '[TOOL_CALLS]run_command[ARGS]{"command": "dir"}'
    net.fetch = writes(text).fetch
    expect(await room(house, 1)).toEqual([['complete', 'All done.']])

    net.fetch = writes(text).fetch
    expect(JSON.stringify(await subagent(house))).toContain('All done.')
  })
})

it.each(cases.leave)('$name: is an answer', async ({ text }) => {
  const server = writes(text)
  net.fetch = server.fetch
  expect(await new Chat().say('how is it written?')).toBe(text)
  expect(server.sent).toHaveLength(1)
})

describe('a call that ends the thoughts of a reply without words', () => {
  const thought = (text: string, ...more: unknown[]) =>
    scripted([sends(thinks(text), ...more, delta({}, 'stop')), answers('All done.')])
  const call = '<tool_call>{"name": "look", "arguments": {"q": "x"}}</tool_call>'

  it('is run', async () => {
    net.fetch = thought(`I need to look. ${call}`).fetch
    const { outcome, ran } = await cowork([asks('look for it')], { tools })
    expect(ran.map(({ input }) => input)).toEqual([{ q: 'x' }])
    expect(outcome.answer).toBe('All done.')
  })

  it('is a thought where more follows, where the tool is not there and beside an answer', async () => {
    const answer = delta({ content: 'It is blue.' })
    for (const server of [
      thought(`${call} would work, but no.`),
      thought(call.replace('look', 'peek')),
      thought(call, answer),
    ]) {
      net.fetch = server.fetch
      const { ran } = await cowork([asks('look for it')], { tools })
      expect(ran).toEqual([])
      expect(server.sent.flatMap(told)).toEqual([])
    }
  })
})

describe('over another protocol', () => {
  const call = '[TOOL_CALLS]look[ARGS]{"q": "x"}'

  it("is run where a server speaks Claude's, and is an answer where Claude does", async () => {
    for (const [provider, base_url, calls] of [
      ['my-server', 'https://llm.example.com/v1', 1],
      ['my-server', 'https://api.anthropic.com/v1', 0],
      ['anthropic', '', 0],
    ] as const) {
      selects({ ...house, provider, base_url, over: { api_type: 'anthropic' } })
      net.fetch = claude.claudeServer([[claude.says(call)], [claude.says('All done.')]]).fetch
      const { outcome, ran } = await cowork([asks('look for it')])
      expect(ran).toHaveLength(calls)
      expect(outcome.answer).toBe(calls ? 'All done.' : call)
    }
  })

  it("is run where a server speaks OpenAI's newer one, and is an answer where OpenAI does", async () => {
    const models = [{ id: 'house-model', capabilities: ['tools'], apiFormat: 'responses' }]
    for (const [provider, base_url, calls] of [
      ['my-server', 'https://llm.example.com/v1', 1],
      ['my-server', 'https://api.openai.com/v1', 0],
      ['openai', '', 0],
    ] as const) {
      selects({ ...house, provider, base_url, over: { models } })
      net.fetch = responses.responsesServer([[responses.says(call)], [responses.says('All done.')]]).fetch
      const { outcome, ran } = await cowork([asks('look for it')])
      expect(ran).toHaveLength(calls)
      expect(outcome.answer).toBe(calls ? 'All done.' : call)
    }
  })

  it('is an answer where Gemini gives it', async () => {
    for (const provider of ['google', 'gemini']) {
      selects({
        provider,
        base_url: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-3-flash',
      })
      net.fetch = gemini.geminiServer([[gemini.says(call)]]).fetch
      const { outcome, ran } = await cowork([asks('look for it')])
      expect(ran).toEqual([])
      expect(outcome.answer).toBe(call)
    }
  })
})
