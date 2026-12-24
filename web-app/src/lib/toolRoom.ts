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

/** Tokens of `window` there are for tools beside instructions of `prompt` tokens. */
export function roomForTools(window: number, prompt: number): number {
  return window - Math.floor(window * CONVERSATION_SHARE) - replyReserveFor(window) - prompt
}

/**
 * The groups that stay where there are `room` tokens for all of them. What is
 * in use goes last, and of the others the largest first, so that most of them stay.
 */
export function groupsThatFit<G>(
  sizes: ReadonlyMap<G, number>,
  room: number,
  inUse: ReadonlySet<G>
): Set<G> {
  const kept = new Set(sizes.keys())
  let taken = [...sizes.values()].reduce((sum, size) => sum + size, 0)
  const order = [...sizes].sort(
    ([a, sizeA], [b, sizeB]) => Number(inUse.has(a)) - Number(inUse.has(b)) || sizeB - sizeA
  )
  for (const [id, size] of order) {
    if (taken <= room) break
    kept.delete(id)
    taken -= size
  }
  return kept
}
