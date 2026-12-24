/**
 * A model that writes one tool call with a bracket missing does not get it
 * through: its own server cannot read it and answers with an error. It comes out
 * right the next time as often as not, but nothing tried a next time, and the
 * chat or the run ended there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  Chat,
  cowork,
  net,
  offers,
  room,
  says as asks,
  selects,
  subagent,
  type Service,
} from '@/test/surfaces'
import {
  answers,
  calls,
  delta,
  httpError,
  refuses,
  repeat,
  says,
  scripted,
  sends,
  thinks,
  type Reply,
  type Sent,
} from '@/test/scriptedServer'
import * as gemini from '@/test/geminiServer'
import { withReasoningRejectionRetry } from '../reasoningRejection'
import { classifyFailure, failureFacts } from '../runRetry'

const ollama: Service = {
  provider: 'my-ollama',
  base_url: 'http://localhost:11434/v1',
  model: 'gpt-oss:20b',
}
const studio: Service = {
  provider: 'lm-studio',
  base_url: 'http://localhost:1234/v1',
  model: 'qwen3.5-9b',
}
const groq: Service = {
  provider: 'groq',
  base_url: 'https://api.groq.com/openai/v1',
  model: 'openai/gpt-oss-120b',
}
const google: Service = {
  provider: 'gemini',
  base_url: 'https://generativelanguage.googleapis.com/v1beta',
  model: 'gemini-3.1-pro',
}

const PEG = 'The model produced output that does not match the expected peg-native format'
const RAW = `error parsing tool call: raw='{"q": "x"', err=unexpected end of JSON input`
const SCHEMA =
  "tool call validation failed: parameters for tool look did not match schema: errors: [missing properties: 'q']"

/** Groq's refusal of what its own model wrote, `failed_generation` and all. */
const failedAt = (message: string, wrote = '{"name": "look", "arguments": {"q": "x"') => ({
  error: {
    message,
    type: 'invalid_request_error',
    code: 'tool_use_failed',
    failed_generation: wrote,
  },
})

/** The failure comes when the reply has begun, as an event of its stream. */
const breaksOff =
  (error: unknown, ...before: unknown[]): Reply =>
  (sent) =>
    sends(...before, { error })(sent)

const answer = 'Here it is.'

