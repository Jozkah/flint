import { isContextLengthError, withoutMiddle } from '@/lib/compaction'
import { contextSafetyMargin, estimateTokens } from '@/lib/context-manager'
import { runUtilityAgent, type UtilityRequest } from '@/lib/utilityAgents'

/** Shorter than this, it is not the material that makes a request too long. */
const LEAST = 1_000

/**
 * `runUtilityAgent` for a request that carries something to read: the work a
 * verifier checks, a diff, a conversation. The longest message holds that, and
 * how long it is has nothing to do with the model that is to read it. So its
 * middle is left out as far as the window asks for, and where the window is not
 * known, half of what is left each time the server refuses it.
 */
export async function runUtilityAgentWithin(
  window: number | null | undefined,
  req: UtilityRequest
): Promise<{ text: string; shortened: boolean }> {
  const texts = req.messages.map(({ content }) => (typeof content === 'string' ? content : ''))
  const at = texts.reduce((best, text, i) => (text.length > texts[best].length ? i : best), 0)
  const material = texts[at]
  let { maxOutputTokens } = req
  let chars = material.length
  if (window) {
    maxOutputTokens = Math.min(maxOutputTokens, Math.floor(window / 2))
    const beside = [req.system ?? '', ...texts.filter((_, i) => i !== at)].join('\n')
    const room =
      window - contextSafetyMargin(window) - maxOutputTokens - estimateTokens(beside)
    const share = room / estimateTokens(material)
    if (share < 1) chars = Math.max(Math.floor(chars * share), LEAST)
  }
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
      chars = Math.max(Math.floor(chars / 2), LEAST)
    }
  }
}
