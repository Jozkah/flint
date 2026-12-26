/**
 * Hidden internal utility agents. AH-208.
 *
 * Titling a conversation and summarising one for compaction are model calls
 * Flint makes for itself. They run through here so that three things hold for
 * every one of them:
 *
 * - **No authority.** The call is made with no tools and `toolChoice: 'none'`,
 *   and this function has no parameter through which a tool, a grant or a
 *   write root could be passed. It cannot read a file or run a command.
 * - **Not shown as an agent.** Nothing here touches the tool timeline, the
 *   activity panel or the agent lists.
 * - **Still accountable.** Every invocation -- succeeded, failed or cancelled
 *   -- is recorded in `audit/utility-agents.jsonl` with its kind, session,
 *   model, duration and token counts. Never its prompt or its output.
 */
import { generateText, type LanguageModel, type ModelMessage } from 'ai'
import { invokeCommand as invoke } from '@/lib/backend'
import { estimateTokens } from '@/lib/context-manager'
import { stripSummaryScaffolding } from '@/lib/summaryText'

export type UtilityKind = 'title' | 'summary' | 'classify' | 'describe' | 'btw'

export type UtilityRequest = {
  kind: UtilityKind
  session: string
  model: LanguageModel
  /** For the record only. */
  modelId: string
  system?: string
  messages: ModelMessage[]
  maxOutputTokens: number
  abortSignal?: AbortSignal
  /** Retries the SDK makes on a failure. Defaults to its own (2). */
  maxRetries?: number
  /** Told when the answer stopped at `maxOutputTokens` instead of ending. */
  onTruncated?: () => void
}

/** Models whose thinking has left no room for the answer under a limit. */
export const thinksFirst = new Set<string>()

/** Whether an answer that was cut off lacks what thinking took of its limit. */
function thoughtTooLong(
  { text, reasoningText, usage }: Awaited<ReturnType<typeof generateText>>,
  limit: number
): boolean {
  const answer = stripSummaryScaffolding(text)
  if (!answer) return true
  const thought =
    reasoningText || usage?.outputTokenDetails?.reasoningTokens || answer !== text.trim()
  return !!thought && estimateTokens(answer) < limit
}

let seq = 0
const nextId = () => `util-${Date.now().toString(36)}-${(seq++).toString(36)}`

function record(entry: {
  id: string
  kind: UtilityKind
  session: string
  model: string
  outcome: 'succeeded' | 'failed' | 'cancelled'
  durationMs: number
  promptTokens?: number
  completionTokens?: number
}): void {
  void invoke('utility_agent_record', {
    record: {
      v: 1,
      at: new Date().toISOString(),
      id: entry.id,
      kind: entry.kind,
      session: entry.session,
      model: entry.model,
      outcome: entry.outcome,
      durationMs: entry.durationMs,
      promptTokens: entry.promptTokens ?? null,
      completionTokens: entry.completionTokens ?? null,
      toolsOffered: false,
    },
  }).catch(() => {
    // Accounting never fails the call it describes; outside Tauri there is
    // nowhere to write.
  })
}

/** Undefined until one of the requests said how much it used. */
const plus = (sum: number | undefined, used: number | undefined) =>
  used === undefined ? sum : (sum ?? 0) + used

/**
 * Run a utility call. Resolves to the text, or throws what `generateText`
 * threw after recording it -- callers keep their own fallbacks.
 */
export async function runUtilityAgent(req: UtilityRequest): Promise<string> {
  const id = nextId()
  const started = Date.now()
  let promptTokens: number | undefined
  let completionTokens: number | undefined
  const ask = async (maxOutputTokens?: number) => {
    const result = await generateText({
      model: req.model,
      ...(req.system ? { system: req.system } : {}),
      messages: req.messages,
      maxOutputTokens,
      abortSignal: req.abortSignal,
      ...(req.maxRetries !== undefined ? { maxRetries: req.maxRetries } : {}),
      // Explicit, so a default elsewhere can never hand this call a tool.
      tools: undefined,
      toolChoice: 'none',
    })
    promptTokens = plus(promptTokens, result.usage?.inputTokens)
    completionTokens = plus(completionTokens, result.usage?.outputTokens)
    return result
  }
  try {
    // Most servers count thinking toward the limit, and a model that thinks
    // first can use it up before it has written all of its answer, or any.
    // Asked without one, it has the room its server gives any reply. A title is
    // not worth that: its caller makes one up from the conversation.
    const free = req.kind !== 'title' && thinksFirst.has(req.modelId)
    let result = await ask(free ? undefined : req.maxOutputTokens)
    if (
      !free &&
      req.kind !== 'title' &&
      result.finishReason === 'length' &&
      thoughtTooLong(result, req.maxOutputTokens)
    ) {
      thinksFirst.add(req.modelId)
      result = await ask()
    }
    record({
      id,
      kind: req.kind,
      session: req.session,
      model: req.modelId,
      outcome: 'succeeded',
      durationMs: Date.now() - started,
      promptTokens,
      completionTokens,
    })
    if (result.finishReason === 'length') req.onTruncated?.()
    return result.text
  } catch (error) {
    const cancelled =
      req.abortSignal?.aborted || (error as Error)?.name === 'AbortError'
    record({
      id,
      kind: req.kind,
      session: req.session,
      model: req.modelId,
      outcome: cancelled ? 'cancelled' : 'failed',
      durationMs: Date.now() - started,
      promptTokens,
      completionTokens,
    })
    throw error
  }
}
