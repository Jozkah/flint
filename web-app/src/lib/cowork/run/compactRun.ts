import type { UIMessage } from 'ai'
import {
  clipToolResultsToFit,
  compactHistory,
  compactionTriggerTokens,
  compactionWindow,
  compactToFit,
  estimateHistoryTokens,
  DEFAULT_COMPACT_THRESHOLD,
  DEFAULT_KEEP_RECENT,
  TRIM_HEADROOM_SHARE,
  leastToSumUp,
  shortenOldResults,
  stepsSinceSummary,
  type CompactionPlan,
} from '@/lib/compaction'
import {
  compactThresholdFor,
  replyReserve,
  summaryTokensIn,
  type CompactionPolicy,
} from '@/lib/compactionPolicy'
import { isAcpProvider } from '@/lib/acp/acpAgents'
import { contextSafetyMargin } from '@/lib/context-manager'
import { isLocalChatServer } from '@/lib/chat/transport/localServer'
import { parseServerContextLimit, serverReportedLimit } from '@/lib/contextLimitRecovery'
import { learnServerLimit } from '@/lib/runningWindow'
import { accountedTotal, type ContextAccounting } from '@/lib/coworkReadiness'
import { replyReserveFor } from '@/lib/coworkBudget'
import { assertEstimatedContextFits, ContextEstimate } from '@/lib/contextEstimate'
import { contextIsResizable, guessIsPlannedFor } from '@/lib/knownContextWindow'
import { summaryInPlace, type AskModel } from './summaryInPlace'
import { UnfittableRequestError } from './unfittable'
import type { CoworkChatTransport } from '@/lib/coworkTransport'
import { recordLifecycle } from '@/lib/toolActivity'
import { useModelProvider } from '@/hooks/useModelProvider'
import type { CoworkTurn } from '@/types/coworkSession'

/**
 * What one run's compaction reads and writes, named rather than closed over
 * (the route's `runRequest` used to hold all of it in scope).
 */
export type CompactRunContext = {
  sid: string
  runId: string
  autoCompact: boolean
  /** The configured window; null when the model does not name one. */
  runWindow: number | null | undefined
  compactionPolicy: CompactionPolicy
  selectedProvider: string
  selectedModelId: string
  transport: Pick<CoworkChatTransport, 'measureContext'> &
    Partial<Pick<CoworkChatTransport, 'toolsFor' | 'replyCap' | 'estimateRatio' | 'askedOf'>>
  summarize: Parameters<typeof compactHistory>[1]['summarize']
  /** A window learned from a server refusal, shared with the summarizer. */
  getLearnedWindow: () => number | null
  setLearnedWindow: (tokens: number, msgs: UIMessage[]) => void
  setCompacting: (on: boolean) => void
  pushLive: (turns: CoworkTurn[]) => void
}

/** How many steps a summary has to last for the next one to be worth it. */
const SUMMARY_LASTS = 5

