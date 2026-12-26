/**
 * What may be retried, and how long to wait. AH-024 / AH-025.
 *
 * Classification is separate from the decision to retry, because they answer
 * different questions and get them wrong in different ways. A 401 is not
 * transient however many times it is tried; a refusal the user gave is not a
 * failure at all; and a tool that failed deterministically will fail
 * identically on the next attempt while looking like progress.
 *
 * Nothing here retries by itself. It says whether an attempt is eligible and
 * how long to wait; the caller owns the loop and the cancellation.
 */
import { isUnreadableReply, tellsOfAReply } from './unreadableReply'

export type FailureClass =
  /** The endpoint or network faltered and may not next time. */
  | 'transient'
  /** The endpoint asked for a specific wait before the next attempt. */
  | 'rate-limited'
  /** A credential or a permission. Retrying re-sends the same rejection. */
  | 'auth'
  /** The request itself was wrong. The next identical one is wrong too. */
  | 'invalid'
  /** A policy or the user said no. Retrying would be working around them. */
  | 'refused'
  /** Someone stopped the work. Not a failure to recover from. */
  | 'cancelled'
  /** A tool that failed on its own terms, deterministically. */
  | 'deterministic'
  /** Nothing here recognized it. Treated as not retryable. */
  | 'unknown'

export type FailureFacts = {
  status?: number | null
  /** `Retry-After`, verbatim: either seconds or an HTTP date. */
  retryAfter?: string | null
  message?: string | null
  /** Set when the failure came from a tool rather than the model endpoint. */
  fromTool?: boolean
  aborted?: boolean
  /** The layer that sent the request already waited this out (`markRetried`). */
  retried?: boolean
  /** The server could not read what its model wrote. The next reply may be fine. */
  unreadable?: boolean
}

const REFUSAL_MARKERS = [
  'did not allow',
  'was not run',
  'refused',
  'not permitted',
  'stale approval',
]

/** A socket nobody answered. "Refused" here is an operating system talking. */
const CONNECTION_REFUSED =
  /connection (?:was )?refused|actively refused|econnrefused|could not connect/i

/** An account with nothing left to spend. No wait refills it. */
const OUT_OF_CREDIT =
  /insufficient[_ ](?:quota|credits?|balance|funds)|exceeded your current quota|out of credits?|credit balance|payment required|per[- ]day\b|daily (?:limit|quota)/i

const BAD_CREDENTIALS =
  /(?:incorrect|invalid|missing|expired|no) (?:api[ _-]?key|credentials)|api[ _-]?key (?:is |was )?(?:not valid|invalid|missing|required|expired)|unauthori[sz]ed|authentication (?:failed|error)/i

