import { vi } from 'vitest'
import { wrapLanguageModel, type LanguageModel } from 'ai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { createCustomFetch } from '@/lib/model/customFetch'
import { endsWithoutAWord } from '@/lib/model/unendedReplies'

/**
 * An OpenAI-compatible server that answers from a script.
 *
 * Nothing is mocked between the socket and the caller: the model is the AI
 * SDK's own and the fetch is the wrapper every provider request goes through.
 * The failures these tests pin live in the seams between those two.
 */

export type Reply = (sent: Sent) => Response | Promise<Response>

/** One `chat.completion.chunk`. */
export const delta = (d: Record<string, unknown>, finish: string | null = null) => ({
  id: 'r',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'm',
  choices: [{ index: 0, delta: d, finish_reason: finish }],
})

export const says = (content: string) => delta({ role: 'assistant', content })
export const thinks = (reasoning_content: string) =>
  delta({ role: 'assistant', reasoning_content })
/** A piece of a tool call; the first piece names it. */
export const calls = (id: string | null, name: string | null, args: string, index = 0) =>
  delta({
    tool_calls: [
      {
        index,
        ...(id ? { id, type: 'function' } : {}),
        function: { ...(name ? { name } : {}), arguments: args },
      },
    ],
  })

/** What the server says a reply came to, after the last piece of it. */
export const used = (completion_tokens: number, prompt_tokens = 10) => ({
  ...delta({}),
  choices: [],
  usage: { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens },
})

const headers = { 'content-type': 'text/event-stream' }

const sse = (events: unknown[]): string =>
  events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')

/** The connection stays up to the end of `events`, then closes. */
export const sends =
  (...events: unknown[]): Reply =>
  () =>
    new Response(sse(events), { headers })

/** A reply that arrives whole. */
export const answers =
  (text: string): Reply =>
  () =>
    new Response(sse([says(text), delta({}, 'stop')]) + 'data: [DONE]\n\n', {
      headers,
    })

/** A connection cut after `events`, worded as the desktop transport words it. */
export const drops =
  (
    events: unknown[],
    message = 'llm-host:443 failed (resolved 203.0.113.7 [public]; selected 203.0.113.7): error decoding response body'
  ): Reply =>
  () => {
    const encoder = new TextEncoder()
    const left = [...events]
    return new Response(
      new ReadableStream<Uint8Array>({
        // One at a time: an error throws away whatever nobody has read yet, so
        // events sent in a burst with it would never have arrived.
        async pull(c) {
          await new Promise((read) => setTimeout(read, 20))
          if (left.length === 0) return c.error(new Error(message))
          c.enqueue(encoder.encode(sse(left.splice(0, 1))))
        },
      }),
      { headers }
    )
  }

/** The transport could not reach the server at all. */
export const unreachable =
  (
    message = 'llm-host:443 could not connect (resolved 203.0.113.7 [public]; selected 203.0.113.7): error sending request for url (https://llm-host/v1/chat/completions)'
  ): Reply =>
  () => {
    throw new Error(message)
  }

export const httpError =
  (status: number, message: string, extra: Record<string, string> = {}): Reply =>
  () =>
    new Response(JSON.stringify({ error: { message } }), {
      status,
      headers: { 'content-type': 'application/json', ...extra },
    })

/** A refusal in a shape of the server's own, which the SDK reads as "Bad Request". */
export const refuses =
  (body: unknown): Reply =>
  () =>
    new Response(JSON.stringify(body), { status: 400, statusText: 'Bad Request' })

/** A whole, non-streamed reply; `length` for one that ran out of room. */
export const completes =
  (
    text: string,
    finish: 'stop' | 'length' = 'stop',
    thought?: string,
    { usage }: Partial<ReturnType<typeof used>> = {}
  ): Reply =>
  () =>
    new Response(
      JSON.stringify({
        id: 'r',
        object: 'chat.completion',
        created: 1,
        model: 'm',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: text, reasoning_content: thought },
            finish_reason: finish,
          },
        ],
        usage,
      }),
      { headers: { 'content-type': 'application/json' } }
    )

