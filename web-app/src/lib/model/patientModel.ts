import { JSONParseError, TypeValidationError, type LanguageModel } from 'ai'
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Message,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
} from '@ai-sdk/provider'
import {
  buildContinuationMessages,
  wholeLength,
  withoutRepeats,
  type ContinuationStrategy,
} from '@/lib/chat/transport/continuation'
import { i18n } from '@/i18n/react-i18next-compat'
import { isEngineGoneError } from '@/lib/chat/turnRecovery'
import { isContextLengthError } from '@/lib/compaction'
import { contextSafetyMargin, estimateTokens } from '@/lib/context-manager'
import { parseServerContextLimit } from '@/lib/contextLimitRecovery'
import {
  classifyFailure,
  failureFacts,
  inItsOwnWords,
  isCrash,
  isOutage,
  isRetryable,
  isTimeout,
  markRetried,
  MAX_DELAY_MS,
  MAX_NAMED_DELAY_MS,
  parseRetryAfter,
  waitFor,
  type FailureFacts,
} from '@/lib/runRetry'
import { isWholeObject, recoverToolArgs } from '@/lib/toolCallRepair'
import { ReasoningLoopGuard, ReplyLoopGuard } from '@/lib/reasoningLoopGuard'
import { affordableReply, tellOfLittleCredit } from './littleCredit'
import { tellsOfAReply } from '@/lib/unreadableReply'

/**
 * A model that does not give up on a server that falters.
 *
 * Chat, Cowork, subagents and Rooms all send through one of these. Each used to
 * meet a failing request on its own, and the AI SDK retries only an HTTP answer
 * that asks for it: a connection that could not be made, or that dropped while
 * the model was still writing, ended the turn wherever it happened.
 *
 * What is done about a failure depends on how far the reply had got:
 *
 * - nothing yet, or only thinking, or half a tool call: the request is sent again;
 * - part of its text: the model is asked to go on from there, and what it adds
 *   joins the same reply, so nothing already shown is taken back or repeated;
 * - a whole tool call: the reply ends there, as if the model had stopped to wait
 *   for the result, and goes on from that result as it would have anyway.
 *
 * The same is done about a reply the server ended itself, at a length nobody
 * asked for, only then the request says how long the rest may be; and about one
 * the server could not read, that has nothing in it, or in which the model thinks
 * in circles, only then the model is told what was wrong with it.
 *
 * This is the one place that waits. A failure it lets through is marked
 * (`markRetried`), so no layer above starts the same wait again.
 */

type CallOptions = LanguageModelV3CallOptions
type Part = LanguageModelV3StreamPart
type Finish = Extract<Part, { type: 'finish' }>

export type Patience = {
  /** How long a server that is down is waited for, from the first failure. */
  forMs?: number
  /**
   * Names the server, so one that has never answered since the app started is
   * given up on after a few tries: the address may simply be wrong. Absent, the
   * server is taken to be there.
   */
  server?: string
  /**
   * A server on this machine. A plain 500 from it is about the request, and
   * each try would run the whole prompt again.
   */
  local?: boolean
  /** Another model is asked instead when this one does not start to answer. */
  fallback?: boolean
  /** Flint's own engine: gone means gone until something loads it again. */
  engine?: boolean
  /**
   * Loads the engine again and returns the model to send to. Used once per
   * request, so a prompt that kills the engine cannot do it over and over.
   * Absent, a dead engine is reported at once for someone else to bring back.
   */
  revive?: (signal: AbortSignal | undefined) => Promise<LanguageModel>
  /** How a reply cut off part-way is picked up. Absent, it is not. */
  resume?: ContinuationStrategy
  /**
   * A reply ended because the window was full, which holds `tokens`. A server that
   * ends one there may never say how much it has room for.
   */
  onFullWindow?: (tokens: number) => void
}

export type Waiting = {
  /** What went wrong, in one line. */
  reason: string
  /** When the next try goes out; null while an engine is being loaded. */
  until: number | null
  attempt: number
}

export type PatienceHooks = {
  /** A wait began, or, with null, everything waited for is over. */
  onWait?: (wait: Waiting | null) => void
  /**
   * The server is at work on something the reply does not show: llama.cpp says
   * how far it is with a long prompt, which can take a slow machine an hour.
   */
  onAlive?: () => void
  /**
   * A tool call whose arguments were still arriving will never be finished: the
   * reply goes on without it. Whoever showed it has to settle it.
   */
  onAbandoned?: (toolCallId: string) => void
  /** The rest of a reply was asked for: the usage told at its end is of that request. */
  onAskedOn?: () => void
  /**
   * Someone waits for an answer: a reply with neither a word nor a call in it is
   * asked for again. Absent, that is up to whoever sent the request.
   */
  wantsWords?: boolean
  /**
   * The limit of the request is for what the model says. Servers count thinking
   * toward it, so a model that thinks is let run up to this much over it, as far
   * as the window it has goes.
   */
  roomToThink?: { upTo: number; window?: number }
}

