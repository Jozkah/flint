import { isContextLengthError, withoutMiddle } from '@/lib/compaction'
import { contextSafetyMargin, estimateTokens } from '@/lib/context-manager'
import { parseServerContextLimit } from '@/lib/contextLimitRecovery'
import { failureFacts } from '@/lib/runRetry'
import { runUtilityAgent, type UtilityRequest } from '@/lib/utilityAgents'

/** Shorter than this, it is not the material that makes a request too long. */
const LEAST = 1_000

/**
 * `runUtilityAgent` for a request that carries something to read: the work a
 * verifier checks, a diff, a conversation. The longest message holds that, and
 * how long it is has nothing to do with the model that is to read it. So its
 * middle is left out as far as the window asks for: the one that is known, else
 * the one the server names when it refuses. Where it names none, half of what is
 * left goes each time.
 *
 * `learned` is told a window the server named, for the requests that follow.
 */
export async function runUtilityAgentWithin(
  window: number | null | undefined,
  req: UtilityRequest,
  learned?: (window: number) => void
): Promise<{ text: string; shortened: boolean }> {
  const texts = req.messages.map(({ content }) => (typeof content === 'string' ? content : ''))
  const at = texts.reduce((best, text, i) => (text.length > texts[best].length ? i : best), 0)
  const material = texts[at]
  let { maxOutputTokens } = req
  let chars = material.length
  let known = window ?? Infinity
  /** Makes the request fit into `room` tokens. False when it did already. */
  const fitInto = (room: number): boolean => {
    const before = [chars, maxOutputTokens]
    known = room
    maxOutputTokens = Math.min(maxOutputTokens, Math.floor(room / 2))
    const beside = [req.system ?? '', ...texts.filter((_, i) => i !== at)].join('\n')
    const left = room - contextSafetyMargin(room) - maxOutputTokens - estimateTokens(beside)
    const fits = Math.floor(material.length * (left / estimateTokens(material)))
    chars = Math.min(chars, Math.max(fits, LEAST))
    return chars < before[0] || maxOutputTokens < before[1]
  }
  if (window) fitInto(window)
  for (;;) {
    const shortened = chars < material.length
    const messages = [...req.messages]
    if (shortened) {
      const content = withoutMiddle(
        material,
        chars,
        undefined,
        'here to make it fit, not in the original'
      )
      messages[at] = { ...messages[at], content } as (typeof messages)[number]
    }
    try {
      const text = await runUtilityAgent({ ...req, maxOutputTokens, messages })
      return { text, shortened }
    } catch (error) {
      if (!isContextLengthError(error) || chars <= LEAST) throw error
      const { data } = error as { data?: unknown }
      const named = parseServerContextLimit(data, failureFacts(error).message)?.contextTokens
      if (named && named < known) {
        learned?.(named)
        if (fitInto(named)) continue
      }
      // It names none, or counts more tokens than we do.
      chars = Math.max(Math.floor(chars / 2), LEAST)
    }
  }
}
