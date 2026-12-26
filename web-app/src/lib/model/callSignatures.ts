/**
 * The signatures Gemini puts on the calls it makes.
 *
 * Gemini 3 and newer refuse a step whose first call comes back without its
 * signature, for as long as the user's last message is being worked on. A call
 * that never had one, because another model made it or the chat was reopened
 * meanwhile, goes with the stand-in Google documents for that case.
 *
 * To other makers' servers a call goes without: strict ones refuse a request
 * with a field they do not know, and with it the rest of the chat.
 */
import type { LanguageModelV3Middleware, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { geminiTakesThinkingLevel } from '@/lib/modelEffort'
import { memoryOf, type Json, type Quirk } from './serverQuirks'

const STAND_IN = 'skip_thought_signature_validator'

type Step = {
  signature: unknown
  signed: (signature: string | undefined) => Json
}

/** The first call of a message in the API's own format. */
function nativeStep(content: Json): Step | null {
  const parts = content.parts as Json[] | undefined
  const at = parts?.findIndex((part) => 'functionCall' in part) ?? -1
  if (!parts || at < 0) return null
  return {
    signature: parts[at].thoughtSignature,
    signed: (thoughtSignature) => ({
      ...content,
      parts: parts.map((part, i) => (i === at ? { ...part, thoughtSignature } : part)),
    }),
  }
}

/** The first call of a message in the format of Chat Completions. */
function chatStep(message: Json): Step | null {
  const calls = message.tool_calls as (Json & { extra_content?: Json & { google?: Json } })[] | undefined
  if (!calls?.length) return null
  const [{ extra_content: extra, ...first }, ...others] = calls
  return {
    signature: extra?.google?.thought_signature,
    signed: (thought_signature) => ({
      ...message,
      tool_calls: [
        { ...first, extra_content: { ...extra, google: { ...extra?.google, thought_signature } } },
        ...others,
      ],
    }),
  }
}

/** Where the user last spoke: results of calls are the user's messages too. */
const speaks = (message: Json): boolean =>
  message.role === 'user' &&
  (!Array.isArray(message.parts) ||
    (message.parts as Json[]).some((part) => !('functionResponse' in part)))

type Server = { baseUrl: string | undefined; modelId: string }

/** Whether this model has signed a call. */
const signs = ({ baseUrl, modelId }: Server) => memoryOf<boolean>('signs calls', baseUrl, modelId)

/** A body in the format of Chat Completions, without anybody's signatures. */
function unsigned(body: Json): Json {
  if (!Array.isArray(body.messages)) return body
  let changed = false
  const messages = (body.messages as Json[]).map((message) => {
    const calls = message.tool_calls as Json[] | undefined
    if (!calls?.some((call) => 'extra_content' in call)) return message
    changed = true
    return {
      ...message,
      tool_calls: calls.map((call) => {
        const rest = { ...call }
        delete rest.extra_content
        return rest
      }),
    }
  })
  return changed ? { ...body, messages } : body
}

export function callSignatures(server: Server): Quirk {
  const required = memoryOf<boolean>('call signatures', server.baseUrl, server.modelId)
  const disowned = memoryOf<Set<unknown>>('disowned signatures', server.baseUrl, server.modelId)
  const isRequired = () =>
    required.get() ??
    // Of a gateway only what it says counts: one that gives no signatures out
    // may not take any.
    (/googleapis\.com/i.test(server.baseUrl ?? '') && geminiTakesThinkingLevel(server.modelId))
  const takesThem = () =>
    required.get() ||
    signs(server).get() ||
    /googleapis\.com|gemini/i.test(`${server.baseUrl} ${server.modelId}`)

  /** The body with each step's signature as `sign` wants it. */
  const mapped = (body: Json, sign: (signature: unknown, current: boolean) => unknown): Json => {
    const field = Array.isArray(body.contents) ? 'contents' : 'messages'
    const messages = body[field]
    if (!Array.isArray(messages)) return body
    const read = field === 'contents' ? nativeStep : chatStep
    let turn = messages.length - 1
    while (turn >= 0 && !speaks(messages[turn])) turn--
    let changed = false
    const next = (messages as Json[]).map((message, at) => {
      const step = read(message)
      if (!step) return message
      const signature = sign(step.signature, at > turn)
      if (signature === step.signature) return message
      changed = true
      return step.signed(signature as string | undefined)
    })
    return changed ? { ...body, [field]: next } : body
  }

  return {
    fit: (body) => {
      if (!takesThem()) return unsigned(body)
      return mapped(body, (signature, current) => {
        const own = disowned.get()?.has(signature) ? undefined : signature
        return own || !current || !isRequired() ? own : STAND_IN
      })
    },
    learn: (refusal, sent) => {
      if (!/thought[_ ]?signature/i.test(refusal)) return false
      const known = isRequired()
      required.set(true)
      if (/missing|required/i.test(refusal)) return !known
      const refused = new Set(disowned.get())
      const before = refused.size
      mapped(sent, (signature) => {
        if (signature && signature !== STAND_IN) refused.add(signature)
        return signature
      })
      disowned.set(refused)
      return refused.size > before
    },
  }
}

/** The signature among what a provider says of a call, under whatever name it goes by there. */
export function signatureIn(metadata: unknown): string | undefined {
  for (const said of Object.values((metadata ?? {}) as Record<string, unknown>)) {
    const signature = (said as { thoughtSignature?: unknown } | null)?.thoughtSignature
    if (typeof signature === 'string' && signature) return signature
  }
  return undefined
}

/** Where the SDKs look for a signature that goes back with its call. */
export const signedCall = (thoughtSignature: string) => ({ google: { thoughtSignature } })

/**
 * Behind a gateway the SDK hands a signature over under the gateway's name and
 * looks for it under Google's.
 */
export function keepsCallSignatures(server: Server): LanguageModelV3Middleware {
  return {
    specificationVersion: 'v3',
    wrapStream: async ({ doStream }) => {
      const { stream, ...rest } = await doStream()
      return {
        ...rest,
        stream: stream.pipeThrough(
          new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
            transform(part, controller) {
              const signature =
                part.type === 'tool-call' ? signatureIn(part.providerMetadata) : undefined
              if (signature) signs(server).set(true)
              controller.enqueue(
                part.type === 'tool-call' && signature
                  ? {
                      ...part,
                      providerMetadata: { ...part.providerMetadata, ...signedCall(signature) },
                    }
                  : part
              )
            },
          })
        ),
      }
    },
  }
}