/** How long a person watching a reply is kept waiting. */
export const DEFAULT_PATIENCE_MS = 2 * 60_000
/** How long a run working on its own waits: a server's restart, model load included. */
export const RUN_PATIENCE_MS = 5 * 60_000
const FIRST_DELAY_MS = 1000
/** Tries given to a failure that merely might not repeat. */
const QUICK_TRIES = 3
/** Replies picked up again per request. Each one costs the tokens it had used. */
const MAX_DROPS = 3
/** Replies written again because the server could not read them. */
const MAX_SLIPS = 5
/** Replies written again because there was nothing in them. */
const MAX_SILENCES = 2
/** Replies written again because the model thought in circles. */
const MAX_ROUNDS = 2
/** How much of what the server says about such a reply is passed on: it may quote all of it. */
const LONGEST_REASON = 300
/** How often a server that shows nothing of its work is said to be at it. */
const ALIVE_EVERY_MS = 5000
/** What a reply may run to where the server would end it sooner by itself. */
const ROOM = 32_000
/** The same where a window has no room for that. */
const LESS_ROOM = 8_000
/** The requests such a reply may take when the server never writes that much at once. */
const MAX_PIECES = 8

/** Servers that have answered, and models seen to say when they are done. */
const answered = new Set<string>()
const finishers = new Set<string>()
/**
 * Models whose server ends a reply early unless it is told how long it may be:
 * what it is told, 0 for nothing, and how much it gave by itself.
 */
const brief = new Map<string, { room: number; itself: number }>()
/** Models seen to think, and how far over a limit their server lets them run. */
const thinkers = new Map<string, number>()
/** The most tokens a model has taken at once, with what it wrote. */
const taken = new Map<string, number>()

/** Test seam. */
export function forgetServers(): void {
  answered.clear()
  finishers.clear()
  brief.clear()
  thinkers.clear()
  taken.clear()
}

const nameOf = ({ server = '' }: Patience, { modelId }: LanguageModelV3) => `${server}|${modelId}`

const CUT_OFF = "the model's reply ended before it finished: the stream was cut off"
const BROKEN_OFF = "the model's reply was broken off by the service that runs it"

const NO_USAGE = {
  inputTokens: {
    total: undefined,
    noCache: undefined,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
}

/** The model goes round in circles while it thinks: nothing more will come of it. */
class InCircles extends Error {
  constructor() {
    super(i18n.t('chat:transport.reasoningLoop'))
  }
}

const unreadable = (error: unknown): boolean =>
  TypeValidationError.isInstance(error) || JSONParseError.isInstance(error)

/**
 * Whether a reply was ended by a limit the server falls back on when it is given
 * none. Such a limit is a round number. Where a full window ends a reply is not,
 * but then what was read and written comes to one.
 */
function endedByDefault({ inputTokens, outputTokens }: Finish['usage']): boolean {
  const wrote = outputTokens.total ?? 0
  const read = inputTokens.total
  return (
    wrote >= 64 &&
    (wrote % 128 === 0 || wrote % 100 === 0) &&
    (!read || (read + wrote) % 1024 !== 0)
  )
}

/** The multiple of one of `steps` that `tokens` is, give or take the one a server stopped at. */
const roundAt = (tokens: number, ...steps: number[]): number | undefined =>
  steps
    .map((step) => Math.round(tokens / step) * step)
    .find((round) => Math.abs(round - tokens) <= 1)

/**
 * Whether the reply of `model` ended because the window was full, which is then
 * passed on. It is shorter than asked for and not cut at a length servers choose,
 * and what was read and written comes to a window, one the model never went past.
 */
function filledWindow(
  { onFullWindow }: Patience,
  model: string,
  { finishReason, usage }: Pick<Finish, 'finishReason' | 'usage'>,
  limit = Infinity
): boolean {
  const read = usage.inputTokens.total ?? 0
  const wrote = usage.outputTokens.total ?? 0
  const most = taken.get(model) ?? 0
  taken.set(model, Math.max(most, read + wrote))
  if (finishReason.unified !== 'length' || !read || !wrote) return false
  if (wrote >= limit || roundAt(wrote, 128, 100)) return false
  const window = roundAt(read + wrote, 1024, 1000)
  if (!window || window + 1 < most) return false
  onFullWindow?.(window)
  return true
}

const stopped = (signal: AbortSignal | undefined): unknown =>
  signal?.reason instanceof Error
    ? signal.reason
    : new DOMException('Aborted', 'AbortError')

/** Half the step for certain and half at random, so clients do not return together. */
function patientDelay(attempt: number): number {
  const step = Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * 2 ** (attempt - 1))
  return Math.round(step / 2 + (Math.random() * step) / 2)
}

