
/**
 * How a stopped reply is resumed.
 *
 * - `prefill`: the partial reply goes last as an assistant message and the
 *   engine carries on from it (MLX does this by itself).
 * - `prefill-flag`: the same, for llama.cpp and OpenAI-compatible servers (vLLM,
 *   LiteLLM, gateways). They want `continue_final_message` and
 *   `add_generation_prompt: false` in the body; without it llama.cpp says the
 *   whole prefill again before it goes on, and the others start a new turn and
 *   write the answer again.
 * - `user-turn`: providers that cannot prefill (OpenAI itself, Anthropic's
 *   newer models, Google, hosted gateways) are asked in words to carry on.
 */
export type ContinuationStrategy = 'prefill' | 'prefill-flag' | 'user-turn'

/** Enough of the end of a reply to find the place again. */
const LAST_WORDS = 120

/**
 * Asks for the rest of a reply that got as far as `partial`. The place is
 * quoted: a small model that is only told to go on tends to start over.
 */
export function continuePrompt(partial: string): string {
  const text = partial.trimEnd()
  if (!text) return 'Continue exactly where you left off, without repeating anything.'
  const end = text.slice(-LAST_WORDS)
  const words = end === text ? end : end.replace(/^\S{0,20}\s+/, '')
  return (
    'Your last message was cut off. It ended with these words:\n\n' +
    `${words}\n\n` +
    'Write only what comes after them. Do not start over and do not repeat any of it.'
  )
}

/** Predefined entries that are really gateways to a server the user runs. */
const GATEWAY_PROVIDERS = new Set(['litellm', 'ollama', 'llmman'])
/** Hosted services with a fixed endpoint: none of them takes the prefill flag. */
const HOSTED_PROVIDERS = new Set([
  'anthropic', 'azure', 'bedrock', 'cerebras', 'cohere', 'deepseek', 'fireworks',
  'gemini', 'google', 'groq', 'huggingface', 'minimax', 'mistral', 'moonshot',
  'nvidia', 'ollama-cloud', 'openrouter', 'perplexity', 'poe', 'qwen',
  'sambanova', 'together', 'xai', 'zai',
])

/**
 * Not api.openai.com. Kept here, not imported from the provider tables, so this
 * stays usable from the model factory without a cycle.
 */
function isCustomOpenAIHost(baseUrl: string | undefined): boolean {
  const raw = baseUrl?.trim()
  if (!raw) return false
  try {
    const host = new URL(raw).hostname.toLowerCase()
    return host !== 'api.openai.com' && !host.endsWith('.openai.com')
  } catch {
    return false
  }
}

export function continuationStrategy(
  provider:
    | (Pick<ProviderObject, 'provider'> &
        Partial<Pick<ProviderObject, 'api_type' | 'base_url'>>)
    | undefined
): ContinuationStrategy {
  if (!provider) return 'prefill'
  const name = provider.provider.toLowerCase()
  if (name === 'mlx') return 'prefill'
  if (name === 'llamacpp') return 'prefill-flag'
  if (provider.api_type === 'anthropic' || name === 'anthropic') return 'user-turn'
  if (name === 'openai') {
    return isCustomOpenAIHost(provider.base_url) ? 'prefill-flag' : 'user-turn'
  }
  if (GATEWAY_PROVIDERS.has(name)) return 'prefill-flag'
  if (HOSTED_PROVIDERS.has(name)) return 'user-turn'
  return 'prefill-flag'
}

type ModelMessage = { role: string; content: unknown }

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((p) => (p?.type === 'text' ? (p.text ?? '') : '')).join('')
}

/** The messages that resume a reply, by strategy. */
export function buildContinuationMessages<M extends ModelMessage>(
  base: M[],
  partial: M,
  strategy: ContinuationStrategy
): M[] {
  if (strategy !== 'user-turn') return [...base, partial]
  return [
    ...base,
    partial,
    {
      role: 'user',
      content: [{ type: 'text', text: continuePrompt(textOf(partial.content)) }],
    } as unknown as M,
  ]
}