/** The transport marks a certificate it would not trust `[certificate: ...]`. */
const BAD_CERTIFICATE =
  /\[certificate:|self[- ]signed certificate|unknown ?issuer|invalid peer certificate|certificate (?:has |is )?(?:expired|revoked|not (?:yet )?valid|not trusted)/i

/** What kind of failure this is. Never a guess dressed as a fact. */
export function classifyFailure(facts: FailureFacts): FailureClass {
  if (facts.aborted) return 'cancelled'
  if (facts.unreadable) return 'transient'

  const message = facts.message ?? ''
  const status = facts.status ?? null
  // Quota wording with a delay attached is a per-minute limit; without one it
  // is a bill to pay.
  const outOfCredit = OUT_OF_CREDIT.test(message) && !facts.retryAfter

  // A server that answered with an error is taken at its word before its
  // wording is: "upstream refused the connection" in a 502 is not a refusal.
  if (status != null && status >= 400) {
    if (status === 401 || status === 403) return 'auth'
    // OpenRouter holds what running requests may cost at most, and says when to
    // come back. The credit itself is there.
    if (status === 402 && facts.retryAfter) return 'rate-limited'
    if (status === 429) return outOfCredit ? 'auth' : 'rate-limited'
    if (status === 408 || status === 425) return 'transient'
    if (status === 409 || status === 423) return 'transient'
    // The server cannot do this at all (llama.cpp says so of a feature it was
    // started without), however often it is asked.
    if (status === 501 || status === 505) return 'invalid'
    return status >= 500 ? 'transient' : 'invalid'
  }

  const lower = message.toLowerCase()
  if (
    !CONNECTION_REFUSED.test(message) &&
    REFUSAL_MARKERS.some((marker) => lower.includes(marker))
  ) {
    return 'refused'
  }
  if (status != null) return 'unknown'

  // A tool that ran and reported a failure will report it again: the inputs
  // and the workspace are the same. Retrying it is how a run spends twenty
  // steps doing nothing.
  if (facts.fromTool) return 'deterministic'

  if (BAD_CERTIFICATE.test(message)) return 'invalid'
  if (outOfCredit || BAD_CREDENTIALS.test(message)) return 'auth'

  // No status at all means nothing answered -- a connect failure, a dropped
  // stream. That is the case retrying exists for.
  if (message) return 'transient'
  return 'unknown'
}

/** How a server that is down, busy or cut off is described when it gave no status. */
const OUTAGE =
  /could not connect|couldn't reach|error sending request|error trying to connect|connection (?:was |is )?(?:refused|reset|closed|aborted|failed|error)|actively refused|broken pipe|unexpected eof|incomplete message|error decoding response body|socket hang up|e(?:conn(?:refused|reset|aborted)|timedout|hostunreach|netunreach|notfound|ai_again)|failed to fetch|fetch failed|network ?error|unreachable|no route to host|dns error|failed to lookup|name resolution|timed? ?out|timeout|overloaded|temporarily unavailable|service unavailable|bad gateway|slots? (?:are|is) busy|retry shortly|loading model|too many requests|rate.?limit|at capacity/i

/**
 * Whether the server is down, busy or cut off, so waiting for it is worth
 * something -- as opposed to a failure that merely might not repeat, like a
 * plain 500, which a few quick tries settle.
 */
export function isOutage(facts: FailureFacts): boolean {
  if (facts.unreadable || !isRetryable(classifyFailure(facts))) return false
  const status = facts.status ?? null
  if (status != null && status !== 500) return true
  return OUTAGE.test(facts.message ?? '')
}

/** The program that runs the model fell over. The next request starts it anew. */
const CRASHED =
  /model (?:runner )?has (?:crashed|unexpectedly stopped)|runner process (?:has terminated|no longer running)/i
export const isCrash = (facts: FailureFacts): boolean => CRASHED.test(facts.message ?? '')

/**
 * A request the server took and did not finish in time. It will likely take as
 * long again, so it is worth a try or two but not a long wait. A connection
 * that timed out never reached the server and is an outage like any other.
 */
export function isTimeout(facts: FailureFacts): boolean {
  if (facts.status === 408 || facts.status === 504 || facts.status === 524) {
    return true
  }
  const message = facts.message ?? ''
  return /timed? ?out|timeout/i.test(message) && !CONNECTION_REFUSED.test(message)
}

type FailureRecord = {
  message?: unknown
  status?: unknown
  statusCode?: unknown
  code?: unknown
  responseHeaders?: unknown
  headers?: unknown
  responseBody?: unknown
  /** The event of a stream that the SDK could not read, or could not parse. */
  value?: unknown
  text?: unknown
  retryAfter?: unknown
  cause?: unknown
  errors?: unknown
}

const recordOf = (value: unknown): FailureRecord | null =>
  value && typeof value === 'object' ? (value as FailureRecord) : null

const RETRIED = Symbol('retried')

/**
 * Says the layer that sent the request has already waited this failure out, so
 * no layer above starts the same wait again. `isRetryable` is how the AI SDK
 * asks. Returns the failure as an object that carries the mark.
 */
export function markRetried(failure: unknown): Error {
  const error =
    failure instanceof Error
      ? failure
      : Object.assign(new Error(messageOf(failure)), { cause: failure })
  Object.defineProperty(error, RETRIED, { value: true, configurable: true })
  if ('isRetryable' in error) {
    Object.defineProperty(error, 'isRetryable', { value: false, configurable: true })
  }
  return error
}

/** What broke off an answer that had begun: the SDK says it "failed to process" it. */
function brokenOffBy(failure: unknown): unknown {
  const { statusCode, responseBody, cause } = recordOf(failure) ?? {}
  return typeof statusCode === 'number' && statusCode < 400 && !responseBody
    ? cause
    : undefined
}

/** The failure itself, out of the SDK's wrappers. */
function unwrapped(failure: unknown): unknown {
  const attempts = recordOf(failure)?.errors
  const inner =
    Array.isArray(attempts) && attempts.length > 0
      ? attempts[attempts.length - 1]
      : brokenOffBy(failure)
  return inner ? unwrapped(inner) : failure
}

function messageOf(failure: unknown): string {
  if (typeof failure === 'string') return failure
  const message = recordOf(failure)?.message
  if (typeof message === 'string') return message
  if (failure == null) return ''
  try {
    return JSON.stringify(failure) ?? String(failure)
  } catch {
    return String(failure)
  }
}

/** What an error body says, in whichever shape it says it; '' for one that says nothing. */
export function wordsOf(body: unknown, depth = 0): string {
  if (typeof body === 'string') {
    const text = body.trim()
    if (/^[[{]/.test(text)) {
      try {
        return wordsOf(JSON.parse(text), depth + 1)
      } catch {
        // Not JSON after all.
      }
    }
    // A page made for a browser.
    if (text.startsWith('<')) return ''
    return depth === 0 ? text.slice(0, 500) : text
  }
  if (Array.isArray(body)) return wordsOf(body[0], depth + 1)
  const record = recordOf(body) as Record<string, unknown> | null
  if (!record || depth > 6) return ''
  // OpenRouter's own message is "Provider returned error"; `raw` is the error.
  const raw = recordOf(record.metadata) as { raw?: unknown } | null
  for (const said of [raw?.raw, record.error, record.message, record.detail, record.msg]) {
    const words = wordsOf(said, depth + 1)
    if (words) return words
  }
  return ''
}

/** A server's own names for a failure, wherever in its record of it they are. */
function codesOf(told: unknown, depth = 0): string {
  let body = told
  if (typeof told === 'string') {
    try {
      body = JSON.parse(told)
    } catch {
      return ''
    }
  }
  const record = recordOf(body) as Record<string, unknown> | null
  if (!record || depth > 2) return ''
  return [
    record.code,
    record.type,
    'failed_generation' in record ? 'failed_generation' : '',
    codesOf(record.error, depth + 1),
  ]
    .filter((code) => typeof code === 'string' && code)
    .join(' ')
}

/** Whether a refusal, word for word, is of what the model wrote and not of the request. */
export const refusesItsReply = (body: string): boolean =>
  tellsOfAReply(`${wordsOf(body)} ${codesOf(body)}`)

/**
 * A failed request with what the server said of it for a message.
 *
 * The AI SDK reads an error body in one shape, `{"error":{"message":…}}`. Of
 * LM Studio's `{"error":"…"}`, vLLM's `{"message":"…"}` or FastAPI's
 * `{"detail":"…"}` it keeps the status line alone: "Bad Request" told neither
 * the user what was wrong nor the app that the prompt was too long. Of a
 * connection that dropped it says less still.
 */
export function inItsOwnWords(failure: unknown): unknown {
  failure = brokenOffBy(failure) ?? failure
  // Told in the stream, it is the server's record of it and no error at all.
  if (!(failure instanceof Error) && recordOf(failure)) {
    return Object.assign(new Error(wordsOf(failure) || messageOf(failure)), failure)
  }
  const inner = unwrapped(failure)
  const { responseBody, value, text } = recordOf(inner) ?? {}
  const words = wordsOf(responseBody ?? value ?? text)
  if (words && inner instanceof Error) inner.message = words
  return failure
}

/**
 * A status spelled out in the text. Each pattern needs a word or a position
 * that makes the number one: `llm-host:443 could not connect` names a port, and
 * reading it as "HTTP 443" made every dropped HTTPS connection a bad request
 * that nothing retried.
 */
const STATUS_IN_TEXT = [
  /\bstatus(?:[_ ]?code)?"?[ :=]{1,2}([1-5]\d\d)\b/i,
  /\bhttp(?:\/\d(?:\.\d)?)?[ :=]{1,2}([1-5]\d\d)\b/i,
  /\bcode"?[ :=]{1,2}([45]\d\d)\b/i,
  /\(([45]\d\d)\)/,
  /^\s*([45]\d\d)\b(?!\s*(?:tokens?|m?s|bytes?|[kmg]i?b|%))/i,
]

function statusOf(failure: unknown, depth = 0): number | null {
  const record = recordOf(failure)
  for (const value of [record?.statusCode, record?.status, record?.code]) {
    if (typeof value === 'number' && value >= 100 && value < 600) return value
  }
  if (record?.cause && depth < 3) return statusOf(record.cause, depth + 1)
  return null
}

function statusInText(message: string): number | null {
  for (const pattern of STATUS_IN_TEXT) {
    const match = pattern.exec(message)
    if (match) return Number(match[1])
  }
  return null
}

function headerOf(headers: unknown, name: string): string | null {
  const get = (headers as { get?: unknown } | null)?.get
  if (typeof get === 'function') {
    return (get.call(headers, name) as string | null) ?? null
  }
  for (const [key, value] of Object.entries(recordOf(headers) ?? {})) {
    if (key.toLowerCase() === name && typeof value === 'string') return value
  }
  return null
}

const SECONDS_IN: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600 }
const DURATION =
  /(\d+(?:\.\d+)?)\s*(ms|milliseconds?|minutes?|mins?|m|seconds?|secs?|s|hours?|hrs?|h)(?![a-z])/gi

/** "try again in 1m2.5s" and `"retryDelay": "43s"`, in seconds. */
function waitInText(text: string): string | null {
  const asked =
    /(?:try again|retry|wait)(?:ing)? (?:in|after|for) (?:about )?((?:\d+(?:\.\d+)?\s*[a-z]+\s*)+)/i.exec(
      text
    )?.[1] ?? /retry_?delay"?\s*[:=]\s*"?(\d+(?:\.\d+)?s)/i.exec(text)?.[1]
  if (!asked) return null
  let seconds = 0
  for (const [, amount, unit] of asked.matchAll(DURATION)) {
    const name = unit.toLowerCase()
    const key = /^m(?:s|illi)/.test(name) ? 'ms' : name[0]
    seconds += Number(amount) * SECONDS_IN[key]
  }
  return seconds > 0 ? String(Math.round(seconds * 1000) / 1000) : null
}

/** Google names a wait for a day's quota as well, which only tomorrow refills. */
const SPENT_FOR_TODAY = /"quotaId"\s*:\s*"[^"]*PerDay/

function retryAfterOf(failure: unknown, depth = 0): string | null {
  const record = recordOf(failure)
  if (!record) return null
  for (const headers of [record.responseHeaders, record.headers]) {
    const ms = Number(headerOf(headers, 'retry-after-ms') ?? NaN)
    if (Number.isFinite(ms) && ms >= 0) return String(ms / 1000)
    const named = headerOf(headers, 'retry-after')
    if (named) return named
  }
  if (typeof record.retryAfter === 'string') return record.retryAfter
  return record.cause && depth < 3 ? retryAfterOf(record.cause, depth + 1) : null
}

/**
 * What a failed model request says about itself, wherever its layer put it: a
 * field, a header, a cause, the last of the SDK's attempts, or only the text.
 *
 * One reader for every surface. Each used to have its own, and each missed
 * something the others knew: a delay the provider asked for, a status behind a
 * wrapper, a port number that is not a status.
 */
export function failureFacts(failure: unknown, aborted = false): FailureFacts {
  const inner = unwrapped(failure)
  const message = messageOf(inner)
  const responseBody = recordOf(inner)?.responseBody
  const body = typeof responseBody === 'string' ? responseBody : ''
  const status = statusOf(inner) ?? statusInText(message)
  const said = `${message} ${codesOf(inner)} ${codesOf(body)}`
  return {
    status,
    retryAfter: SPENT_FOR_TODAY.test(body)
      ? null
      : (retryAfterOf(inner) ?? waitInText(message) ?? waitInText(body)),
    message,
    ...(isUnreadableReply(said, status) && !OUTAGE.test(message) ? { unreadable: true } : {}),
    ...(aborted ? { aborted } : {}),
    ...((failure as { [RETRIED]?: boolean } | null)?.[RETRIED] ||
    (inner as { [RETRIED]?: boolean } | null)?.[RETRIED]
      ? { retried: true }
      : {}),
  }
}

export function isRetryable(failure: FailureClass): boolean {
  return failure === 'transient' || failure === 'rate-limited'
}

export const MAX_ATTEMPTS = 3
export const BASE_DELAY_MS = 500
export const MAX_DELAY_MS = 30_000
/** The longest a server's own `Retry-After` is sat through. */
export const MAX_NAMED_DELAY_MS = 120_000

/**
 * Parse `Retry-After`, which is either a number of seconds or an HTTP date.
 *
 * `now` is passed in rather than read, so the date branch is testable and the
 * function has no clock of its own.
 */
export function parseRetryAfter(
  header: string | null | undefined,
  now: number
): number | null {
  if (!header) return null
  const trimmed = header.trim()
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000)
  const at = Date.parse(trimmed)
  if (Number.isNaN(at)) return null
  return Math.max(0, at - now)
}