/** What a model says to itself, never quite in the same order, when it finds no way out. */
export const circlingThought = (at: number): string =>
  `No, reading ${(at * 7) % 31} is not it, the line says uga, so I will put out number ${(at * at) % 29}. `

/** A model that says `events` and then thinks in circles until the request is stopped. */
export const circles =
  (...events: unknown[]): Reply =>
  ({ signal }) => {
    const encoder = new TextEncoder()
    let at = 0
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          signal?.addEventListener('abort', () => c.error(signal.reason), { once: true })
          c.enqueue(encoder.encode(sse(events)))
        },
        async pull(c) {
          await new Promise((read) => setTimeout(read, 1))
          const more = Array.from({ length: 50 }, () => thinks(circlingThought(at++)))
          if (!signal?.aborted) c.enqueue(encoder.encode(sse(more)))
        },
      }),
      { headers }
    )
  }

/** The same reply from a server that takes `ms` to come up with it. */
export const slowly =
  (ms: number, reply: Reply): Reply =>
  async (sent) => {
    await new Promise((done) => setTimeout(done, ms))
    return reply(sent)
  }

/** llama.cpp working through a long prompt: how far it is, once a minute, then `events`. */
export const readsPromptFor =
  (minutes: number, ...events: unknown[]): Reply =>
  () => {
    const encoder = new TextEncoder()
    let processed = 0
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(c) {
          if (processed === minutes) {
            c.enqueue(encoder.encode(sse(events)))
            return c.close()
          }
          await new Promise((read) => setTimeout(read, 60_000))
          processed++
          const progress = {
            ...delta({ role: 'assistant', content: null }),
            prompt_progress: { total: minutes, processed, cache: 0, time_ms: 0 },
          }
          c.enqueue(encoder.encode(sse([progress])))
        },
      }),
      { headers }
    )
  }

/** A request for a summary: of a transcript, or in the conversation it is about. */
export const asksForSummary = (sent: Sent): boolean =>
  /Summarize this earlier part|is about to be replaced by what you write now/.test(
    JSON.stringify(sent.messages.at(-1) ?? '')
  )

/** A summary, in the way in which it was asked for. */
export const sumsUp =
  (text: string): Reply =>
  (sent) =>
    (sent.stream ? answers(`<summary>${text.padEnd(100, '.')}</summary>`) : completes(text))(sent)

/** What a request gives the model to read, as these servers count it. */
export const sizeOf = (sent: Sent): number =>
  Math.ceil(JSON.stringify([sent.messages, sent.tools]).length / 3.5)

/** The same reply from a server that has room for `tokens`, and by default says so as llama-server does. */
export const within =
  (tokens: number, reply: Reply, refusal?: Reply): Reply =>
  (sent) => {
    const size = sizeOf(sent)
    if (size <= tokens) return reply(sent)
    const refuses =
      refusal ??
      httpError(
        400,
        `request (${size} tokens) exceeds the available context size (${tokens} tokens), try increasing it`
      )
    return refuses(sent)
  }

/**
 * A model that says `text`, and then makes `call`, on a server with a window of
 * `tokens`, of which all it shows is that a reply ends where the window does.
 */
export const fills =
  (tokens: number, text: string, call?: unknown): Reply =>
  within(tokens, (sent) => {
    const read = sizeOf(sent)
    const room = Math.min(sent.limit ?? Infinity, tokens - read)
    const said = text.slice(0, room * 4)
    const whole = said === text
    return sends(
      ...(said ? [says(said)] : []),
      ...(whole && call ? [call] : []),
      delta({}, whole ? (call ? 'tool_calls' : 'stop') : 'length'),
      used(whole ? Math.ceil(text.length / 4) : room, read)
    )(sent)
  })

