/**
 * How many tools a small window has room for.
 *
 * A request loads the tools of every subject it mentions, and a feature request
 * of fifty words mentions ten: 17,000 tokens of tools, which a 16K model refused
 * before its first step. What has no room waits behind `enable_tools`.
 */
import { replyReserveFor } from '@/lib/coworkBudget'

/** Kept free for the conversation, beside the reply, before a mere word loads more tools. */
const CONVERSATION_SHARE = 1 / 6

/**
 * The least a run can go on in, beside its instructions and tools: a summary of
 * what was done, the last result and a short reply.
 */
export const ROOM_TO_WORK = 1600

/**
 * A tool offered before is not taken away for the lack of this few tokens: the
 * instructions change a little between requests, and a changed set has a local
 * model read the whole prompt again.
 */
export const KEPT_FOR = 256

/** What the conversation is sure to get of `window`, however many tools there are. */
export const roomToTalk = (window: number): number => Math.floor(window * CONVERSATION_SHARE)

/** Tokens of `window` there are for tools beside instructions of `prompt` tokens. */
export function roomForTools(window: number, prompt: number): number {
  return window - roomToTalk(window) - replyReserveFor(window) - prompt
}

/**
 * The groups that stay where there are `room` tokens for all of them. Those of
 * the lowest `rank` go first, and of these the largest, so that most of them stay.
 */
export function groupsThatFit<G>(
  sizes: ReadonlyMap<G, number>,
  room: number,
  rank: (id: G) => number
): Set<G> {
  const kept = new Set(sizes.keys())
  let taken = [...sizes.values()].reduce((sum, size) => sum + size, 0)
  const order = [...sizes].sort(([a, sizeA], [b, sizeB]) => rank(a) - rank(b) || sizeB - sizeA)
  for (const [id, size] of order) {
    if (taken <= room) break
    kept.delete(id)
    taken -= size
  }
  return kept
}