/**
 * The text to put between a partial reply and what resumes it. A prefill
 * resumes mid-word, so nothing is added. A user-turn resume starts fresh: a
 * space unless one side already has whitespace or the new text starts with
 * punctuation that closes the sentence.
 */
export function continuationJoin(partial: string, next: string): string {
  if (!partial || !next) return ''
  if (/\s$/.test(partial) || /^\s/.test(next)) return ''
  if (/^[.,;:!?)\]}%]/.test(next)) return ''
  return ' '
}

/** Characters this few are said twice by chance. */
const LEAST_REPEAT = 12
const LETTER = /[\p{L}\p{N}]/u
/** From here on, two replies that begin alike are the same one started over. */
const LEAST_RESTART = 24
/** How far back the words a model says again are looked for. */
const NEARBY = 400

/**
 * What the rest of a reply adds to the text `before` it, as it comes in.
 *
 * Asked to go on in a `newTurn`, a model may first say its last words again, or
 * start over from the top; an engine may hand back the prefill it was given. The
 * reader has all of that already, so it is held back until the reply gets past
 * it. A second version that turns out different is shown whole, on its own.
 */
export function withoutRepeats(before: string, newTurn: boolean) {
  const start = before.trim()
  const end = before.trimEnd()
  const nearby = end.slice(-NEARBY)
  const spaced = end !== before
  let held = ''
  let settled = false

  /**
   * Whether the last `n` characters, which `said` begins with, are a repeat.
   * Nobody but a model finding its place says even the last word twice.
   */
  const isRepeat = (said: string, n: number): boolean =>
    n >= LEAST_REPEAT ||
    (!spaced &&
      /[\p{L}\p{N}]{2}/u.test(said.slice(0, n)) &&
      !LETTER.test(nearby[nearby.length - n - 1] ?? '') &&
      !LETTER.test(said[n] ?? ''))

  /** How much of the start of `said` the reader has already. */
  const repeated = (said: string): number => {
    const whole = start.length
    if (said.startsWith(start) && (newTurn || whole >= LEAST_REPEAT)) return whole
    // An engine that goes on by itself never looks for its place.
    for (let n = newTurn ? Math.min(nearby.length, said.length) : 0; n > 0; n--) {
      if (nearby.endsWith(said.slice(0, n)) && isRepeat(said, n)) return n
    }
    return 0
  }

  /** What is new in `held`, or null while there is nothing to tell by. */
  const fresh = (): string | null => {
    const said = held.trimStart()
    const known = repeated(said)
    if (known) {
      const more = said.slice(known)
      return spaced ? more.trimStart() || null : more
    }
    if (!newTurn) return held
    if (said.length >= LEAST_RESTART) {
      if (start.startsWith(said)) return null
      if (start.startsWith(said.slice(0, LEAST_RESTART))) return `\n\n${said}`
    }
    return continuationJoin(before, held) + held
  }

  return {
    /** What to show now that `piece` has come in. */
    take(piece: string): string {
      if (settled) return piece
      held += piece
      const said = held.trimStart()
      if (start.startsWith(said) || (newTurn && nearby.includes(said))) return ''
      const shown = fresh()
      settled = shown !== null
      return shown ?? ''
    },
    /** What was held back and turned out to be new, now that the text is over. */
    end(): string {
      if (settled || !held) return ''
      settled = true
      return fresh() ?? ''
    },
  }
}

/**
 * Wraps `inner` so a request whose last message is an assistant prefill asks
 * the server to continue it instead of opening a new turn.
 */
export function withContinueFinalMessage(
  inner: typeof globalThis.fetch
): typeof globalThis.fetch {
  return async (input, init) => {
    if ((init?.method === 'POST' || !init?.method) && typeof init?.body === 'string') {
      try {
        const body = JSON.parse(init.body) as {
          messages?: Array<{ role?: string }>
        }
        const last = body.messages?.[body.messages.length - 1]
        if (last?.role === 'assistant') {
          init = {
            ...init,
            body: JSON.stringify({
              ...body,
              continue_final_message: true,
              add_generation_prompt: false,
            }),
          }
        }
      } catch {
        // non-JSON body: send as it is
      }
    }
    return inner(input, init)
  }
}