/** How long to wait before trying again after failure number `attempt`, or null not to. */
function nextDelay(
  facts: FailureFacts,
  { patience, begun, slips }: Request,
  attempt: number,
  elapsedMs: number
): number | null {
  // The server is well, so waiting longer each time would gain nothing.
  if (facts.unreadable) return slips > MAX_SLIPS ? null : patientDelay(1)
  if (!isRetryable(classifyFailure(facts))) return null
  const outage = isOutage(facts)
  if (patience.local && !outage && !begun && facts.status != null && !isCrash(facts)) return null
  const stranger =
    facts.status == null &&
    patience.server !== undefined &&
    !answered.has(patience.server)
  const replaceable = patience.fallback && !begun
  if (
    (!outage || stranger || replaceable || isTimeout(facts)) &&
    attempt >= QUICK_TRIES
  ) {
    return null
  }
  const named = parseRetryAfter(facts.retryAfter, Date.now()) ?? 0
  if (named > MAX_NAMED_DELAY_MS) return null
  const delay = Math.max(named, patientDelay(attempt))
  return elapsedMs + delay > (patience.forMs ?? DEFAULT_PATIENCE_MS) ? null : delay
}

/** What every view of one patient model shares: the engine may come back as another. */
type Line = { model: LanguageModelV3 }

/** One request: its line, its rules, who listens, and what stops it. */
type Request = {
  line: Line
  patience: Patience
  hooks: PatienceHooks
  signal: AbortSignal | undefined
  revived: boolean
  /** The server took it: from here on no other model can stand in. */
  begun: boolean
  /** Replies to it that the server could not read. */
  slips: number
  /** The most a reply may run to with the credit that is left. */
  most?: number
  /** What was wrong with the last reply, and what the server said of it. */
  fault?: 'empty' | 'circles' | { unreadable: string }
}

/** A request that nothing has been heard of yet. */
const fresh = (
  of: Pick<Request, 'line' | 'patience' | 'hooks' | 'signal'>
): Request => ({ ...of, revived: false, begun: false, slips: 0 })

/**
 * Waits after a failure until it is worth trying again, or throws the failure
 * when it is not. `sentTo` is the model that failed.
 */
async function untilWorthTrying(
  request: Request,
  failure: unknown,
  sentTo: LanguageModelV3,
  attempt: number,
  elapsedMs: number
): Promise<void> {
  const { line, patience, hooks, signal } = request
  if (signal?.aborted || (failure as Error | null)?.name === 'AbortError') {
    throw failure
  }
  // Too long is for whoever can shorten the conversation, not for waiting.
  if (isContextLengthError(failure)) throw failure
  const facts = failureFacts(failure)
  if (facts.status != null && patience.server) answered.add(patience.server)
  const reason = (facts.message ?? '').split('\n')[0]
  if (facts.unreadable) {
    request.slips++
    request.fault = { unreadable: inShort(facts.message ?? '') }
  }

  if (patience.engine && isEngineGoneError(failure)) {
    // Another request on this line already brought it back.
    if (line.model !== sentTo) return
    const replaceable = patience.fallback && !request.begun
    if (!patience.revive || request.revived || replaceable) throw markRetried(failure)
    request.revived = true
    hooks.onWait?.({ reason, until: null, attempt })
    try {
      line.model = (await patience.revive(signal)) as LanguageModelV3
    } catch (why) {
      throw signal?.aborted ? stopped(signal) : markRetried(why)
    }
    return
  }

  const delay = nextDelay(facts, request, attempt, elapsedMs)
  if (delay == null) throw markRetried(facts.unreadable ? unreadableFor(failure) : failure)
  // Such a failure quotes what the model wrote, which is not for the log.
  const why = facts.unreadable ? 'the reply could not be read' : inShort(reason)
  console.warn(`[model] ${why}; trying again in ${Math.round(delay / 1000)}s`)
  hooks.onWait?.({ reason, until: Date.now() + delay, attempt })
  if (!(await waitFor(delay, signal))) throw stopped(signal)
}

/** Sends until the server takes the request or the patience for it runs out. */
async function persevere<T>(
  request: Request,
  send: (model: LanguageModelV3) => PromiseLike<T>
): Promise<T> {
  let failedAt: number | undefined
  try {
    for (let attempt = 1; ; attempt++) {
      const sentTo = request.line.model
      try {
        const result = await send(sentTo)
        if (request.patience.server) answered.add(request.patience.server)
        request.begun = true
        return result
      } catch (failure) {
        failedAt ??= Date.now()
        await untilWorthTrying(
          request,
          inItsOwnWords(failure),
          sentTo,
          attempt,
          Date.now() - failedAt
        )
      }
    }
  } finally {
    if (failedAt !== undefined) request.hooks.onWait?.(null)
  }
}

/** Asks for a reply of up to `limit`, or of what the credit that is left pays for. */
async function withinCredit<T>(
  request: Request,
  limit: number | undefined,
  send: (limit: number | undefined) => Promise<T>
): Promise<T> {
  for (;;) {
    const most = request.most === undefined ? limit : Math.min(request.most, limit ?? Infinity)
    try {
      const result = await send(most)
      if (request.most !== undefined) {
        tellOfLittleCredit(request.line.model.modelId, request.most)
      }
      return result
    } catch (refusal) {
      const less = request.signal?.aborted ? undefined : affordableReply(refusal, most)
      if (less === undefined) throw refusal
      request.most = less
    }
  }
}

/** Both ends of what the server says: the fault is named before or after the quote. */
function inShort(message: string): string {
  const said = message.replace(/\s+/g, ' ').trim()
  const half = LONGEST_REASON / 2
  return said.length <= LONGEST_REASON ? said : `${said.slice(0, half)} … ${said.slice(-half)}`
}

