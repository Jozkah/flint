import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LanguageModel, UIMessage } from 'ai'
import { streamText } from 'ai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { createCustomFetch } from '@/lib/model/customFetch'
import { runTurn, type ToolOutcome } from '../coworkRunner'
import { streamCutOff } from '../streamFinish'

/**
 * A run against a server that falters and comes back.
 *
 * Nothing here is mocked between the socket and the run loop: the model is the
 * AI SDK's own OpenAI-compatible one and the fetch is the wrapper every
 * provider request goes through, because the failures this pins lived in the
 * seams between those -- the SDK reports a failed request as an `error` chunk,
 * never as a throw, and it retries only its own error type.
 */

type Reply = () => Response | Promise<Response>

const sse = (events: unknown[]): string =>
  events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')

const delta = (d: Record<string, unknown>, finish: string | null = null) => ({
  id: 'r',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'm',
  choices: [{ index: 0, delta: d, finish_reason: finish }],
})

const headers = { 'content-type': 'text/event-stream' }

/** A reply that arrives whole. */
const answers =
  (text: string): Reply =>
  () =>
    new Response(
      sse([delta({ role: 'assistant', content: text }), delta({}, 'stop')]) +
        'data: [DONE]\n\n',
      { headers }
    )

/** A reply whose connection is cut after `events`, as the transport reports it. */
const drops =
  (events: unknown[], message = 'llm-host:443 failed: error decoding response body'): Reply =>
  () => {
    const bytes = new TextEncoder().encode(sse(events))
    let sent = false
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (!sent) {
            sent = true
            c.enqueue(bytes)
            return
          }
          c.error(new Error(message))
        },
      }),
      { headers }
    )
  }

/** The transport could not reach the server at all. */
const unreachable =
  (message: string): Reply =>
  () => {
    throw new Error(message)
  }

const httpError =
  (status: number, message: string, extra: Record<string, string> = {}): Reply =>
  () =>
    new Response(JSON.stringify({ error: { message } }), {
      status,
      headers: { 'content-type': 'application/json', ...extra },
    })

function modelOf(replies: Reply[]): { model: LanguageModel; calls: () => number } {
  let n = 0
  const base = vi.fn(async () => {
    const reply = replies[Math.min(n, replies.length - 1)]
    n++
    return reply()
  })
  const provider = createOpenAICompatible({
    name: 'test',
    baseURL: 'https://llm-host/v1',
    fetch: createCustomFetch(base as unknown as typeof fetch, {}),
  })
  return { model: provider('m'), calls: () => n }
}

const user = (text: string): UIMessage =>
  ({ id: 'u1', role: 'user', parts: [{ type: 'text', text }] }) as UIMessage

function run(
  model: LanguageModel,
  over: Partial<Parameters<typeof runTurn>[0]['deps']> = {}
) {
  let id = 0
  return runTurn({
    messages: [user('do the thing')],
    signal: new AbortController().signal,
    deps: {
      sendStep: async (_msgs, signal) =>
        streamText({
          model,
          prompt: 'x',
          abortSignal: signal,
        }).toUIMessageStream({
          messageMetadata: ({ part }) =>
            part.type === 'finish'
              ? { streamCutOff: streamCutOff(part), finishReason: part.finishReason }
              : undefined,
          onError: (e) => (e instanceof Error ? e.message : String(e)),
        }),
      dispatch: async (): Promise<ToolOutcome> => ({ output: 'ok' }),
      sink: {
        onText: () => {},
        onToolStart: () => {},
        onToolArgsDelta: () => {},
        onToolCall: () => {},
      },
      onStep: () => {},
      nextMessageId: () => `m${id++}`,
      ...over,
    },
  })
}

/** Let every backoff elapse without waiting for it. */
async function settled<T>(work: Promise<T>): Promise<T> {
  let done = false
  const tracked = work.finally(() => {
    done = true
  })
  while (!done) await vi.advanceTimersByTimeAsync(500)
  return tracked
}

const lastText = (messages: UIMessage[]) =>
  (messages.at(-1)?.parts.at(-1) as { text?: string } | undefined)?.text

describe('a run whose server falters and comes back', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('goes on after one request that never reached the server', async () => {
    const m = modelOf([
      unreachable('llm-host:443 could not connect: error sending request'),
      answers('all done'),
    ])
    const out = await settled(run(m.model))
    expect(out).toMatchObject({ stoppedBy: 'done' })
    expect(lastText(out.messages)).toBe('all done')
  })

  it('goes on after a refused connection: a server that is restarting', async () => {
    const m = modelOf([
      unreachable(
        '127.0.0.1:8000 could not connect: tcp connect error: No connection could be made because the target machine actively refused it. (os error 10061)'
      ),
      answers('back up'),
    ])
    const out = await settled(run(m.model))
    expect(out).toMatchObject({ stoppedBy: 'done' })
  })

  it('goes on after the connection drops while the model is still thinking', async () => {
    const m = modelOf([
      drops([delta({ role: 'assistant', reasoning_content: 'let me see' })]),
      answers('all done'),
    ])
    const out = await settled(run(m.model))
    expect(out).toMatchObject({ stoppedBy: 'done' })
  })

  it('outlasts a server that answers 503 for half a minute', async () => {
    const m = modelOf([
      ...Array.from({ length: 6 }, () => httpError(503, 'Service Unavailable')),
      answers('all done'),
    ])
    const out = await settled(run(m.model))
    expect(out).toMatchObject({ stoppedBy: 'done' })
  })

  it('compacts and goes on when the server refuses the request for its length', async () => {
    const m = modelOf([
      httpError(
        400,
        "This model's maximum context length is 262144 tokens. However, you requested 22000 output tokens and your prompt contains at least 240145 input tokens"
      ),
      answers('all done'),
    ])
    const compact = vi.fn(async (msgs: UIMessage[], why: string) =>
      why === 'context-error' ? msgs.slice(-1) : null
    )
    const out = await settled(run(m.model, { compact }))
    expect(compact.mock.calls.map((c) => c[1])).toContain('context-error')
    expect(out).toMatchObject({ stoppedBy: 'done' })
  })
})
