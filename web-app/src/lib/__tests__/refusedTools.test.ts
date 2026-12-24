/**
 * A hand-added model starts out marked as able to call tools, and many are not:
 * the model has no template for it, or its server was started without. Then a
 * plain "Hi!" was refused over tools nobody had asked for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  Chat,
  cowork,
  net,
  room,
  says as asks,
  selects,
  subagent,
  type Service,
} from '@/test/surfaces'
import { answers, calls, delta, httpError, refuses, scripted, sends } from '@/test/scriptedServer'
import type { Reply, Sent } from '@/test/scriptedServer'
import { toast } from 'sonner'
import { refusesTools } from '../model/refusedTools'

const own: Service = {
  provider: 'my-ollama',
  base_url: 'http://192.0.2.7:11434/v1',
  model: 'gemma3:4b',
}
const OLLAMA = 'registry.ollama.ai/library/gemma3:4b does not support tools'

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(toast.info).mockClear()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const over =
  (refusal: Reply) =>
  ({ tools }: Sent) =>
    tools.length > 0 ? refusal : undefined

describe('what a refusal of tools sounds like', () => {
  it.each([
    OLLAMA,
    '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set',
    'No endpoints found that support tool use. Try disabling "search". To learn more about provider routing, visit: https://openrouter.ai/docs',
    '`tool calling` is not supported with this model',
    'Tool use has not been enabled, because it is unsupported by the model',
    'tools param requires --jinja flag',
    'Function calling is not enabled for models/gemma-3-27b-it',
    "This model doesn't support tool use in streaming mode.",
    "Unsupported parameter: 'tools' is not supported with this model.",
    "litellm.UnsupportedParamsError: ollama does not support parameters: ['tool_choice', 'tools'], for model=x",
    'deepseek-reasoner does not support Function Calling',
  ])('%s', (message) => {
    expect(refusesTools(new Error(message))).toBe(true)
    expect(refusesTools(message)).toBe(true)
  })

  it.each([
    "Bedrock doesn't support tool_choice=none.",
    'This model does not support parallel tool calls',
    "Invalid 'tools': array too long. Expected an array with maximum length 128, but got an array with length 210 instead.",
    'Invalid schema for function look: array schema missing items',
    'This model does not support image input',
    "This model's maximum context length is 8192 tokens",
  ])('and not: %s', (message) => {
    expect(refusesTools(message)).toBe(false)
  })
})

describe('a server whose model takes no tools', () => {
  it.each<[string, Reply]>([
    ['Ollama', httpError(400, OLLAMA)],
    [
      'vLLM',
      refuses({
        object: 'error',
        message: '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set',
        type: 'BadRequestError',
        param: null,
        code: 400,
      }),
    ],
    ['OpenRouter', httpError(404, 'No endpoints found that support tool use.')],
  ])('answers a chat without them (%s)', async (_, refusal) => {
    selects(own)
    const server = scripted([answers('one'), answers('two')], over(refusal))
    net.fetch = server.fetch
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('one')
    expect(chat.error).toBeUndefined()
    expect(chat.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(await chat.say('more')).toBe('two')
    expect(server.refused).toHaveLength(1)
    expect(toast.info).toHaveBeenCalledTimes(1)
    expect(vi.mocked(toast.info).mock.calls[0][0]).toContain('gemma3:4b')
  })

  it('is offered them again after a while: it may have been started anew', async () => {
    selects(own)
    let taken = false
    const server = scripted([answers('fine')], ({ tools }) =>
      tools.length > 0 && !taken ? httpError(400, OLLAMA) : undefined
    )
    net.fetch = server.fetch
    const chat = new Chat()
    await chat.say('hi')
    taken = true
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    await chat.say('more')
    expect(server.sent.at(-1)?.tools).toHaveLength(1)
  })

  it('lets a room speak without them, and says so to its speakers', async () => {
    selects(own)
    const server = scripted(
      ['I think so.', 'I doubt it.', 'It may be.', 'Agreed.'].map(answers),
      over(httpError(400, OLLAMA))
    )
    net.fetch = server.fetch
    expect(await room(own)).toEqual([
      ['complete', 'I think so.'],
      ['complete', 'I doubt it.'],
      ['complete', 'It may be.'],
      ['complete', 'Agreed.'],
    ])
    expect(server.refused).toHaveLength(1)
    expect(server.sent[1].messages[0].content).toContain('You have no tools in this discussion')
  })

  it('ends a Cowork run with the reason, not with work it only told of', async () => {
    selects(own)
    // A chat with the same model has found out already.
    const server = scripted([answers('All done!')], over(httpError(400, OLLAMA)))
    net.fetch = server.fetch
    await new Chat().say('hi')
    const { outcome } = await cowork([asks('tidy up')])
    expect(outcome.stoppedBy).toBe('error')
    expect(outcome.errorText).toContain('Pick a tool-calling model')
    expect(outcome.errorText).toContain(OLLAMA)
  })
})

describe('a subagent on such a model', () => {
  it('tells the agent that sent it why it cannot do the work', async () => {
    selects(own)
    const server = scripted([], over(httpError(400, OLLAMA)))
    net.fetch = server.fetch
    const report = await subagent(own)
    expect(report.isError).toBe(true)
    expect(report.output).toContain("gemma3:4b can’t call tools")
    expect(report.output).toContain(OLLAMA)
  })
})

describe('a server that takes tools', () => {
  it('keeps them when a reply only talks of missing tools', async () => {
    selects(own)
    const server = scripted([
      sends(calls('c1', 'look', '{"q":"x"}'), delta({}, 'tool_calls')),
      answers('This printer does not support tools.'),
      answers('two'),
    ])
    net.fetch = server.fetch
    const chat = new Chat()
    await chat.say('hi')
    await chat.say('more')
    expect(server.sent.map((r) => r.tools.length)).toEqual([1, 1, 1])
  })
})