/** The failure that is left when the model never got a reply past its server. */
function unreadableFor(failure: unknown): Error {
  const said = inShort(failureFacts(failure).message ?? '')
  return Object.assign(new Error(`${i18n.t('model-errors:unreadableReply')}\n\n${said}`), {
    cause: failure,
  })
}

/** What the model is told of the reply it has to write again. */
function wordsFor(
  fault: NonNullable<Request['fault']>,
  { tools, toolChoice }: CallOptions,
  goingOn: boolean
): string {
  const mayCall = !!tools?.length && toolChoice?.type !== 'none'
  const wordsOnly = 'Answer in words, without calling a tool.'
  if (fault === 'circles') {
    return (
      'You went round in circles while you were thinking, so you were stopped. ' +
      'Think only briefly now, and settle for what is most likely. ' +
      (mayCall ? 'Then answer, or call a tool.' : wordsOnly)
    )
  }
  if (fault === 'empty') {
    return (
      'Your last reply had no text and no tool call. ' +
      (mayCall
        ? 'If a tool call was denied or failed, say what you could not do. Answer with what you have, or call a tool to go on.'
        : wordsOnly)
    )
  }
  return (
    (goingOn
      ? `What you wrote after them could not be read: ${fault.unreadable}\n`
      : `Your last reply could not be read: ${fault.unreadable}\nWrite it again. `) +
    (mayCall
      ? 'If you call a tool, use its exact name and give its arguments as valid JSON that fits its schema.'
      : wordsOnly)
  )
}

/**
 * The request with word of what was wrong with the last reply to it. Without it
 * a model that is not left to chance writes the same thing again.
 */
function toldOf(options: CallOptions, fault: Request['fault'], goingOn = false): CallOptions {
  const last = options.prompt[options.prompt.length - 1]
  // A prefill has to stay last.
  if (!fault || !last || last.role === 'assistant') return options
  const text = wordsFor(fault, options, goingOn)
  if (last.role !== 'user') {
    return { ...options, prompt: [...options.prompt, { role: 'user', content: [{ type: 'text', text }] }] }
  }
  // In the text that is there already: not every server takes more than one part.
  const content = [...last.content]
  const end = content[content.length - 1]
  if (end?.type === 'text') {
    content[content.length - 1] = { ...end, text: `${end.text}\n\n${text}` }
  } else content.push({ type: 'text', text })
  return { ...options, prompt: [...options.prompt.slice(0, -1), { ...last, content }] }
}

/** What may come while a text is still being written. */
const WITHIN_TEXT = new Set<string | undefined>(['text-delta', 'text-end', 'raw'])

/** The reply a request is itself going on with, when it is a prefill. */
const prefilled = ({ prompt }: CallOptions, how: ContinuationStrategy | undefined) => {
  const last = prompt[prompt.length - 1]
  return how !== 'user-turn' && last?.role === 'assistant' ? last : null
}

/** The request that asks for the rest of a reply that got as far as `text`. */
function resuming(
  options: CallOptions,
  text: string,
  thought: string,
  how: ContinuationStrategy
): CallOptions {
  // A prefill is one message. When the reply was already being continued from
  // one, what came since belongs to it.
  const begun = prefilled(options, how)
  const partial: LanguageModelV3Message = {
    role: 'assistant',
    content: [
      ...(begun?.content ?? []),
      ...(how !== 'user-turn' && thought && !begun
        ? [{ type: 'reasoning' as const, text: thought }]
        : []),
      { type: 'text', text },
    ],
  }
  return {
    ...options,
    prompt: buildContinuationMessages<LanguageModelV3Message>(
      begun ? options.prompt.slice(0, -1) : options.prompt,
      partial,
      how
    ),
  }
}

/** What a request gives the model to read. A picture's length in bytes says nothing of its tokens. */
const sizeOf = ({ prompt, tools }: CallOptions): number =>
  estimateTokens(
    JSON.stringify([prompt, tools], (key, value) => (key === 'data' ? undefined : value))
  )

/** Whether a refusal names a window that `ask` is too long for whatever its reply may take. */
function hasOutgrown(ask: CallOptions, refusal: unknown): boolean {
  const { data } = refusal as { data?: unknown }
  const named = parseServerContextLimit(data, failureFacts(refusal).message)
  const window = named?.contextTokens ?? Infinity
  return sizeOf(ask) > window + contextSafetyMargin(window)
}

