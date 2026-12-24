/**
 * The context window Flint actually knows for a model, or null.
 *
 * A generation that stops with `finishReason === 'length'` is either a context
 * overflow or an output cap. Telling them apart needs the window, and the chat
 * route used to assume 32,768 tokens for any model without a `ctx_len`
 * setting -- every custom OpenAI-compatible endpoint, which has none. A 128k
 * model cut off by its output cap at 30k then raised the out-of-context banner;
 * an 8k model that genuinely overflowed did not (janhq/jan#8669,
 * janhq/jan#8760).
 *
 * This resolves the window the same way the capability display does (AH-195):
 * the user's own setting, unless the server has since named a smaller window,
 * then what the server said when it last refused a request, then what the
 * provider describes, then the bundled table. A window nobody knows stays null,
 * and a null window is never a context-limit verdict.
 */
import { resolveModelCapabilities } from '@/lib/modelCapabilities'
import { serverReportedLimit } from '@/lib/contextLimitRecovery'
import { modelMetadata, modelOverride } from '@/lib/modelLimits'
import { listedWindow } from '@/lib/listedWindows'
import { endpointScope } from '@/lib/endpointDiagnostics'

type ModelLike = { id?: string | null; settings?: unknown } & Record<
  string,
  unknown
>
type ProviderLike = { provider?: string; base_url?: string } & Record<
  string,
  unknown
>

export function knownContextWindow(
  model: ModelLike | null | undefined,
  provider: ProviderLike | null | undefined
): number | null {
  return knownContextWindowDetail(model, provider).tokens
}

/** The same window with where it came from, so a family guess can be told apart. */
export function knownContextWindowDetail(
  model: ModelLike | null | undefined,
  provider: ProviderLike | null | undefined
): { tokens: number | null; bundled: boolean } {
  const modelId = model?.id
  if (!modelId) return { tokens: null, bundled: false }
  // Split as the capability hook does: the settings block is the user's
  // decision, the rest is what the provider said.
  const metadata = modelMetadata(model)
  const learned = serverReportedLimit({
    provider: provider?.provider ?? '',
    baseUrl: provider?.base_url ?? '',
    model: modelId,
  })
  const caps = resolveModelCapabilities({
    modelId,
    override: modelOverride(model),
    serverReported: learned ? { n_ctx: learned.contextTokens } : null,
    providerMetadata: metadata,
    providerDefault: provider ?? null,
  })
  // What the endpoint's own model list (or `/props`) said beats a family
  // guess from the bundled table and an unknown: a custom llama-server that
  // reports `meta.n_ctx` was asked for a window it had already stated.
  if (caps.contextTokens == null || caps.source === 'bundled') {
    const listed = listedWindow(provider?.base_url, modelId)
    if (listed != null) return { tokens: listed, bundled: false }
  }
  return {
    tokens: caps.contextTokens,
    bundled: caps.source === 'bundled',
  }
}

/** The window somebody stated for this model: a guess from its name is null. */
export function statedContextWindow(
  model: ModelLike | null | undefined,
  provider: ProviderLike | null | undefined
): number | null {
  const known = knownContextWindowDetail(model, provider)
  return known.bundled ? null : known.tokens
}

/**
 * Whether a guess from the model's name is worth planning a conversation for.
 *
 * On a server of the user's own it is: one that states no window may cut a long
 * prompt without a word, so compacting at the usual size is the smaller mistake.
 * A hosted model mostly takes far more than the guess (32,768 for every Qwen3),
 * and refuses what it cannot take, which is recovered from.
 */
export function guessIsPlannedFor(provider: ProviderLike | null | undefined): boolean {
  return endpointScope(provider?.base_url) !== 'public'
}

/**
 * Providers whose context window Flint itself sets when it loads the model.
 *
 * For these, raising the model's context size and reloading gives the next
 * request a bigger window. For every other provider the window belongs to the
 * server: raising a number in Flint's settings changes nothing that is sent, so
 * offering "Increase Context Size" there promised a fix that could not work
 * (janhq/jan#8760).
 */
const RESIZABLE_CONTEXT_PROVIDERS = new Set<string>(['llamacpp', 'mlx'])

export function contextIsResizable(providerId: string | null | undefined): boolean {
  return !!providerId && RESIZABLE_CONTEXT_PROVIDERS.has(providerId)
}

/** Whether a length stop at `totalTokens` means the window was exhausted. */
export function stoppedAtContextLimit(
  totalTokens: number,
  window: number | null
): boolean {
  return window != null && window > 0 && totalTokens >= window * 0.9
}
