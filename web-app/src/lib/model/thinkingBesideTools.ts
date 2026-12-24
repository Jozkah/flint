import { i18n } from '@/i18n/react-i18next-compat'
import { failureFacts } from '@/lib/runRetry'
import { memoryOf, type Quirk } from './serverQuirks'

/**
 * OpenAI's models from GPT-5.4 on think and call tools in the same request over
 * the Responses API only. Where a model can be reached over Chat Completions
 * alone, it calls tools without thinking, and one that cannot stop thinking
 * calls none.
 */

const WITHOUT_THINKING = /set reasoning_effort to ['"`]?none/i
const CANNOT_STOP = /(does not support|invalid value:?) ['"`]?none/i

type Server = { baseUrl: string | undefined; modelId: string }
type Known = {
  /** There is no Responses API to go to. */
  bound?: boolean
  /** Whether thinking gives way to tools; false where the model cannot stop it. */
  givesWay?: boolean
}
const knownOf = ({ baseUrl, modelId }: Server) =>
  memoryOf<Known>('thinking beside tools', baseUrl, modelId)

/**
 * Notes that a model can be reached over Chat Completions alone. True when that
 * is news, and the request it refused may go through without thinking.
 */
export function boundToChat(server: Server, refusal?: unknown): boolean {
  const known = knownOf(server)
  const news = !known.get()?.bound
  known.set({ ...known.get(), bound: true })
  return news && WITHOUT_THINKING.test(failureFacts(refusal).message ?? '')
}

/** Has a model answer without thinking where it takes tools only so. */
export function thinkingBesideTools(server: Server): Quirk {
  const known = knownOf(server)
  let news = false
  return {
    fit(body) {
      const offers = Array.isArray(body.tools) && body.tools.length > 0
      return offers && known.get()?.givesWay ? { ...body, reasoning_effort: 'none' } : body
    },
    learn(refusal) {
      const { bound, givesWay } = known.get() ?? {}
      if (bound && givesWay === undefined && WITHOUT_THINKING.test(refusal)) {
        known.set({ bound, givesWay: true })
        news = true
        return true
      }
      if (givesWay && CANNOT_STOP.test(refusal)) {
        known.set({ bound, givesWay: false })
        news = false
        return true
      }
      return false
    },
    settled() {
      if (!news) return
      news = false
      void import('sonner')
        .then(({ toast }) =>
          toast.info(i18n.t('chat:transport.toolsWithoutThinking', { model: server.modelId }))
        )
        .catch(() => console.warn('[model] tools without thinking:', server.modelId))
    },
  }
}