/**
 * A server that ends a reply after 1,024 tokens, at `begun`, unless the request
 * says how long it may be: `whole` is what it answers then.
 */
export const brief =
  (begun: unknown[], whole: Reply): Reply =>
  (sent) =>
    (sent.limit === undefined
      ? sends(...begun, delta({}, 'length'), used(1024))
      : whole)(sent)

/** So many tokens of thought, none like another. */
export const thoughtsOf = (tokens: number): string =>
  Array.from({ length: tokens }, (_, i) => `${i.toString(36).padStart(3, '0')} `).join('')

/**
 * A model that thinks for `tokens` before it says `text`, on a server that counts
 * both toward the limit of the request, as nearly all do.
 */
export const ponders =
  (tokens: number, text: string): Reply =>
  (sent) => {
    const room = (sent.limit ?? Infinity) * 4
    const said = text.slice(0, Math.max(0, room - tokens * 4))
    return sends(
      thinks(thoughtsOf(Math.min(tokens, room / 4))),
      ...(said ? [says(said)] : []),
      delta({}, said === text ? 'stop' : 'length')
    )(sent)
  }

export const repeat = (n: number, reply: Reply): Reply[] =>
  Array.from({ length: n }, () => reply)

export type Sent = {
  at: number
  model: string
  messages: {
    role: string
    content: unknown
    reasoning_content?: string
    tool_calls?: { id: string; function: { name: string } }[]
  }[]
  tools: { function: { name: string; description?: string; parameters?: unknown } }[]
  /** Its `tool_choice`. */
  choice: unknown
  /** The most the reply may run to, when the request said. */
  limit: number | undefined
  /** Whether the reply was asked for piece by piece. */
  stream: boolean
  signal: AbortSignal | null | undefined
}

/** What a real fetch does when it is called off before the answer is there. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return work
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      const off = () => reject(signal.reason)
      if (signal.aborted) off()
      else signal.addEventListener('abort', off, { once: true })
    }),
  ])
}

/**
 * A fetch that gives `replies` in order and then the last one for ever. What
 * `objection` turns away is in `refused` and uses no reply up.
 */
export function scripted(replies: Reply[], objection?: (sent: Sent) => Reply | undefined) {
  const sent: Sent[] = []
  const refused: Sent[] = []
  const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Partial<Sent> & {
      max_tokens?: number
      tool_choice?: unknown
    }
    const request: Sent = {
      at: Date.now(),
      model: body.model ?? '',
      messages: body.messages ?? [],
      tools: body.tools ?? [],
      choice: body.tool_choice,
      limit: body.max_tokens,
      stream: body.stream === true,
      signal: init?.signal,
    }
    const turnedAway = objection?.(request)
    const reply =
      turnedAway ?? replies[Math.min(sent.length - refused.length, replies.length - 1)]
    sent.push(request)
    if (turnedAway) refused.push(request)
    return unlessAborted(Promise.resolve(reply(request)), init?.signal)
  }) as unknown as typeof globalThis.fetch
  return { fetch, sent, refused }
}

/** A model over such a server. */
export function serverOf(
  replies: Reply[],
  objection?: Parameters<typeof scripted>[1]
): { model: LanguageModel; sent: Sent[] } {
  const { fetch, sent } = scripted(replies, objection)
  const provider = createOpenAICompatible({
    name: 'test',
    baseURL: 'https://llm-host/v1',
    fetch: createCustomFetch(fetch, {}, false, undefined, true),
  })
  const model = wrapLanguageModel({ model: provider('m'), middleware: endsWithoutAWord() })
  return { model, sent }
}

/** Runs `work` on fake timers until it settles, so waits cost no real time. */
export async function settled<T>(work: Promise<T>): Promise<T> {
  let done = false
  const tracked = work.finally(() => {
    done = true
  })
  tracked.catch(() => {})
  while (!done) await vi.advanceTimersByTimeAsync(250)
  return tracked
}
