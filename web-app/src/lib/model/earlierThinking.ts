/**
 * What becomes of the thinking in a model's earlier replies when they go back
 * to it with the history.
 *
 * Over Chat Completions it travels as `reasoning_content`, and servers want
 * opposite things of it. With tools in the request, DeepSeek and Kimi refuse
 * every earlier reply that comes without its thinking; Groq, Cerebras and other
 * strict servers refuse every one that comes with it. Which kind a server is
 * shows in its name or in its refusal.
 *
 * Other makers seal it. What they sealed is good only behind exactly what it
 * was written after: with a tool more or an instruction less in front of it,
 * the newest of their models refuse the conversation for good.
 */
import type { LanguageModelV3Middleware, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { isOwnServer } from '@/lib/remoteSamplingDefaults'
import { memoryOf, type Json, type Quirk } from './serverQuirks'

/** `always`: whether or not there are tools in the request. */
type Wish = 'back' | 'always' | 'gone'

type Server = { baseUrl: string | undefined; modelId: string }

type ChatMessage = Json & { role?: string; tool_calls?: unknown }

export type EarlierThinking = Quirk & {
  /** Whether the server asks for it, so that a surface that drops it must not. */
  goesBack(): boolean
}

/**
 * The makers that ask for it. A gateway in front of them does not always pass
 * on why it was refused, so the name has to do.
 */
const asksForIt = ({ baseUrl, modelId }: Server): boolean =>
  // On the user's own server the model's template decides, and asks for nothing.
  !isOwnServer(baseUrl) && /deepseek|kimi|moonshot/i.test(`${baseUrl} ${modelId}`)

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

const usesTools = ({ tools, messages }: Json): boolean =>
  (Array.isArray(tools) && tools.length > 0) ||
  (Array.isArray(messages) && (messages as ChatMessage[]).some((m) => m?.tool_calls))

/** Thinking as `reasoning_content`. `strict`: the server is known not to take it. */
export function chatThinking(server: Server & { strict?: boolean }): EarlierThinking {
  const memory = memoryOf<Wish>('earlier thinking', server.baseUrl, server.modelId)
  const presumed = server.strict ? 'gone' : asksForIt(server) ? 'back' : undefined
  const wish = () => memory.get() ?? presumed

  return {
    goesBack: () => ['back', 'always'].includes(wish() ?? ''),
    fit: (body) => {
      const wanted = wish()
      if (!wanted || !Array.isArray(body.messages)) return body
      const messages = body.messages as ChatMessage[]
      if (wanted === 'back' && !usesTools(body)) return body
      let changed = false
      const fitted = messages.map((message) => {
        if (message?.role !== 'assistant') return message
        if (wanted !== 'gone') {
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
    learn: (refusal, sent) => {
      const asked = wishIn(refusal)
      const next = asked === 'back' && !usesTools(sent) ? 'always' : asked
      if (!next || next === wish() || (asked === 'back' && wish() === 'always')) return false
      memory.set(next)
      return true
    },
  }
}

/** The seal of a piece of thinking, in whichever protocol; undefined for anything else. */
function sealOf(piece: Json): unknown {
  switch (piece.type) {
    case 'thinking':
      return piece.signature
    case 'redacted_thinking':
      return piece.data
    // OpenRouter's `reasoning_details`.
    case 'reasoning.text':
      return piece.signature
    case 'reasoning.encrypted':
      return piece.data
    // The Responses API.
    case 'reasoning':
      return piece.encrypted_content
    default: {
      // Bedrock's Converse.
      const converse = piece.reasoningContent as
        | { reasoningText?: { signature?: unknown }; redactedReasoning?: { data?: unknown } }
        | undefined
      return converse?.reasoningText?.signature ?? converse?.redactedReasoning?.data
    }
  }
}

/** `body` without the sealed thinking that `refused` picks out. */
function withoutSealed(body: Json, refused: (seal: unknown) => boolean): Json {
  let changed = false
  const sifted = (pieces: unknown): unknown => {
    if (!Array.isArray(pieces)) return pieces
    const kept = (pieces as Json[]).filter((piece) => {
      const seal = sealOf(piece)
      return seal === undefined || !refused(seal)
    })
    if (kept.length === pieces.length) return pieces
    changed = true
    return kept
  }
  if (Array.isArray(body.input)) {
    const input = sifted(body.input)
    return changed ? { ...body, input } : body
  }
  if (!Array.isArray(body.messages)) return body
  const messages = (body.messages as ChatMessage[])
    .map((message) => {
      if (message.role !== 'assistant') return message
      const content = sifted(message.content)
      const details = sifted(message.reasoning_details)
      if (content === message.content && details === message.reasoning_details) return message
      return {
        ...message,
        content,
        ...(details === undefined ? {} : { reasoning_details: details }),
      }
    })
    // A reply that was nothing but thinking: no message may be empty.
    .filter((message, at) => {
      const before = (body.messages as ChatMessage[])[at].content
      return message.content === before || (message.content as unknown[]).length > 0
    })
  return changed ? { ...body, messages } : body
}

/** `body` with a stand-in for the thinking of every reply that comes without. */
function withThinkingBlocks(body: Json): Json {
  if (!Array.isArray(body.messages)) return body
  let changed = false
  const messages = (body.messages as ChatMessage[]).map((message) => {
    const content = message.content as Json[]
    if (
      message.role !== 'assistant' ||
      !Array.isArray(content) ||
      content.some((block) => block.type === 'thinking' || block.type === 'redacted_thinking')
    ) {
      return message
    }
    changed = true
    return {
      ...message,
      content: [{ type: 'thinking', thinking: NO_THINKING, signature: '' }, ...content],
    }
  })
  return changed ? { ...body, messages } : body
}

/** In the words of Claude, of OpenAI, and of servers that speak OpenAI's protocol. */
const SEAL_BROKEN = new RegExp(
  [
    'bound to a different conversation',
    'invalid .?signature.? in .?(redacted_)?thinking',
    'thinking.{0,99}cannot be modified',
    'encrypted.content.{0,99}not (be |yet )?(verified|decrypted|parsed|supported)',
    'invalid_encrypted_content',
    "type .?reasoning.? was provided without",
    // OpenRouter, once it has moved a chat with Gemini to another host.
    'reasoning details to be preserved|corrupted thought signature',
  ].join('|'),
  'i'
)
const BLOCKS_MISSED = /thinking.{0,60}must be passed back|(thinking|reasoning_content).{0,20}is missing/i

/**
 * Sealed thinking. Once refused it stays out: the seal of what the model thinks
 * next covers a conversation without it.
 */
export function sealedThinking(server: Server): EarlierThinking {
  const broken = memoryOf<Set<unknown>>('broken seals', server.baseUrl, server.modelId)
  const missed = memoryOf<boolean>('thinking blocks', server.baseUrl, server.modelId)
  return {
    goesBack: () => missed.get() ?? asksForIt(server),
    fit: (body) => {
      const seals = broken.get()
      const sound = seals ? withoutSealed(body, (seal) => seals.has(seal)) : body
      return missed.get() ? withThinkingBlocks(sound) : sound
    },
    learn: (refusal, sent) => {
      if (SEAL_BROKEN.test(refusal)) {
        const seals = new Set(broken.get())
        const before = seals.size
        withoutSealed(sent, (seal) => {
          seals.add(seal)
          return false
        })
        broken.set(seals)
        return seals.size > before
      }
      if (!BLOCKS_MISSED.test(refusal) || missed.get()) return false
      missed.set(true)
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