/** The `compact` hook a run hands the runner: null keeps history as it is. */
export function createCompactRun(ctx: CompactRunContext) {
  // What the request now under way was reckoned at, and the last one before it
  // that the server took.
  let reckoned = 0
  let taken = 0
  // How many tokens the server counts for one of ours, for a subagent: its
  // transport does not compare the two.
  const counts = new ContextEstimate()
  return async (
    msgs: UIMessage[],
    why: 'threshold' | 'context-error',
    signal: AbortSignal,
    failure?: unknown,
    counted?: number,
    ask?: AskModel
  ): Promise<UIMessage[] | null> => {
    const { runWindow, compactionPolicy } = ctx
    const planned = effectiveWindow(runWindow, ctx.getLearnedWindow())
    const endpoint = {
      provider: ctx.selectedProvider ?? '',
      baseUrl: baseUrlOf(ctx.selectedProvider),
      model: ctx.selectedModelId,
    }
    // Fewer tools are sent to a smaller window. When that is all it takes, the
    // conversation goes out again as it is.
    let fewerTools = false
    // How much more the server counted than this app does.
    let short = 1
    if (why === 'context-error') {
      const limit = parseServerContextLimit(
        (failure as { data?: unknown } | null)?.data ?? null,
        failure instanceof Error ? failure.message : String(failure ?? '')
      )
      const asked = ctx.transport.askedOf ?? { ...endpoint, standsIn: false }
      // Nothing is wrong with the conversation for the run's own model. What is
      // too much for one that stands in for it is left out of what that one gets.
      if (limit && asked.standsIn) {
        learnServerLimit(asked, limit)
        return msgs
      }
      // Learned when no window was known, and also when the server enforces a
      // smaller one than the run planned against: a provider can list 262,144
      // for a model its server runs at 200,000, and only the refusal says so.
      if (limit && (runWindow == null || limit.contextTokens < runWindow)) {
        const sent = toolCount(ctx, msgs, planned)
        const before = sizeOf(ctx.transport.measureContext(msgs, planned), msgs).size
        short = Math.max(1, (limit.requestTokens ?? limit.contextTokens) / before)
        ctx.setLearnedWindow(limit.contextTokens, msgs)
        fewerTools = toolCount(ctx, msgs, limit.contextTokens) < sent
        learnServerLimit(asked, limit)
      }
    } else {
      // The last reply may have ended because the window was full.
      const found = serverReportedLimit(endpoint)?.contextTokens
      if (found && found < (planned ?? Infinity)) ctx.setLearnedWindow(found, msgs)
    }
    if (!ctx.autoCompact) return fewerTools ? msgs : null
    const refused = why === 'context-error'
    if (!refused) {
      taken = reckoned
      counts.observe(ctx.selectedModelId, taken, counted)
    }
    const known = effectiveWindow(runWindow, ctx.getLearnedWindow())
    const now = ctx.transport.measureContext(msgs, known)
    const { fixedTokens, size } = sizeOf(now, msgs)
    const window = compactionWindow(now.budget.known === false ? null : now.budget.tokens)
    const ratio = ctx.transport.estimateRatio?.() ?? counts.ratio(ctx.selectedModelId)
    const { ceiling, trigger } = limitsFor(window, fixedTokens, ratio, ctx)
    reckoned = size
    // Asked before every request, so nothing has to be held back for what the
    // next step may bring: that is measured before it is sent.
    if (!refused && size < trigger) return null
    // Where the fixed part alone passes the trigger of a small window, every
    // step would be folded.
    const least = refused ? 0 : leastToSumUp(compactionPolicy.summaryMaxTokens, msgs)
    if (size - fixedTokens <= least) return null
    if (fewerTools && size * short < trigger) return msgs
    // When the fixed part (system prompt and tools) is most of the window,
    // summarizing the conversation cannot make the request fit: stop with
    // what is large instead of sending a summary request and the same prompt.
    if (refused && known != null) assertConversationCanHelp(ctx, msgs, known)
    // A request that was refused did not fit, whatever its estimate says: aim
    // well under what it measured. Otherwise leave room for more than the next
    // step, or that one would call for another summary.
    const target = refused
      ? Math.min(trigger, Math.floor(size * 0.6))
      : fixedTokens + Math.floor(Math.max(0, trigger - fixedTokens) / 2)
    // A summary is worth its request where the run gets on with it for a while. Where
    // the last one did not last, what old calls came back with goes first. And the
    // newest step can fill a small window by itself: then its results share the room,
    // since a summary of the little beside them helps nobody.
    const most = refused ? Math.min(ceiling, target) : ceiling
    const shorter = shortenOldResults(
      msgs,
      stepsSinceSummary(msgs) < SUMMARY_LASTS ? size - target : 0
    )
    const worth = (trigger - fixedTokens) / 4
    const fitting =
      shorter.beside <= worth
        ? clipToolResultsToFit(shorter.messages, Math.max(1000, most - fixedTokens)).messages
        : shorter.messages
    if (fitting !== msgs) {
      const left = sizeOf(ctx.transport.measureContext(fitting, known), fitting).size
      if (shorter.beside <= worth ? left <= most : left < (refused ? target : trigger)) {
        reckoned = left
        return fitting
      }
    }
    // The model that is to go on writes the summary where it has everything in
    // front of it. Not an external agent, which works on whatever it is asked,
    // nor one that stands in, which may not have been given all of it.
    const asks = ask && !isAcpProvider(ctx.selectedProvider)
    const summaryTokens = asks
      ? summaryTokensIn(window, compactionPolicy)
      : compactionPolicy.summaryMaxTokens
    const inPlace = async (plan: CompactionPlan) => {
      const reads = fixedTokens + estimateHistoryTokens(plan.summarize)
      // What the server took before it takes again, whatever that comes to.
      const fits = reads <= Math.max(taken, refused ? 0 : ceiling)
      const standsIn = () => !!ctx.transport.askedOf?.standsIn
      if (!asks || !fits || standsIn()) return null
      const summary = await summaryInPlace(plan, ask, summaryTokens)
      return standsIn() ? null : summary
    }
    ctx.setCompacting(true)
    let result: Awaited<ReturnType<typeof compactHistory>>
    try {
      const keepRecent = compactionPolicy.keepRecent || DEFAULT_KEEP_RECENT
      result = await compactToFit(msgs, {
        // The current turn is kept whole when that is enough. A run is one
        // long turn, so more often the cut has to fall inside it.
        cuts: [
          { keepRecent, splitTurn: false },
          { keepRecent, splitTurn: true },
          { keepRecent: Math.max(2, Math.floor(keepRecent / 2)), splitTurn: true },
          { keepRecent: 1, splitTurn: true },
        ],
        trigger: target,
        fixedTokens,
        summaryMaxTokens: summaryTokens,
        least,
        compact: (history, cut) =>
          compactHistory(history, {
            inPlace,
            summarize: ctx.summarize,
            ...cut,
            reason: why,
            signal,
          }),
      })
    } finally {
      ctx.setCompacting(false)
    }
    // No summary shrinks the newest thing in the conversation: one result can
    // fill a small window by itself. It keeps its head and tail.
    const clipped = clipToolResultsToFit(
      result?.messages ?? msgs,
      Math.max(1000, most - fixedTokens)
    )
    if (!result && clipped.clippedCount === 0) return fewerTools ? msgs : null
    reckoned = fixedTokens + estimateHistoryTokens(clipped.messages)
    // A compacted request still over the window would only be refused again:
    // end the run with the breakdown rather than resend it.
    if (refused && known != null) assertFits(ctx, clipped.messages, known)
    if (result) {
      ctx.pushLive([{ role: 'assistant', content: '', compaction: result.record }])
    }
    void recordLifecycle(
      { session: ctx.sid, run: ctx.runId, source: 'cowork' },
      {
        id: `compaction:${ctx.runId}:${result?.record.at ?? Date.now()}`,
        lifecycle: 'compaction',
        phase: 'succeeded',
        summary: [
          ...(result
            ? [`Compacted ${result.record.summarizedCount} messages into a summary`]
            : []),
          ...(clipped.clippedCount > 0
            ? [`Shortened ${clipped.clippedCount} tool results to fit the context window`]
            : []),
        ].join('. '),
      }
    )
    return clipped.messages
  }
}

