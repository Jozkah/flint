import { isContextLengthError } from '@/lib/compaction'
import { wordsOf } from '@/lib/runRetry'
import { cleanUpstreamErrorMessage } from './transportErrors'
import { memoryOf, type Json, type Quirk } from './serverQuirks'

/**
 * What a request is about. Everything else in a body is a setting, and no
 * message is worth failing over one of those.
 *
 * How hard a model thinks is a setting too, with a retry of its own that also
 * keeps it from being offered again (`lib/reasoningRejection.ts`).
 */
const ESSENTIAL = new Set([
  ...['model', 'stream', 'messages', 'input', 'contents', 'system', 'instructions'],
  ...['tools', 'response_format', 'text', 'reasoning', 'reasoning_effort'],
  ...['thinking', 'output_config'],
  // Where OpenRouter may send a conversation, and who may keep it.
  'provider',
])

/** The most a reply may run to. A server that will not have ours may take less. */
const CAPS = ['max_tokens', 'max_completion_tokens', 'max_output_tokens']
const NAMES_CAP =
  /max[ _]?(output|completion|new)?[ _]?tokens|maximum tokens you requested|maxOutputTokens/i
/** What everybody asks for where a cap has to be named and nobody says how high it may be. */
const USUAL_CAP = 4096

/** Sampling is what people set themselves, so they hear of it. */
const THEIRS =
  /^(temperature|top_|min_p|typical_p|seed|stop|.*_penalty|repeat_|dry_|xtc_|mirostat|samplers)/

type Learned = {
  without: string[]
  /** The cap goes by the name OpenAI's newer models want. */
  completionCap?: boolean
  most?: number
}

/** Where the value that begins at `at` ends, written in JSON's way or in Python's. */
function endOfValue(text: string, at: number): number {
  let depth = 0
  let quote = ''
  for (let i = at; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = ''
    } else if (c === '"' || c === "'") quote = c
    else if ('{[('.includes(c)) depth++
    else if ('}])'.includes(c) && --depth < 0) return i
  }
  return text.length
}

