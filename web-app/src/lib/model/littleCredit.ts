/**
 * Requests refused over a credit that is small but not used up.
 *
 * OpenRouter sets aside what a reply could cost at most: all a model can write,
 * where the request does not say how long the reply may be. It then refuses a
 * chat whose answer would have cost a hundredth of what is left.
 */
import { i18n } from '@/i18n/react-i18next-compat'
import { failureFacts } from '@/lib/runRetry'

/** Below this a reply is no reply, and the user is better told to add credit. */
const LEAST = 512
/** Tried first where the refusal names no figure. */
const GUESS = 8_192
/** What replies seldom come to, so a limit above it goes unnoticed. */
const PLENTY = 4_096

/**
 * How long a reply may be for the credit there is, or undefined when that is not
 * what the request was refused for, or nothing could be paid with it.
 * `limit` is what the request said itself, if it did.
 */
export function affordableReply(refusal: unknown, limit: number | undefined): number | undefined {
  const { retryAfter, message } = failureFacts(refusal)
  if (retryAfter) return undefined
  const named = /can only afford (\d[\d,]*)/i.exec(message ?? '')?.[1]
  const body = (refusal as { responseBody?: unknown } | null)?.responseBody
  // With something to spare: other requests are paid from the same credit.
  const most = named
    ? Math.floor(Number(named.replaceAll(',', '')) * 0.95)
    : /weight_exceeds_budget/.test(String(body))
      ? Math.min(GUESS, Math.floor((limit ?? Infinity) / 2))
      : NaN
  return most >= LEAST && most < (limit ?? Infinity) ? most : undefined
}

const told = new Set<string>()

/** Says once why replies may break off, where they can be expected to. */
export function tellOfLittleCredit(modelId: string, most: number): void {
  if (most >= PLENTY || told.has(modelId)) return
  told.add(modelId)
  void import('sonner')
    .then(({ toast }) =>
      toast.warning(i18n.t('chat:transport.littleCredit', { model: modelId, tokens: most }))
    )
    .catch(() => console.warn('[model] credit for', most, 'tokens left:', modelId))
}
