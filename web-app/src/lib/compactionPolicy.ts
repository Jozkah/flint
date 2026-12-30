import { invokeCommand as invoke } from '@/lib/backend'
import { MIN_REPLY_RESERVE } from '@/lib/coworkBudget'

/**
 * The one compaction policy (AH-076), as the backend resolves it: defaults,
 * then the user's `<data folder>/compaction.json`, then the project's. The chat
 * transport, the desktop agent loop and the CLI all read the same file, so a
 * conversation compacts at the same point whichever surface it is open in.
 */
export type CompactionStrategy = 'summarize' | 'trim'
export type CompactionOrigin = 'default' | 'user' | 'project'

export type CompactionPolicy = {
  auto: boolean
  reserveTokens: number
  keepRecent: number
  strategy: CompactionStrategy
  summaryMaxTokens: number
  /** Compact at this % of the context window; 0 keeps the built-in trigger. */
  compactAtPercent: number
  origins: {
    auto: CompactionOrigin
    reserveTokens: CompactionOrigin
    keepRecent: CompactionOrigin
    strategy: CompactionOrigin
    summaryMaxTokens: CompactionOrigin
    compactAtPercent: CompactionOrigin
  }
}

/** A user-scope edit: only the fields being set. */
export type CompactionLayer = Partial<
  Pick<CompactionPolicy, 'auto' | 'reserveTokens' | 'keepRecent' | 'strategy' | 'summaryMaxTokens' | 'compactAtPercent'
  >
>

export const DEFAULT_COMPACTION_POLICY: CompactionPolicy = {
  auto: true,
  reserveTokens: 16384,
  keepRecent: 8,
  strategy: 'summarize',
  summaryMaxTokens: 512,
  compactAtPercent: 0,
  origins: {
    auto: 'default',
    reserveTokens: 'default',
    keepRecent: 'default',
    strategy: 'default',
    summaryMaxTokens: 'default',
    compactAtPercent: 'default',
  },
}

/** Range a chosen compaction point must fall in (`compaction_policy.rs`). */
export const MIN_COMPACT_AT_PERCENT = 50
export const MAX_COMPACT_AT_PERCENT = 95

/** A chosen percentage forced into range; 0 (automatic) stays 0. */
export function clampCompactAtPercent(percent: number): number {
  if (!Number.isFinite(percent) || percent <= 0) return 0
  return Math.min(MAX_COMPACT_AT_PERCENT, Math.max(MIN_COMPACT_AT_PERCENT, Math.round(percent)))
}

/**
 * Share of the window at which to compact: the user's percentage, or
 * `fallback` (the built-in trigger) when it is automatic.
 */
export function compactThresholdFor(
  policy: Partial<Pick<CompactionPolicy, 'compactAtPercent'>> | undefined,
  fallback: number
): number {
  const percent = clampCompactAtPercent(policy?.compactAtPercent ?? 0)
  return percent > 0 ? percent / 100 : fallback
}

/** The most a summary runs to unless the user says otherwise, however large the window. */
const MOST_SUMMARY_TOKENS = 4096

/**
 * How long a summary may run to where its model has the whole conversation in
 * front of it. A large window folds more than the usual 512 tokens can hold what
 * was found in: a hundredth of the window then. What the user has set stays.
 */
export function summaryTokensIn(window: number, policy: CompactionPolicy): number {
  if (policy.origins.summaryMaxTokens !== 'default') return policy.summaryMaxTokens
  return Math.max(policy.summaryMaxTokens, Math.min(MOST_SUMMARY_TOKENS, Math.floor(window / 100)))
}

