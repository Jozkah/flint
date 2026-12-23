/**
 * What becomes of the thinking in a model's earlier replies when they go back
 * to it with the history.
 *
 * Over Chat Completions it travels as `reasoning_content`, and servers want
 * opposite things of it. With tools in the request, DeepSeek and Kimi refuse
 * every earlier reply that comes without its thinking; Groq, Cerebras and other
 * strict servers refuse every one that comes with it. Which kind a server is
 * shows in its name or in its refusal.
 */
import type { LanguageModelV3Middleware, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { isOwnServer } from '@/lib/remoteSamplingDefaults'
import { memoryOf, type Json, type Quirk } from './serverQuirks'

type Wish = 'back' | 'gone'

type ChatMessage = Json & { role?: string; tool_calls?: unknown }

export type EarlierThinking = Quirk & {
  /** Whether the server asks for it, so that a surface that drops it must not. */
  goesBack(): boolean
}

/**
 * The makers that ask for it. A gateway in front of them does not always pass
 * on why it was refused, so the name has to do.
 */
const ASKS_FOR_IT = /deepseek|kimi|moonshot/i

/**
 * Stands for the thinking of a reply that has none: another model wrote it, or
 * this one did not think. An empty string counts as missing.
 */
const NO_THINKING = ' '

const NOT_TAKEN =
  /not (supported|permitted|allowed|recogni[sz]ed)|unsupported|unrecogni[sz]ed|unknown|unexpected|extra (input|field|propert)|additional propert|invalid (value|type|field|parameter|argument|property)/i
const MISSED = /must be (passed|provided|included|sent)|missing|required/i

function wishIn(refusal: string): Wish | undefined {
  if (!/reasoning[_ ]content/i.test(refusal)) return undefined
  // First: a validator that lists every reading of a message it tried has
  // "field required" for the ones that did not apply.
  if (NOT_TAKEN.test(refusal)) return 'gone'
  return MISSED.test(refusal) ? 'back' : undefined
}

export function chatThinking(server: {
  baseUrl: string | undefined
  modelId: string
  /** The server is known not to take it. */
  strict?: boolean
}): EarlierThinking {
  const memory = memoryOf<Wish>('earlier thinking', server.baseUrl, server.modelId)
  const presumed = (): Wish | undefined => {
    if (server.strict) return 'gone'
    // On the user's own server the model's template decides, and asks for nothing.
    if (isOwnServer(server.baseUrl)) return undefined
    return ASKS_FOR_IT.test(`${server.baseUrl} ${server.modelId}`) ? 'back' : undefined
  }
  const wish = () => memory.get() ?? presumed()

  return {
    goesBack: () => wish() === 'back',
    fit: (body) => {
      const wanted = wish()
      if (!wanted || !Array.isArray(body.messages)) return body
      const messages = body.messages as ChatMessage[]
      const usesTools =
        (Array.isArray(body.tools) && body.tools.length > 0) || messages.some((m) => m?.tool_calls)
      if (wanted === 'back' && !usesTools) return body
      let changed = false
      const fitted = messages.map((message) => {
        if (message?.role !== 'assistant') return message
        if (wanted === 'back') {
          if (message.reasoning_content) return message
          changed = true
          return { ...message, reasoning_content: NO_THINKING }
        }
        if (!('reasoning_content' in message) && !('reasoning' in message)) return message
        changed = true
        const rest = { ...message }
        delete rest.reasoning_content
        delete rest.reasoning
        return rest
      })
      return changed ? { ...body, messages: fitted } : body
    },
    learn: (refusal) => {
      const asked = wishIn(refusal)
      if (!asked || asked === wish()) return false
      memory.set(asked)
      return true
    },
  }
}

/** On the end of thinking that has to be kept, among what its provider says of it. */
export const GOES_BACK = 'flint-goes-back'

/**
 * Marks the thinking a server will ask for again. Cowork and its subagents
 * otherwise leave it out of their history: a long run fills the window faster
 * with it, and most servers do without.
 */
export function marksThinkingThatGoesBack(server: EarlierThinking): LanguageModelV3Middleware {
  return {
    specificationVersion: 'v3',
    wrapStream: async ({ doStream }) => {
      const { stream, ...rest } = await doStream()
      return {
        ...rest,
        stream: stream.pipeThrough(
          new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
            transform(part, controller) {
              controller.enqueue(
                part.type === 'reasoning-end' && server.goesBack()
                  ? { ...part, providerMetadata: { ...part.providerMetadata, [GOES_BACK]: {} } }
                  : part
              )
            },
          })
        ),
      }
    },
  }
}