/** What the last message of a request says. */
const lastOf = ({ messages }: Sent): string => {
  const content = messages[messages.length - 1].content as string | { text?: string }[]
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('what it sounds like', () => {
  it.each<[string, number | null]>([
    [PEG, 500],
    [`got exception: ${PEG.replace('peg-native', 'Content-only')}`, 500],
    ['Failed to parse input at pos 1225: <tool_call>{"name": "look"', 500],
    [`Engine protocol predict stream returned an error: {"code":500,"message":"${PEG}","type":"server_error"}`, null],
    ['Failed to parse tool call: Expected one of "{", but got "<" at index 0.', null],
    [RAW, 500],
    ["invalid character ']' after object key:value pair", 500],
    ['failed to parse JSON: unexpected end of JSON input', 500],
    ['incomplete DeepSeek V4.1 tool call block', 500],
    ['required argument "path" is missing for tool "write"', 500],
    ['nemochonk: the response ended inside a tool call', null],
    ['unexpected tokens remaining in message header: Some("to=functions.look")', 500],
    ['Unexpected token 200002 while expecting start token 200006', 500],
    ["Failed to call a function. Please adjust your prompt. See 'failed_generation' for more details.", 400],
    [SCHEMA, 400],
    ["tool call validation failed: attempted to call tool 'browser.search' which was not in request.tools", 400],
    ['Parsing failed. The model generated output that could not be parsed. Please adjust your prompt.', 400],
    ['Failed to generate tool_calls. Please adjust your prompt.', 400],
    ['The model produced invalid content.', 500],
  ])('%s (%s)', (message, status) => {
    const facts = failureFacts(Object.assign(new Error(message), status ? { status } : {}))
    expect(facts.unreadable).toBe(true)
    expect(classifyFailure(facts)).toBe('transient')
  })

  it.each<[string, number | null]>([
    ['Failed to parse tool call arguments as JSON: syntax error', 500],
    ['Failed to parse tools: missing field; tools = []', 500],
    // The template of the model, about the conversation.
    ['While executing CallExpression at line 9, column 2 in source: … Error: Jinja Exception: Tool call IDs should be alphanumeric strings with length 9!', 500],
    ['JSON schema conversion failed:\nJSON schema error at #/properties/x: expected a string', 500],
    ['failed to parse grammar: number of repetitions exceeds sane defaults, unexpected', 500],
    ['invalid tool call arguments', 400],
    ["Invalid schema for function 'look': array schema missing items", 400],
    ["Invalid 'tools': array too long. Expected an array with maximum length 128, but got an array with length 210 instead.", 400],
    ['Tool call id was call_1 but must be a-z, A-Z, 0-9, with a length of 9.', 400],
    ["An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'.", 400],
    ['tools param requires --jinja flag', 500],
    ['model requires more system memory (12.1 GiB) than is available (7.9 GiB)', 500],
    ['Internal Server Error', 500],
    ['The upstream returned an invalid JSON response', 502],
    ['error decoding response body: unexpected EOF', null],
    ['Function call `look` in the `3.` content block is missing a `thought_signature`.', 400],
  ])('and not: %s (%s)', (message, status) => {
    const facts = failureFacts(Object.assign(new Error(message), status ? { status } : {}))
    expect(facts.unreadable).toBeUndefined()
  })
})

describe('a reply its own server could not read', () => {
  const slips: [string, Service, Reply][] = [
    ['llama.cpp', studio, httpError(500, PEG)],
    ['llama.cpp, in the stream', studio, breaksOff({ code: 500, message: PEG, type: 'server_error' }, thinks('Hm.'))],
    ['Ollama', ollama, httpError(500, RAW)],
    ['Ollama, in the stream', ollama, breaksOff({ message: RAW, type: 'api_error', code: null }, thinks('Hm.'))],
    ['Groq', groq, refuses(failedAt("Failed to call a function. Please adjust your prompt. See 'failed_generation' for more details."))],
    ['Groq, in the stream', groq, breaksOff(failedAt(SCHEMA).error, thinks('Hm.'))],
  ]

  it.each(slips)('is asked for again in a chat (%s)', async (_, service, slip) => {
    selects(service)
    const server = scripted([slip, slip, answers(answer)])
    net.fetch = server.fetch
    const chat = new Chat()
    expect(await chat.say('look it up')).toBe(answer)
    expect(chat.error).toBeUndefined()
    expect(server.sent).toHaveLength(3)
  })

  it.each(slips)('does not end a Cowork run (%s)', async (_, service, slip) => {
    selects(service)
    net.fetch = scripted([
      sends(calls('c1', 'look', '{"q":"x"}'), delta({}, 'tool_calls')),
      slip,
      slip,
      answers(answer),
    ]).fetch
    const { outcome } = await cowork([asks('go')])
    expect(outcome).toMatchObject({ stoppedBy: 'done', steps: 2 })
  })

  it.each(slips)('does not end a subagent or a turn in a room (%s)', async (_, service, slip) => {
    selects(service)
    net.fetch = scripted([slip, answers(answer)]).fetch
    expect((await subagent(service)).output).toContain(answer)
    net.fetch = scripted([slip, answers('One.'), slip, answers('Two.')]).fetch
    expect(await room(service, 2)).toEqual([
      ['complete', 'One.'],
      ['complete', 'Two.'],
    ])
  })

  it('is told what was wrong with it, so it can write another', async () => {
    selects(ollama)
    const server = scripted([httpError(500, RAW), answers(answer)])
    net.fetch = server.fetch
    await new Chat().say('look it up')
    const [first, second] = server.sent
    expect(lastOf(first)).toBe('look it up')
    expect(lastOf(second)).toContain('look it up')
    expect(lastOf(second)).toContain('could not be read')
    expect(lastOf(second)).toContain('error parsing tool call')
    expect(second.messages).toHaveLength(first.messages.length)
  })

  it('is told both ends of a long complaint, and so is the user', async () => {
    selects(ollama)
    const long = `error parsing tool call: raw='{"text": "${'word\n'.repeat(2000)}', err=invalid character`
    const server = scripted([httpError(500, long)])
    net.fetch = server.fetch
    const chat = new Chat()
    await chat.say('look it up')
    for (const told of [lastOf(server.sent[1]), chat.error!.message]) {
      expect(told.length).toBeLessThan(700)
      expect(told).toMatch(/error parsing tool call.* … .*err=invalid character/)
    }
  })

  it('is told so after the results it was going on from', async () => {
    selects(ollama)
    const server = scripted([
      sends(calls('c1', 'look', '{"q":"x"}'), delta({}, 'tool_calls')),
      httpError(500, RAW),
      answers(answer),
      answers('And that.'),
    ])
    net.fetch = server.fetch
    const chat = new Chat()
    expect(await chat.say('look it up')).toBe(answer)
    const told = server.sent[2].messages
    expect(told.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user'])
    expect(lastOf(server.sent[2])).toContain('could not be read')
    // It was said once, to the model alone, and is no part of the chat.
    await chat.say('and that?')
    expect(JSON.stringify(server.sent[3].messages)).not.toContain('could not be read')
  })

  it('comes out right where the same request always fails the same way', async () => {
    selects(ollama)
    let heard = ''
    const server = scripted([answers(answer)], (sent) => {
      const same = heard === '' || heard === lastOf(sent)
      heard = lastOf(sent)
      return same ? httpError(500, RAW) : undefined
    })
    net.fetch = server.fetch
    expect(await new Chat().say('look it up')).toBe(answer)
    expect(server.sent).toHaveLength(2)
  })

  it('has only the whole one of two tool calls run', async () => {
    selects(studio)
    net.fetch = scripted([
      breaksOff({ code: 500, message: PEG }, calls('c1', 'look', '{"q": "x')),
      sends(calls('c2', 'look', '{"q":"y"}'), delta({}, 'tool_calls')),
      answers(answer),
    ]).fetch
    const chat = new Chat()
    expect(await chat.say('look it up')).toBe(answer)
    const looks = chat.messages.flatMap((m) =>
      (m.parts as { type: string; state?: string; input?: unknown }[]).filter(
        (p) => p.type === 'tool-look'
      )
    )
    expect(looks).toMatchObject([
      { state: 'output-error' },
      { state: 'output-available', input: { q: 'y' } },
    ])
  })

  it('goes on after the words that were there, without saying them again', async () => {
    selects(studio)
    const server = scripted([
      breaksOff({ code: 500, message: PEG }, says('Let me look that up. ')),
      sends(says('Let me look that up. '), calls('c1', 'look', '{"q":"x"}'), delta({}, 'tool_calls')),
      answers(answer),
    ])
    net.fetch = server.fetch
    const chat = new Chat()
    expect(await chat.say('look it up')).toBe(`Let me look that up. ${answer}`)
    expect(lastOf(server.sent[1])).toContain('could not be read')
  })

  it('is written without a tool call where none may be made', async () => {
    selects(groq)
    const server = scripted([refuses(failedAt('Tool choice is none, but model called a tool')), answers(answer)])
    net.fetch = server.fetch
    const chat = new Chat()
    chat.tools = {}
    expect(await chat.say('hi')).toBe(answer)
    expect(lastOf(server.sent[1])).toMatch(/without calling a tool/)
  })

  it('takes no tool away and turns nothing off', async () => {
    selects(groq)
    const server = scripted([
      refuses(failedAt(SCHEMA, 'I was thinking with some effort: {"temperature": 1, "reasoning"')),
      answers(answer),
    ])
    net.fetch = server.fetch
    const chat = new Chat()
    chat.tools = { look: offers(), other: offers() }
    expect(await chat.say('look it up')).toBe(answer)
    const [first, second] = server.sent
    expect(server.sent).toHaveLength(2)
    expect(second.tools).toEqual(first.tools)
    expect({ ...second, messages: [], at: 0, signal: null }).toEqual({
      ...first,
      messages: [],
      at: 0,
      signal: null,
    })
  })

  it('does not have the model stop thinking for good', async () => {
    const said = failedAt(SCHEMA, 'With some more thinking and effort: {"reasoning"')
    const server = scripted([refuses(said)])
    const rejected = vi.fn()
    const send = withReasoningRejectionRetry(server.fetch, rejected)
    const response = await send(`${groq.base_url}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: 'm', messages: [], reasoning_effort: 'high' }),
    })
    expect(await response.json()).toEqual(said)
    expect(server.sent).toHaveLength(1)
    expect(rejected).not.toHaveBeenCalled()
  })

  it('is given up on when it happens over and over, in words that say what to do', async () => {
    selects(ollama)
    const server = scripted([httpError(500, RAW)])
    net.fetch = server.fetch
    const chat = new Chat()
    await chat.say('look it up')
    expect(server.sent).toHaveLength(6)
    expect(chat.error?.message).toMatch(/could not read.*switch model/i)
    expect(chat.error?.message).toContain(RAW)
  })
})

describe('Gemini, which ends such a reply without a word', () => {
  beforeEach(() => selects(google))

  it.each(['MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL', 'MALFORMED_RESPONSE'])(
    'is asked again after %s',
    async (reason) => {
      const server = gemini.geminiServer([gemini.endsIn(reason), [gemini.says(answer)]])
      net.fetch = server.fetch
      const chat = new Chat()
      expect(await chat.say('look it up')).toBe(answer)
      expect(chat.error).toBeUndefined()
      expect(JSON.stringify(server.sent[1].contents)).toContain('could not be read')

      net.fetch = gemini.geminiServer([
        [gemini.calls('look')],
        gemini.endsIn(reason),
        [gemini.says(answer)],
      ]).fetch
      expect((await cowork([asks('go')])).outcome).toMatchObject({ stoppedBy: 'done', steps: 2 })
    }
  )

  it('has the calls run that were whole', async () => {
    const server = gemini.geminiServer([
      gemini.endsIn('MALFORMED_FUNCTION_CALL', gemini.calls('look')),
      [gemini.says(answer)],
    ])
    net.fetch = server.fetch
    expect(await new Chat().say('look it up')).toBe(answer)
    expect(server.sent).toHaveLength(2)
  })

  it('is told in plain words when it goes on like that', async () => {
    net.fetch = gemini.geminiServer([gemini.endsIn('MALFORMED_FUNCTION_CALL')]).fetch
    const chat = new Chat()
    await chat.say('look it up')
    expect(chat.error?.message).toMatch(/could not read.*MALFORMED_FUNCTION_CALL/is)
  })
})

describe('other ways to end a reply badly', () => {
  it('tries again when a server on this machine fails in the middle of one', async () => {
    selects(studio)
    const fails = breaksOff({ code: 500, message: 'Compute error.' }, thinks('Hm.'))
    net.fetch = scripted([fails, answers(answer)]).fetch
    const chat = new Chat()
    expect(await chat.say('hi')).toBe(answer)
    expect(chat.error).toBeUndefined()
  })

  it('goes on with one a gateway broke off with nothing but "error"', async () => {
    selects({ ...groq, provider: 'openrouter', base_url: 'https://openrouter.ai/api/v1' })
    net.fetch = scripted([
      sends(says('One, two, '), delta({ content: '' }, 'error')),
      answers('three.'),
    ]).fetch
    const chat = new Chat()
    expect(await chat.say('count')).toBe('One, two, three.')
    expect(chat.error).toBeUndefined()
  })

  it('tries again when the program that runs the model fell over', async () => {
    selects(ollama)
    const crash = httpError(
      500,
      'model runner has unexpectedly stopped, this may be due to resource limitations or an internal error, check ollama server logs for details'
    )
    const server = scripted([crash, answers(answer)])
    net.fetch = server.fetch
    const chat = new Chat()
    expect(await chat.say('hi')).toBe(answer)

    const broken = scripted(repeat(9, crash))
    net.fetch = broken.fetch
    await chat.say('and now?')
    expect(broken.sent).toHaveLength(3)
    expect(chat.error?.message).toContain('model runner has unexpectedly stopped')
  })
})

describe('Groq, which wants every tool that was ever called', () => {
  /** Refuses a conversation with a call of a tool that is not among those offered. */
  const strict = ({ messages, tools }: Sent) => {
    const offered = tools.map((t) => t.function.name)
    const missing = messages
      .flatMap((m) => m.tool_calls ?? [])
      .find((call) => !offered.includes(call.function.name))
    return missing
      ? refuses(
          failedAt(
            `tool call validation failed: attempted to call tool '${missing.function.name}' which was not in request.tools`
          )
        )
      : undefined
  }
  const called = [
    sends(calls('c1', 'look', '{"q":"x"}'), delta({}, 'tool_calls')),
    answers('Found.'),
    answers(answer),
  ]

  it.each([
    ['one of the tools was', { other: offers() }],
    ['all tools were', {}],
  ])('goes on with a chat after %s turned off', async (_, left) => {
    selects(groq)
    const server = scripted(called, strict)
    net.fetch = server.fetch
    const chat = new Chat()
    await chat.say('look it up')
    chat.tools = left as typeof chat.tools
    expect(await chat.say('and now?')).toBe(answer)
    expect(chat.error).toBeUndefined()
    expect(server.refused).toHaveLength(1)
    const stand = server.sent[server.sent.length - 1]
    expect(stand.tools.map((t) => t.function.name)).toEqual([...Object.keys(left), 'look'])
    expect(stand.choice).toBe(Object.keys(left).length > 0 ? 'auto' : 'none')
    // Known from now on.
    await chat.say('and that?')
    expect(server.refused).toHaveLength(1)
  })
})