/**
 * How long before attempt number `attempt` (1 is the first retry).
 *
 * Exponential with full jitter, because a fleet of clients backing off in
 * lockstep re-creates the overload it is backing off from. `random` is a
 * parameter so the spread is testable rather than incidental.
 *
 * A server that named its own delay outranks the schedule: it knows when it
 * will be ready and Flint does not.
 */
export function backoffDelay(input: {
  attempt: number
  retryAfterMs?: number | null
  random?: () => number
}): number {
  if (input.retryAfterMs != null && input.retryAfterMs >= 0) {
    return Math.min(MAX_NAMED_DELAY_MS, input.retryAfterMs)
  }
  const random = input.random ?? Math.random
  const ceiling = Math.min(
    MAX_DELAY_MS,
    BASE_DELAY_MS * 2 ** Math.max(0, input.attempt - 1)
  )
  return Math.floor(random() * ceiling)
}

export type RetryDecision =
  | { retry: true; delayMs: number; attempt: number }
  | { retry: false; reason: FailureClass | 'attempts-exhausted' }

/**
 * Whether to try again, and after how long.
 *
 * `attempt` is the number of attempts already made, so the first failure
 * arrives as 1.
 */
export function decideRetry(input: {
  facts: FailureFacts
  attempt: number
  maxAttempts?: number
  now: number
  random?: () => number
}): RetryDecision {
  const failure = classifyFailure(input.facts)
  if (!isRetryable(failure)) return { retry: false, reason: failure }

  const maxAttempts = input.maxAttempts ?? MAX_ATTEMPTS
  if (input.facts.retried || input.attempt >= maxAttempts) {
    return { retry: false, reason: 'attempts-exhausted' }
  }

  // Told to come back in an hour, coming back sooner is a wasted request:
  // the provider's own words are worth more now than the same ones later.
  const retryAfterMs = parseRetryAfter(input.facts.retryAfter, input.now)
  if (retryAfterMs != null && retryAfterMs > MAX_NAMED_DELAY_MS) {
    return { retry: false, reason: failure }
  }

  return {
    retry: true,
    attempt: input.attempt + 1,
    delayMs: backoffDelay({
      attempt: input.attempt,
      retryAfterMs,
      random: input.random,
    }),
  }
}

/**
 * Wait, unless the run is stopped first.
 *
 * Resolves `false` when the wait was cut short, so a caller cannot mistake a
 * cancellation for a completed backoff and try again anyway.
 */
export function waitFor(
  delayMs: number,
  signal: AbortSignal | undefined
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop)
      resolve(true)
    }, delayMs)
    const stop = () => {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener('abort', stop, { once: true })
  })
}