async function patientStream(
  line: Line,
  patience: Patience,
  hooks: PatienceHooks,
  options: CallOptions
): Promise<LanguageModelV3StreamResult> {
  // Stopped by the caller's signal, or by a reader that walked away.
  const halt = new AbortController()
  const onStop = () => halt.abort(options.abortSignal?.reason)
  if (options.abortSignal?.aborted) onStop()
  else options.abortSignal?.addEventListener('abort', onStop, { once: true })
  const release = () => options.abortSignal?.removeEventListener('abort', onStop)

  const request = fresh({ line, patience, hooks, signal: halt.signal })
  /** Stops the request at hand, and nothing that comes after it. */
  let leave = () => {}
  const onLeash = (): AbortSignal => {
    const leash = new AbortController()
    leave = () => leash.abort(halt.signal.reason)
    if (halt.signal.aborted) leave()
    else halt.signal.addEventListener('abort', leave, { once: true })
    return leash.signal
  }
  const finisher = nameOf(patience, line.model)
  /** The limit with `extra` for thinking on top, or undefined where that is too little to help. */
  const raised = (limit: number, extra: number) =>
    extra >= limit / 2 ? limit + Math.floor(extra) : undefined
  /** How far `ask` may run over its limit, by what is known of its server and its window. */
  const roomFor = (ask: CallOptions, limit: number): number => {
    const most = thinkers.get(finisher)
    if (!hooks.roomToThink || !most) return 0
    const { upTo, window } = hooks.roomToThink
    if (!window) return Math.min(upTo, most)
    return Math.min(upTo, most, window - contextSafetyMargin(window) - sizeOf(ask) - limit)
  }
  /** The request at hand was given that room. */
  let mayThink = false
  /** What the reply at hand may run to. */
  let most: number | undefined
  const send = async (ask: CallOptions) => {
    const upTo = (maxOutputTokens: number | undefined) => {
      most = maxOutputTokens
      return persevere(request, (model) =>
        model.doStream({
          ...toldOf(ask, request.fault, ask !== options),
          maxOutputTokens,
          includeRawChunks: true,
          abortSignal: onLeash(),
        })
      )
    }
    const limit = ask.maxOutputTokens
    const { room: told, itself = 0 } = brief.get(finisher) ?? {}
    let room = limit == null ? told : raised(limit, roomFor(ask, limit))
    let refused = false
    while (room) {
      try {
        const reply = await upTo(room)
        if (limit != null && refused) thinkers.set(finisher, room - limit)
        mayThink = true
        return reply
      } catch (refusal) {
        const facts = failureFacts(refusal)
        if (
          halt.signal.aborted ||
          hasOutgrown(ask, refusal) ||
          (!isContextLengthError(refusal) && isRetryable(classifyFailure(facts)))
        ) {
          throw refusal
        }
        // It may be more than the window or the plan has left. What the credit
        // pays for is looked into below.
        if (limit != null) {
          refused = true
          room = raised(limit, (room - limit) / 2)
          continue
        }
        if (room > LESS_ROOM && facts.status !== 402) {
          brief.set(finisher, { room: itself < LESS_ROOM ? LESS_ROOM : 0, itself })
          room = brief.get(finisher)?.room
        } else room = undefined
      }
    }
    mayThink = false
    const reply = await withinCredit(request, limit, upTo)
    // It takes the rest, so all it has against the request is that room.
    if (limit != null && refused) thinkers.set(finisher, 0)
    return reply
  }

  let first: LanguageModelV3StreamResult
  try {
    first = await send(options)
  } catch (failure) {
    release()
    throw failure
  }

  let sentTo = line.model
  let source = first.stream.getReader()
  let how = patience.resume
  let drops = 0
  /** Requests ended by the server's own limit, and what they came to. */
  let pieces = 0
  let wrote = 0
  /** Replies so far that had nothing in them. */
  let silences = 0
  /** Replies so far in which the model thought in circles. */
  let rounds = 0
  let guard = new ReasoningLoopGuard()
  const replyGuard = new ReplyLoopGuard()

  // What the reader has been given so far.
  let text = ''
  /**
   * What has come in since: half a word perhaps, or the mark a line begins with.
   * It is shown once it is whole. When the connection drops there, the model
   * takes another word as often as not, and this one would be left standing.
   */
  let loose = ''
  /** The text part all of that is in. */
  let textPart = ''
  let thought = ''
  let wholeCalls = 0
  /** The provider ran a tool of its own: asking again could run it twice. */
  let ranItself = false
  /** A picture, a source: something other than words and calls. */
  let gave = false
  const thinking = new Set<string>()
  const writing = new Set<string>()
  /** Tool calls still on their way, and what there is of them. */
  const calling = new Map<string, Extract<Part, { type: 'tool-input-start' }> & { input: string }>()
  /**
   * Tool calls whose arguments are of no use, until what comes next shows
   * whether they were cut off: the SDK passes on what there is of one.
   */
  const halves: Part[] = []
  let started = false

  /** When the reader last heard anything. */
  let heard = Date.now()
  /** Parts to hand over before anything else is read. */
  const queue: Part[] = []
  /** The reply was closed here, whatever the server still says. */
  let over = false
  /** The server, or its client, said that the reply it is at is over. */
  let ended = false
  /** A failure was passed on; what follows it is its aftermath. */
  let failed = false
  /** An event the SDK could not read, in case it turns out to be the failure. */
  let garbled: unknown
  /**
   * The text part a picked-up reply goes on writing in, its id there, and what
   * the reply adds to what was written.
   */
  let goingOn: {
    /** None while the text that was written is closed: the rest opens one. */
    part?: string
    as?: string
    begun: boolean
    rest: ReturnType<typeof withoutRepeats>
  } | null = null
  /**
   * The end of a text part, until what comes next shows it was one. A stream
   * that was cut off closes its text on the way out, just as a whole one does.
   */
  let ending: Part | null = null

  /** Shows what was held back of the text: it is over, or something else follows. */
  const flush = () => {
    const rest = loose + (goingOn?.rest.end() ?? '')
    loose = ''
    text += rest
    if (rest) queue.push({ type: 'text-delta', id: textPart, delta: rest })
  }

  const close = (open: Set<string>, type: 'reasoning-end' | 'text-end') => {
    for (const id of open) queue.push({ type, id })
    open.clear()
  }

  /** Tool calls that will never be whole are left out of the reply. */
  const abandon = () => {
    for (const id of calling.keys()) hooks.onAbandoned?.(id)
    calling.clear()
    halves.length = 0
  }

  // An engine goes on inside a word; asked in words, a model begins a new one.
  const partial = () => (how === 'user-turn' ? text : text + loose)
  const begun = () => partial().trim() !== ''

  /** Asks for the rest of the reply, or for all of it while none of it can stand. */
  const askOn = async () => {
    if (halt.signal.aborted) throw stopped(halt.signal)
    const ask = () => (how && begun() ? resuming(options, partial(), thought, how) : options)
    let next: LanguageModelV3StreamResult
    try {
      next = await send(ask())
    } catch (refusal) {
      // Not every server goes on from a prefill, and one that does not says
      // the request is invalid. Any of them can be asked in words.
      if (
        !begun() ||
        how === 'user-turn' ||
        classifyFailure(failureFacts(refusal)) !== 'invalid'
      ) {
        throw refusal
      }
      how = 'user-turn'
      next = await send(ask())
    }
    if (begun()) hooks.onAskedOn?.()
    void source.cancel().catch(() => {})
    source = next.stream.getReader()
    ended = false
    sentTo = line.model
  }

  /** Makes what `askOn` brings join what the reader has. */
  const rejoin = () => {
    guard = new ReasoningLoopGuard()
    garbled = undefined
    ending = null
    abandon()
    close(thinking, 'reasoning-end')
    const [part] = writing
    // What looked like a repeat until now has not been asked to go on from.
    goingOn?.rest.end()
    const midWord = how === 'user-turn' && loose !== ''
    if (how !== 'user-turn') flush()
    loose = ''
    if (begun()) {
      const before = (prefilled(options, how)?.content ?? [])
        .map((p) => (p.type === 'text' ? p.text : ''))
        .join('')
      const rest = withoutRepeats(before + text, how === 'user-turn', midWord)
      goingOn = { part, begun: false, rest }
    } else {
      goingOn = null
      close(writing, 'text-end')
    }
  }

  /**
   * Goes on with a reply the server ended at a length of its own: what there is
   * of it stays, and the rest is asked for with room to write it in.
   */
  const goOnPast = async (end: Finish): Promise<boolean> => {
    if (
      options.maxOutputTokens != null ||
      request.most !== undefined ||
      patience.engine ||
      ranItself ||
      !endedByDefault(end.usage)
    ) {
      return false
    }
    const hadRoom = brief.has(finisher)
    const itself = end.usage.outputTokens.total ?? 0
    if (!hadRoom && itself < ROOM) brief.set(finisher, { room: ROOM, itself })
    if (wholeCalls > 0) {
      abandon()
      hand({ ...end, finishReason: { ...end.finishReason, unified: 'tool-calls' } })
      return true
    }
    pieces++
    wrote += end.usage.outputTokens.total ?? 0
    // Thinking is not picked up but begun anew, and would come to as much again.
    const enough = begun() ? !how || pieces >= MAX_PIECES || wrote >= ROOM : hadRoom
    if (enough) return false
    try {
      await askOn()
    } catch {
      return false
    }
    rejoin()
    return true
  }

  /**
   * Goes on with a reply whose limit went on thinking, now with room for that
   * besides: what there is of it stays.
   */
  const goOnThinking = async (end: Finish): Promise<boolean> => {
    const limit = options.maxOutputTokens
    const thinks = thought.trim() !== '' || !!end.usage.outputTokens.reasoning
    if (
      limit == null ||
      mayThink ||
      !thinks ||
      estimateTokens(partial()) >= limit ||
      wholeCalls > 0 ||
      ranItself ||
      request.most !== undefined ||
      (begun() && !how)
    ) {
      return false
    }
    if (!thinkers.has(finisher)) thinkers.set(finisher, Infinity)
    if (raised(limit, roomFor(options, limit)) === undefined) return false
    try {
      await askOn()
    } catch {
      return false
    }
    rejoin()
    return true
  }

  /** Asks again for a reply in which the model said and did nothing. */
  const askForWords = async (): Promise<boolean> => {
    if (
      !hooks.wantsWords ||
      silences >= MAX_SILENCES ||
      (text + loose).trim() !== '' ||
      wholeCalls > 0 ||
      halves.length > 0 ||
      ranItself ||
      gave
    ) {
      return false
    }
    silences++
    request.fault = 'empty'
    try {
      await askOn()
    } catch {
      return false
    }
    rejoin()
    return true
  }

  /** Carries on after `failure`, or returns the failure to report instead. */
  const recover = async (failure: unknown): Promise<{ failure: unknown } | null> => {
    const facts = failureFacts(failure)
    const circles = failure instanceof InCircles
    // Before anything is asked: a server that does one thing at a time would
    // go on with this one first.
    if (circles) leave()
    if (
      halt.signal.aborted ||
      isContextLengthError(failure) ||
      !(circles || isRetryable(classifyFailure(facts)))
    ) {
      return { failure }
    }
    // The SDK hands calls over when the reply has ended, however long they have
    // been whole.
    for (const { id, toolName, input, providerExecuted } of calling.values()) {
      if (!providerExecuted && isWholeObject(input)) {
        hand({ type: 'tool-call', toolCallId: id, toolName, input })
      }
    }
    if (wholeCalls > 0) {
      void source.cancel().catch(() => {})
      ending = null
      abandon()
      flush()
      close(thinking, 'reasoning-end')
      close(writing, 'text-end')
      queue.push({
        type: 'finish',
        finishReason: { unified: 'tool-calls', raw: undefined },
        usage: NO_USAGE,
      })
      over = true
      return null
    }
    if (facts.unreadable || circles) {
      // It was not cut off inside a word, and has to be told what was wrong.
      if (how) how = 'user-turn'
    } else drops++
    if (circles) {
      rounds++
      request.fault = 'circles'
    }
    if (ranItself || drops > MAX_DROPS || rounds > MAX_ROUNDS || (begun() && !how)) {
      return { failure: markRetried(failure) }
    }
    try {
      if (!circles) {
        await untilWorthTrying(request, failure, sentTo, facts.unreadable ? 1 : drops, 0)
      }
      await askOn()
    } catch (last) {
      return { failure: last }
    } finally {
      hooks.onWait?.(null)
    }
    rejoin()
    return null
  }

  /** The part as the reader should see it, or null to leave it out. */
  const pass = (part: Part): Part | null => {
    switch (part.type) {
      case 'stream-start':
        if (started) return null
        started = true
        return part
      case 'reasoning-start':
        // The rest of a reply belongs in the text it interrupted: thinking
        // about it again would split that text, and a code block, in two.
        if (goingOn?.part !== undefined && !goingOn.begun) return null
        thinking.add(part.id)
        return part
      case 'reasoning-delta':
        if (!thinking.has(part.id)) return null
        thought += part.delta
        if (part.delta && !thinkers.has(finisher)) thinkers.set(finisher, Infinity)
        return part
      case 'reasoning-end':
        return thinking.delete(part.id) ? part : null
      case 'text-start':
        if (goingOn && goingOn.as === undefined) {
          goingOn.as = part.id
          if (goingOn.part !== undefined) return null
          goingOn.part = part.id
        }
        writing.add(part.id)
        return part
      case 'text-delta': {
        const more = goingOn && part.id === goingOn.as ? goingOn : null
        if (more && part.delta) more.begun = true
        textPart = more?.part ?? part.id
        loose += more ? more.rest.take(part.delta) : part.delta
        // What the provider says about a piece goes with all there is.
        const whole = part.providerMetadata ? loose.length : wholeLength(loose)
        const delta = loose.slice(0, whole)
        loose = loose.slice(whole)
        text += delta
        return delta || part.providerMetadata ? { ...part, id: textPart, delta } : null
      }
      case 'text-end': {
        const id = (goingOn && part.id === goingOn.as && goingOn.part) || part.id
        writing.delete(id)
        return { ...part, id }
      }
      case 'tool-input-start':
        calling.set(part.id, { ...part, input: '' })
        return part
      case 'tool-input-delta': {
        const call = calling.get(part.id)
        if (call) call.input += part.delta
        return part
      }
      case 'tool-call':
        calling.delete(part.toolCallId)
        if (part.providerExecuted) ranItself = true
        else wholeCalls++
        return part
      case 'file':
      case 'source':
      case 'tool-result':
      case 'tool-approval-request':
        gave = true
        return part
      default:
        return part
    }
  }

  /** Queues a part for the reader, after the end of the text before it. */
  const hand = (part: Part | null) => {
    if (ending || !WITHIN_TEXT.has(part?.type)) flush()
    const last = ending && pass(ending)
    ending = null
    if (last) queue.push(last)
    if (part?.type === 'text-end') {
      ending = part
      return
    }
    const shown = part && pass(part)
    if (shown) queue.push(shown)
  }

  /** Reports a failure in the stream: one that throws takes the text with it. */
  const report = (failure: unknown) => {
    failed = true
    // Text still held back was cut off before it could show it was no repeat.
    goingOn?.rest.end()
    hand({ type: 'error', error: failure })
  }

  const stream = new ReadableStream<Part>({
    async pull(controller) {
      for (;;) {
        const waiting = queue.shift()
        if (waiting) {
          heard = Date.now()
          return controller.enqueue(waiting)
        }
        if (over) {
          release()
          return controller.close()
        }

        let part: Part
        try {
          const next = await source.read()
          if (next.done && (ended || failed || halt.signal.aborted)) {
            hand(null)
            over = true
            continue
          }
          // Claude's client passes on no end where its server gave none.
          part = next.done
            ? { type: 'finish', finishReason: { unified: 'other', raw: undefined }, usage: NO_USAGE }
            : next.value
          ended ||= part.type === 'finish'
        } catch (failure) {
          if (ended && !failed) {
            hand(null)
            over = true
            continue
          }
          const lost = failed ? { failure } : await recover(inItsOwnWords(failure))
          if (!lost) continue
          if (halt.signal.aborted) {
            release()
            return controller.error(lost.failure)
          }
          if (!failed) report(lost.failure)
          over = true
          continue
        }

        // Every event of the stream as it came, shown or not.
        if (part.type === 'raw') {
          if (Date.now() - heard >= ALIVE_EVERY_MS) {
            heard = Date.now()
            hooks.onAlive?.()
          }
          if (!options.includeRawChunks) continue
        }

        if (part.type === 'error' && !failed) {
          const failure = inItsOwnWords(part.error)
          // One event in a shape nobody expects says nothing about the rest.
          if (unreadable(failure)) {
            garbled ??= failure
            continue
          }
          const lost = await recover(failure)
          if (lost) report(lost.failure)
          continue
        }

        if (part.type === 'reasoning-delta' && !failed && guard.add(part.delta)) {
          console.warn('[model] thinks in circles; stopped')
          const lost = await recover(new InCircles())
          if (lost) {
            report(lost.failure)
            over = true
          }
          continue
        }

        // An answer that is shown cannot be asked for anew.
        if (part.type === 'text-delta' && !failed && replyGuard.add(part.delta)) {
          leave()
          report(markRetried(new Error(i18n.t('chat:transport.replyLoop'))))
          over = true
          continue
        }

        if (
          part.type === 'tool-call' &&
          !part.providerExecuted &&
          recoverToolArgs(part.input) === undefined
        ) {
          halves.push(part)
          continue
        }

        if (part.type === 'finish' && !failed) {
          const { unified, raw } = part.finishReason
          if (raw !== undefined && (raw === 'error' || tellsOfAReply(raw))) {
            const lost = await recover(new Error(raw === 'error' ? BROKEN_OFF : raw))
            if (!lost) continue
            report(lost.failure)
          } else if (raw !== undefined || (unified !== 'other' && unified !== 'error')) {
            finishers.add(finisher)
            if (garbled) console.warn('[model] skipped an unreadable event', garbled)
            const full = filledWindow(patience, finisher, part, most)
            if (
              unified === 'length' &&
              !full &&
              ((await goOnPast(part)) || (await goOnThinking(part)))
            ) {
              continue
            }
            if ((unified === 'stop' || unified === 'tool-calls') && (await askForWords())) continue
          } else if (
            // It just stopped. A model that never says it is done may well have
            // been: only one known to say so was cut off part-way.
            garbled ||
            wholeCalls > 0 ||
            (text + loose).trim() === '' ||
            finishers.has(finisher)
          ) {
            const lost = await recover(garbled ?? new Error(CUT_OFF))
            if (!lost) continue
            if (garbled) report(lost.failure)
          }
        }

        if (part.type !== 'raw') for (const half of halves.splice(0)) hand(half)
        hand(part)
      }
    },
    async cancel(reason) {
      release()
      halt.abort(reason)
      // A source that had already dropped answers with that failure again.
      await source.cancel(reason).catch(() => {})
    },
  })
  return { ...first, stream }
}

