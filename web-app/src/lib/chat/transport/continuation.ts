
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

/** Scripts written without spaces between the words, and their punctuation. */
const UNSPACED =
  '\\u0e00-\\u0eff\\u1000-\\u109f\\u1780-\\u17ff\\u3000-\\u30ff\\u3400-\\u4dbf' +
  '\\u4e00-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef\\u{20000}-\\u{3ffff}'
const unspaced = new RegExp(`[${UNSPACED}]`, 'u')
const IN_WORD = `(?:(?![${UNSPACED}])[\\p{L}\\p{M}\\p{N}_'’])`
/** Letters in a row, from here on, are a key or an address and not a word. */
const LONGEST_WORD = 40
/** The word a text ends in. The marks inside a number are part of it. */
const lastWord = new RegExp(`(?:${IN_WORD}*\\d[.,](?=\\d))*${IN_WORD}+$`, 'u')
/** A line with nothing on it but what begins a list item, a heading or a row. */
const BEGUN_LINE = /^[\s\d\-*+>|#_`.:[\])]*$/

/** Marks that open something belong to the word after them. */
const OPENING = '([{"\'“‘*_~`$'

/**
 * How far `text` is whole: up to the word it ends in, which may be half of one,
 * or up to the line that has only begun with the mark of its kind.
 */
export function wholeLength(text: string): number {
  const tail = text.slice(-LONGEST_WORD)
  const at = tail.search(lastWord)
  if (at === 0 && tail.length === LONGEST_WORD) return text.length
  let word = at < 0 ? text.length : text.length - tail.length + at
  let mark = word
  while (mark > 0 && OPENING.includes(text[mark - 1])) mark--
  if (mark === 0 || /\s/.test(text[mark - 1])) word = mark
  const line = text.lastIndexOf('\n', word - 1) + 1
  const begun = word - line <= LONGEST_WORD && BEGUN_LINE.test(text.slice(line, word))
  return begun ? line : word
}

/**
 * `partial` without its last word: nothing tells whether that is a whole one. A
 * model that is asked in words to go on starts with a whole word, and rather
 * with a whole line than after the mark that begins it. So it is asked from
 * before those and says them again. See `withoutRepeats`.
 */
export function wholeWords(partial: string): string {
  const whole = partial.slice(0, wholeLength(partial))
  return whole.trim() ? whole : partial
}

/**
 * Asks for the rest of a reply that got as far as `partial`. The place is
 * quoted: a small model that is only told to go on tends to start over. The
 * tool calls are named: asked for the words alone, a model ends its turn after
 * them, and what it was about to do is never done.
 */
export function continuePrompt(partial: string): string {
  const text = partial.trimEnd()
  if (!text) return 'Continue exactly where you left off, without repeating anything.'
  const end = text.slice(-LAST_WORDS)
  const words = end === text ? end : end.replace(/^\S{0,20}\s+/, '')
  return (
    'Your last message was cut off. It ended with these words:\n\n' +
    `${words}\n\n` +
    'Go on right after them, without starting over or repeating any of it: write the rest ' +
    'of the message, then make the tool calls it was leading up to, if any.'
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

const withWholeWords = (content: unknown): unknown => {
  if (typeof content === 'string') return wholeWords(content)
  if (!Array.isArray(content)) return content
  const last = content[content.length - 1]
  if (last?.type !== 'text') return content
  return [...content.slice(0, -1), { ...last, text: wholeWords(last.text ?? '') }]
}

/** The messages that resume a reply, by strategy. */
export function buildContinuationMessages<M extends ModelMessage>(
  base: M[],
  partial: M,
  strategy: ContinuationStrategy
): M[] {
  if (strategy !== 'user-turn') return [...base, partial]
  const content = withWholeWords(partial.content)
  return [
    ...base,
    { ...partial, content },
    {
      role: 'user',
      content: [{ type: 'text', text: continuePrompt(textOf(content)) }],
    } as unknown as M,
  ]
}

/** What the next word follows at once: a bracket or a mark that opens, a hyphen. */
const OPENS = /(?:[([{]|(?:^|[\s([{])["'“‘*_~`$]+|[\p{L}\p{N}][-/])$/u
/** A dot that may stand inside a name or a number: `hv.cpp`, `fs.readFile`, 3.14. */
const DOT = /[\p{L}\p{N}_)\]]\.$/u
/** One that ends something all the same: a number in a list, "e.g.", "etc.". */
const LAST_DOT = /(?:(?:^|\n)[ \t]*\d+|\p{L}\.\s?\p{L}|\b(?:etc|vs|usw|bzw))\.$/iu

/**
 * The text to put between a partial reply and what resumes it. A prefill
 * resumes mid-word, so nothing is added. A user-turn resume starts fresh: a
 * space unless one side already has whitespace or is in a script that has none,
 * or the new text belongs to the last mark, goes on inside a name or a number,
 * or starts with punctuation that closes the sentence.
 */
export function continuationJoin(partial: string, next: string): string {
  if (!partial || !next) return ''
  if (/\s$/.test(partial) || /^\s/.test(next)) return ''
  if (OPENS.test(partial.slice(-8))) return ''
  const end = partial.slice(-40)
  if (/^[\p{Ll}\p{N}_]/u.test(next) && DOT.test(end) && !LAST_DOT.test(end)) return ''
  if (unspaced.test(partial.slice(-1)) || unspaced.test(next[0])) return ''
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
 *
 * `midWord`: a word had begun right after `before` and was not shown.
 */
export function withoutRepeats(before: string, newTurn: boolean, midWord = false) {
  const all = before.trim()
  const end = before.trimEnd()
  // The next word goes where `before` ends, or on a line of its own.
  const ready = midWord || end !== before
  const newLine = before.slice(end.length).includes('\n')
  // Where the model was told the reply ended, and what it is to say again: a
  // word that may turn out to be a longer one.
  const told = newTurn ? wholeWords(before) : before
  const again = end.slice(told.length).trimStart()
  const start = told.trim()
  const nearby = told.trimEnd().slice(-NEARBY)
  let held = ''
  let settled = false

  /**
   * Whether the last `n` characters of `nearby`, which `said` begins with, are a
   * repeat. Nobody but a model finding its place says even the last word twice.
   */
  const isRepeat = (said: string, n: number): boolean => {
    const whole = !LETTER.test(said[n] ?? '')
    if (n >= LEAST_REPEAT) return whole || !again
    return (
      !newLine &&
      whole &&
      /[\p{L}\p{N}]{2}/u.test(said.slice(0, n)) &&
      !LETTER.test(nearby[nearby.length - n - 1] ?? '')
    )
  }

  /** How much of the start of `said` the reader has already. */
  const repeated = (said: string): number => {
    let n = start.length
    const over =
      said.startsWith(start) &&
      (newTurn ? !again || !LETTER.test(said[n] ?? '') : n >= LEAST_REPEAT)
    if (!over) {
      // An engine that goes on by itself never looks for its place.
      n = newTurn ? Math.min(nearby.length, said.length) : 0
      while (n > 0 && !(nearby.endsWith(said.slice(0, n)) && isRepeat(said, n))) n--
    }
    const next = said.slice(n)
    const gap = next.length - next.trimStart().length
    return again && next.startsWith(again, gap) ? n + gap + again.length : n
  }

  /** What is new in `held`, or null while there is nothing to tell by. */
  const fresh = (): string | null => {
    const said = held.trimStart()
    const known = repeated(said)
    if (known) {
      const more = said.slice(known)
      return ready ? more.trimStart() || null : more
    }
    if (!newTurn) return held
    if (said.length >= LEAST_RESTART) {
      if (all.startsWith(said)) return null
      if (startsOver(all, said)) return `\n\n${said}`
    }
    if (ready) return newLine ? held.replace(/^[^\S\n]*\n/, '') : said
    const join = continuationJoin(before, held)
    // Asked for a line, it wrote another one than the one that had begun.
    return (join && again && told.endsWith('\n') ? '\n' : join) + held
  }

  return {
    /** What to show now that `piece` has come in. */
    take(piece: string): string {
      if (settled) return piece
      held += piece
      const said = held.trimStart()
      if (all.startsWith(said) || (newTurn && end.slice(-NEARBY).includes(said))) return ''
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

/** `before` with what the `rest` of it adds, once a model was asked for that. */
export function joinReply(before: string, rest: string): string {
  const more = withoutRepeats(before, true)
  return before + more.take(rest) + more.end()
}

/** Whether `next` is not the rest of the reply `before` it but the same one from the top. */
export function startsOver(before: string, next: string): boolean {
  const said = next.trimStart()
  return said.length >= LEAST_RESTART && before.trimStart().startsWith(said.slice(0, LEAST_RESTART))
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