const baseUrlOf = (provider: string): string =>
  (useModelProvider.getState().getProviderByName(provider)?.base_url as string) ?? ''

/**
 * What a request weighs, and how much of that is not conversation. The larger
 * of two estimates: the one shown to the user, and the one the transport trims
 * by, which would otherwise cut the history before it could be summarized.
 */
function sizeOf(now: ContextAccounting, msgs: UIMessage[]) {
  const c = now.categories
  const fixedTokens = [c.instructions, c.skills, c.repositoryMap, c.tools].reduce(
    (sum, part) => sum + (part.known === false ? 0 : part.tokens),
    0
  )
  return {
    fixedTokens,
    size: Math.max(
      accountedTotal(now).tokens,
      fixedTokens + estimateHistoryTokens(msgs)
    ),
  }
}

/**
 * The most a request may weigh, and where compaction starts, in the tokens this
 * app counts: `actual` of the server's are fewer of them where it counts more,
 * `ratio` for each.
 */
function limitsFor(actual: number, fixedTokens: number, ratio: number, ctx: CompactRunContext) {
  const window = Math.floor(actual / ratio)
  const cap = ctx.transport.replyCap?.()
  const left = actual - contextSafetyMargin(actual, ratio) - Math.ceil(fixedTokens * ratio)
  const reply = replyReserve(
    actual,
    cap,
    ctx.compactionPolicy,
    isLocalChatServer(ctx.selectedProvider, baseUrlOf(ctx.selectedProvider)),
    // Most steps are a short call. Where a reply has to give way, it does so to
    // a quarter of what is left: at half of it a run was summed up at every
    // step, with a third of its window unused.
    cap && cap <= left / 2 ? left : left / 2
  )
  const reserve = Math.ceil(reply / ratio) + contextSafetyMargin(window, ratio)
  return {
    ceiling: Math.floor((window - reserve) * TRIM_HEADROOM_SHARE),
    trigger: compactionTriggerTokens(
      window,
      reserve,
      compactThresholdFor(ctx.compactionPolicy, DEFAULT_COMPACT_THRESHOLD)
    ),
  }
}