const VIEW = Symbol('patient')
type View = (hooks: PatienceHooks) => LanguageModel

const viewOf = (model: LanguageModel): View | undefined =>
  typeof model === 'string' ? undefined : (model as { [VIEW]?: View })[VIEW]

/**
 * `model`, sending with patience. Everything but the two calls passes through,
 * so it still looks like the model it wraps.
 */
export function withPatience(
  model: LanguageModel,
  patience: Patience = {}
): LanguageModel {
  if (typeof model === 'string' || viewOf(model)) return model
  const line: Line = { model: model as LanguageModelV3 }
  const view: View = (hooks) =>
    new Proxy(model as object, {
      get(target, prop, receiver) {
        if (prop === VIEW) return view
        if (prop === 'doStream') {
          return (options: CallOptions) =>
            patientStream(line, patience, hooks, options)
        }
        if (prop === 'doGenerate') {
          return (options: CallOptions) => {
            const request = fresh({ line, patience, hooks, signal: options.abortSignal })
            return withinCredit(request, options.maxOutputTokens, async (maxOutputTokens) => {
              const reply = await persevere(request, (current) =>
                current.doGenerate({ ...toldOf(options, request.fault), maxOutputTokens })
              )
              filledWindow(patience, nameOf(patience, line.model), reply, maxOutputTokens)
              return reply
            })
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    }) as LanguageModel
  return view({})
}

/**
 * The same patient model, telling `hooks` about the requests sent through what
 * is returned. A model is shared -- a subagent uses its parent's -- and each
 * hears only about its own.
 */
export function listening(model: LanguageModel, hooks: PatienceHooks): LanguageModel {
  return viewOf(model)?.(hooks) ?? model
}
