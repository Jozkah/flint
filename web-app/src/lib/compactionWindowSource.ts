/**
 * The window auto-compact plans against when the model's own settings name
 * none (a custom OpenAI-compatible model has no `ctx_len`).
 *
 * Best first, each step only when the one before it knows nothing:
 *   1. configured / live    the user's Max Context Tokens, or what the engine or
 *                           a server of the user's own runs the model in
 *                           (`lib/runningWindow.ts`), the smaller of the two
 *   2. provider             what the provider describes for the model
 *                           (`max_model_len` and friends, a window a server
 *                           named when it refused a request)
 *   3. listed               what the endpoint's `/models` list said
 *   4. remembered           the last window this chat showed for this model
 *   5. guess                what models of this name usually have. Nobody said it
 *                           of this one, so it never refuses a request
 *
 * No answer is `source: 'none'` with zero tokens: the caller says so instead
 * of compacting at a percentage of a number nobody has.
 */
import { usableContextValue } from '@/lib/modelCapabilities'

export type CompactionWindowSource =
  | 'configured'
  | 'provider'
  | 'listed'
  | 'remembered'
  | 'guess'
  | 'none'

export type CompactionWindow = {
  tokens: number
  source: CompactionWindowSource
}

export type CompactionWindowInput = {
  /** Window from the user's settings, the engine or the server; 0 when unknown. */
  known: number
  /** What the provider describes for the model (`knownContextWindow`). */
  provider?: number | null
  /** What the endpoint's model list named (`listedWindow`). */
  listed?: number | null
  /** The last window this chat showed for this model. */
  remembered?: number | null
  /**
   * A typical window for the model's family. Last of all: it describes the
   * family, not this server, and a Qwen3 served at 262144 is not a 32768 one.
   */
  bundled?: number | null
}

export function resolveCompactionWindow(input: CompactionWindowInput): CompactionWindow {
  if (input.known > 0) return { tokens: input.known, source: 'configured' }
  const steps: Array<[CompactionWindowSource, number | null | undefined]> = [
    ['provider', input.provider],
    ['listed', input.listed],
    ['remembered', input.remembered],
  ]
  for (const [source, value] of steps) {
    const tokens = usableContextValue(value)
    if (tokens != null) return { tokens, source }
  }
  const bundled = usableContextValue(input.bundled)
  if (bundled != null) return { tokens: bundled, source: 'guess' }
  return { tokens: 0, source: 'none' }
}

type RememberedState = {
  windowById: Record<string, number>
  windowModelById: Record<string, string>
  lastById: Record<string, { window?: number; model?: string }>
}

/**
 * The window this chat last showed, while it is still the model's: a model
 * change recomputes from the new model rather than inheriting the old size.
 */
export function rememberedWindowFor(
  state: RememberedState,
  threadId: string | null | undefined,
  modelId: string | null | undefined
): number | null {
  if (!threadId) return null
  const sameModel = (m?: string) => !m || !modelId || m === modelId
  const learned = state.windowById[threadId]
  if (learned && sameModel(state.windowModelById[threadId])) {
    return usableContextValue(learned)
  }
  const last = state.lastById[threadId]
  if (last && sameModel(last.model)) return usableContextValue(last.window)
  return null
}