const inTauri = (): boolean =>
  typeof window !== 'undefined' &&
  !!(window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__

/**
 * Read the effective policy. Outside the desktop there is no backend to ask,
 * and the defaults are what every surface would use there anyway.
 *
 * A file the backend refuses (a value out of range, an unknown field) is
 * thrown, not replaced by defaults: compacting at a point nobody chose is the
 * failure this exists to prevent.
 */
export async function getCompactionPolicy(project?: string | null): Promise<CompactionPolicy> {
  if (!inTauri()) return DEFAULT_COMPACTION_POLICY
  return invoke<CompactionPolicy>('get_compaction_policy', { project: project ?? null })
}

/** Save the user's layer. The backend validates before writing. */
export async function setCompactionPolicy(layer: CompactionLayer): Promise<CompactionPolicy> {
  return invoke<CompactionPolicy>('set_compaction_policy', { layer })
}

type ReservePolicy = Pick<CompactionPolicy, 'reserveTokens'> & {
  origins?: Pick<CompactionPolicy['origins'], 'reserveTokens'>
}

/** Whether the reserve is one the user or the project set. */
const isReserveSet = ({ origins }: ReservePolicy): boolean =>
  origins?.reserveTokens === 'user' || origins?.reserveTokens === 'project'

/** Smallest autocompact buffer: a short reply and one more turn. */
export const MIN_RESERVE_TOKENS = 2048

/**
 * The autocompact buffer kept free in a window this size: a tenth of it, at
 * least 2K, never more than the policy's reserve (the 16K ceiling for big
 * windows) or a quarter of the window. The same rule the backend applies
 * (`scaled_reserve` in compaction_policy.rs), so a 50K local model keeps 5K
 * for the buffer instead of 12.5K and every surface agrees on the number.
 */
export function effectiveReserve(maxContextTokens: number, policy: ReservePolicy): number {
  // A reserve the user or the project set is theirs: only the built-in
  // default is scaled down for a small window (`reserve_buffer` in Rust).
  if (isReserveSet(policy)) {
    return Math.min(policy.reserveTokens, Math.floor(maxContextTokens / 4))
  }
  const scaled = Math.max(MIN_RESERVE_TOKENS, Math.floor(maxContextTokens / 10))
  return Math.min(policy.reserveTokens, scaled, Math.floor(maxContextTokens / 4))
}

/** Output headroom for a request: the model's cap or the reserve, whichever is larger. */
export function outputHeadroom(
  maxContextTokens: number,
  maxOutputTokens: number,
  policy: Pick<CompactionPolicy, 'reserveTokens'>
): number {
  // A hosted model's reply room is not the autocompact buffer: it keeps the
  // policy reserve, up to a quarter of the window, as before.
  const hostedReserve = Math.min(policy.reserveTokens, Math.floor(maxContextTokens / 4))
  return Math.max(maxOutputTokens, hostedReserve)
}

/** Room for a hosted model's reply when nobody capped it. */
const HOSTED_REPLY_RESERVE = 2048
/** Above this, a local model's reply is given its own cap, not more. */
const LOCAL_REPLY_RESERVE = 2048
const LOCAL_REPLY_FRACTION = 0.1

/**
 * A reply cap as far as the window leaves it a meaning.
 *
 * Many models are listed with a reply as long as their whole window (Kimi K3,
 * Grok 4.7, gpt-oss on most hosts), and a server can run one in a smaller
 * window than its cap. Room kept free for all of it left none for the message
 * being answered, and a server that counts the cap with the message refuses
 * both. One that the window reaches first caps nothing, and no reply is given
 * more than half of the window.
 */
export function replyCapWithin(
  window: number,
  cap: number | undefined
): number | undefined {
  if (!cap || cap <= 0 || !(window > 0)) return cap
  return cap < window ? Math.min(cap, Math.floor(window / 2)) : undefined
}

/**
 * Room kept free for the reply. A local or self-hosted model (llama.cpp, a
 * server on this machine) keeps only what the user capped its reply at, or
 * min(2048, 10% of the window): an 8K reserve on a 32K model threw away a
 * quarter of the window. A larger reserve the user or the project set is kept
 * all the same. Hosted models keep `outputHeadroom` as before, which is never
 * more than a quarter of the window that nobody asked for.
 *
 * `left` is what the window has left beside what every request carries (the
 * system prompt and the tools). Where that is most of it, a long reply gives way:
 * with no room for the conversation there is nothing to reply to.
 */
export function replyReserve(
  maxContextTokens: number,
  maxOutputTokens: number | undefined,
  policy: ReservePolicy,
  local: boolean,
  left: number = maxContextTokens
): number {
  const wanted = wantedReserve(maxContextTokens, maxOutputTokens, policy, local)
  if (!(maxContextTokens > 0)) return wanted
  return Math.min(wanted, Math.max(MIN_REPLY_RESERVE, Math.floor(left / 2)))
}

function wantedReserve(
  maxContextTokens: number,
  maxOutputTokens: number | undefined,
  policy: ReservePolicy,
  local: boolean
): number {
  const userCap = replyCapWithin(maxContextTokens, maxOutputTokens) || undefined
  if (local) {
    const reply =
      userCap ?? Math.min(LOCAL_REPLY_RESERVE, Math.floor(maxContextTokens * LOCAL_REPLY_FRACTION))
    return isReserveSet(policy) ? Math.max(reply, effectiveReserve(maxContextTokens, policy)) : reply
  }
  return outputHeadroom(
    maxContextTokens,
    userCap ?? Math.min(HOSTED_REPLY_RESERVE, Math.floor(maxContextTokens / 4)),
    policy
  )
}