/** FastAPI servers repeat the part of the request they object to, vLLM in the middle of its words. */
function withoutQuotes(text: string): string {
  const quoted = /(['"])(?:input|ctx)\1\s*:\s*/g
  let kept = ''
  let from = 0
  for (let found = quoted.exec(text); found; found = quoted.exec(text)) {
    kept += text.slice(from, found.index)
    from = quoted.lastIndex = endOfValue(text, quoted.lastIndex)
  }
  return kept + text.slice(from)
}

/**
 * The refusal without what it quotes of the request: a conversation about
 * temperature says nothing about the setting.
 */
function complaint(refusal: string): string {
  try {
    return JSON.stringify(JSON.parse(refusal), (key, value) => {
      if (key === 'input' || key === 'ctx') return undefined
      return typeof value === 'string' ? withoutQuotes(value) : value
    })
  } catch {
    return withoutQuotes(refusal)
  }
}

const NO_WORDS = new Set(['input', 'ctx', 'code', 'status', 'type', 'id', 'request_id'])
/** Only the words of it: a number beside them is a status or a code. */
function sentences(refusal: unknown): string {
  if (typeof refusal === 'string') {
    try {
      const inside: unknown = JSON.parse(refusal)
      if (inside && typeof inside === 'object') return sentences(inside)
    } catch {
      // Words, then.
    }
    return withoutQuotes(refusal)
  }
  if (!refusal || typeof refusal !== 'object') return ''
  const said = Object.entries(refusal).filter(([key]) => !NO_WORDS.has(key))
  return said.map(([, part]) => sentences(part)).join(' ')
}

/** Whether `said` is about the setting `key`, in whichever case it is written there. */
function speaksOf(said: string, key: string): boolean {
  const camel = key.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase())
  const name = `(${key}|${camel})(?![A-Za-z0-9_])`
  // A word that is also an everyday one has to be named as a setting.
  const before =
    /_/.test(key) || key === 'temperature'
      ? '(^|[^A-Za-z0-9_])'
      : '(["\'`\\[.]|(argument|param|parameter|field|property|name|key)s?( supplied)?:? )'
  return new RegExp(before + name, 'i').test(said)
}

/** Written before the words of a refusal, these are what it came with. */
const STATUSES = [400, 404, 413, 422, 500]

/** The largest number in `said` that is less than `ours`: what the server allows. */
function mostAllowed(said: string, ours: number): number | undefined {
  const numbers = [...said.matchAll(/\d{1,3}(?:,\d{3})+(?!\d)|\d+/g)]
    .map(([digits]) => Number(digits.replace(/,/g, '')))
    .filter((n) => n < ours && n >= 256 && !STATUSES.includes(n))
  if (numbers.length === 0) return undefined
  return Math.max(...numbers) - (/exclusive/i.test(said) ? 1 : 0)
}

let lastNoticeAt = 0
/** Tells the user that a setting of theirs had no effect on a reply. */
export function notifySamplingStripped(reason: string): void {
  const now = Date.now()
  if (now - lastNoticeAt < 3000) return
  lastNoticeAt = now
  void import('sonner')
    .then(({ toast }) => {
      toast.warning('Sampling parameters dropped', {
        description: `${cleanUpstreamErrorMessage(reason)} — request retried without your sampling overrides. Adjust in the Sampling popover.`,
      })
    })
    .catch(() => {
      console.warn('[sampling-retry]', reason)
    })
}

/**
 * Leaves out the settings a server refuses, and those only, and asks for no
 * longer replies than it allows. Which ones that is differs from model to model
 * behind the same address, and nothing says so before a request is refused.
 */
export function refusedSettings({
  baseUrl,
  modelId,
  capRequired = false,
}: {
  baseUrl: string | undefined
  modelId: string
  /** The API takes no request without a cap on the reply. */
  capRequired?: boolean
}): Quirk {
  const settings = memoryOf<Learned>('settings', baseUrl, modelId)
  /** What was known before this request taught anything. */
  let before: Learned | null = null
  let news = ''
  return {
    fit(body) {
      const learned = settings.get()
      if (!learned) return body
      const fitted: Json = {}
      for (const [key, value] of Object.entries(body)) {
        if (learned.without.includes(key)) continue
        const renamed =
          learned.completionCap && key === 'max_tokens' ? 'max_completion_tokens' : key
        const tooMuch =
          CAPS.includes(key) &&
          learned.most !== undefined &&
          typeof value === 'number' &&
          value > learned.most
        fitted[renamed] = tooMuch ? learned.most : value
      }
      return fitted
    },
    learn(refusal, sent) {
      const withoutModel = (text: string) => text.split(String(sent.model)).join('')
      const said = withoutModel(complaint(refusal))
      const learned: Learned = { without: [], ...settings.get() }
      const keep = (more: Learned) => {
        before ??= settings.get() ?? { without: [] }
        settings.set(more)
        return true
      }

      const cap = CAPS.find((key) => typeof sent[key] === 'number')
      // A conversation that is too long is not helped by a shorter reply.
      if (cap && NAMES_CAP.test(said) && !isContextLengthError(new Error(said))) {
        const ours = sent[cap] as number
        const most = mostAllowed(withoutModel(sentences(refusal)), ours)
        if (cap === 'max_tokens' && /\buse\b.{0,3}max_completion_tokens/i.test(said)) {
          learned.completionCap = true
        } else if (most !== undefined) {
          learned.most = most
        } else if (!capRequired) {
          learned.without = [...learned.without, cap]
        } else if (ours > USUAL_CAP) {
          learned.most = USUAL_CAP
        } else return false
        return keep(learned)
      }

      const refused = Object.keys(sent).filter(
        (key) =>
          !ESSENTIAL.has(key) &&
          !CAPS.includes(key) &&
          (key !== 'tool_choice' || sent[key] === 'auto') &&
          speaksOf(said, key)
      )
      if (refused.length === 0) return false
      if (refused.some((key) => THEIRS.test(key))) {
        news = `${refused.join(', ')}: ${wordsOf(refusal)}`
      }
      return keep({ ...learned, without: [...learned.without, ...refused] })
    },
    settled(answered) {
      if (answered && news) notifySamplingStripped(news)
      // Something else is wrong with the request, and will be put right.
      if (!answered && before) settings.set(before)
      before = null
      news = ''
    },
  }
}
