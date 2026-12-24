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
])

/** The most a reply may run to. A server that will not have ours may take less. */
const CAPS = ['max_tokens', 'max_completion_tokens', 'max_output_tokens']
const NAMES_CAP =
  /max[ _]?(output|completion|new)?[ _]?tokens|maximum tokens you requested|maxOutputTokens/i

/** Sampling is what people set themselves, so they hear of it. */
const THEIRS =
  /^(temperature|top_|min_p|typical_p|seed|stop|.*_penalty|repeat_|dry_|xtc_|mirostat|samplers)/

type Learned = {
  without: string[]
  /** The cap goes by the name OpenAI's newer models want. */
  completionCap?: boolean
  most?: number
}

/**
 * The refusal without what it quotes of the request: a conversation about
 * temperature says nothing about the setting.
 */
function complaint(refusal: string): string {
  try {
    return JSON.stringify(JSON.parse(refusal), (key, value) =>
      key === 'input' || key === 'ctx' ? undefined : value
    )
  } catch {
    return refusal
  }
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

/** The largest number in `said` that is less than `ours`: what the server allows. */
function mostAllowed(said: string, ours: number): number | undefined {
  const numbers = [...said.matchAll(/\d{1,3}(?:,\d{3})+(?!\d)|\d+/g)]
    .map(([digits]) => Number(digits.replace(/,/g, '')))
    .filter((n) => n < ours && n >= 256)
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
      const said = complaint(refusal).split(String(sent.model)).join('')
      const learned: Learned = { without: [], ...settings.get() }

      const cap = CAPS.find((key) => typeof sent[key] === 'number')
      // A conversation that is too long is not helped by a shorter reply.
      if (cap && NAMES_CAP.test(said) && !isContextLengthError(new Error(said))) {
        const most = mostAllowed(said, sent[cap] as number)
        if (cap === 'max_tokens' && /\buse\b.{0,3}max_completion_tokens/i.test(said)) {
          learned.completionCap = true
        } else if (most !== undefined) {
          learned.most = most
        } else if (!capRequired) {
          learned.without = [...learned.without, cap]
        } else return false
        settings.set(learned)
        return true
      }

      const refused = Object.keys(sent).filter(
        (key) =>
          !ESSENTIAL.has(key) &&
          !CAPS.includes(key) &&
          (key !== 'tool_choice' || sent[key] === 'auto') &&
          speaksOf(said, key)
      )
      if (refused.length === 0) return false
      settings.set({ ...learned, without: [...learned.without, ...refused] })
      if (refused.some((key) => THEIRS.test(key))) {
        notifySamplingStripped(`${refused.join(', ')}: ${wordsOf(refusal)}`)
      }
      return true
    },
  }
}