/** The smaller of the planned and learned windows, when either is known. */
export function effectiveWindow(
  planned: number | null | undefined,
  learned: number | null
): number | null {
  const valid = [planned, learned].filter((n): n is number => n != null && n > 0)
  return valid.length ? Math.min(...valid) : null
}

/** How far over the window an estimate must be before it is trusted to refuse. */
const CLEARLY_OVER = 1.1

const toolCount = (ctx: CompactRunContext, msgs: UIMessage[], window: number | null) =>
  Object.keys(ctx.transport.toolsFor?.(msgs, window) ?? {}).length

function partsOf(ctx: CompactRunContext, msgs: UIMessage[], window: number) {
  const { categories: c } = ctx.transport.measureContext(msgs, window)
  const n = (v: (typeof c)['tools']) => (v.known === false ? 0 : v.tokens)
  return {
    systemPrompt: n(c.instructions) + n(c.skills) + n(c.repositoryMap),
    tools: n(c.tools),
    toolCount: toolCount(ctx, msgs, window),
    history: n(c.conversation),
    latest: 0,
  }
}

/** What gives the run's model more room: whoever runs it sets its window. */
function roomFor(provider: string): string {
  if (contextIsResizable(provider)) return "raise this model's Context Size in its settings"
  return guessIsPlannedFor(useModelProvider.getState().getProviderByName(provider))
    ? 'start its server with a larger context window (the context length in Ollama and LM Studio)'
    : 'pick a model with a larger context window'
}

function refuse(
  ctx: CompactRunContext,
  breakdown: ReturnType<typeof partsOf>,
  window: number,
  reserve: number
): never {
  const total = breakdown.systemPrompt + breakdown.tools + breakdown.history
  try {
    assertEstimatedContextFits(total, 1, window, reserve, {
      source: 'the server that refused the request',
      breakdown,
      strict: true,
      room: roomFor(ctx.selectedProvider),
    })
  } catch (e) {
    throw new UnfittableRequestError(e instanceof Error ? e.message : String(e))
  }
  // Under the window by the estimate, but the server refused it anyway.
  throw new UnfittableRequestError(
    `The server refused the request for its length (window ${window.toLocaleString('en-US')} tokens). ` +
      'Turn off MCP servers or tools this conversation does not need, or start a new conversation.'
  )
}

function assertConversationCanHelp(
  ctx: CompactRunContext,
  msgs: UIMessage[],
  window: number
): void {
  const b = partsOf(ctx, msgs, window)
  const reserve = replyReserveFor(window)
  if (b.systemPrompt + b.tools + reserve > window) {
    refuse(ctx, b, window, reserve)
  }
}

function assertFits(ctx: CompactRunContext, msgs: UIMessage[], window: number): void {
  const b = partsOf(ctx, msgs, window)
  const reserve = replyReserveFor(window)
  // The measure is an estimate: refuse only when it is clearly over, and
  // otherwise let the runner's single resend find out.
  if (b.systemPrompt + b.tools + b.history + reserve > window * CLEARLY_OVER) {
    refuse(ctx, b, window, reserve)
  }
}
