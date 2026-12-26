import type { LanguageModelV3Message, LanguageModelV3Middleware } from '@ai-sdk/provider'

type Reply = Extract<LanguageModelV3Message, { role: 'assistant' }>['content']
type Part = Reply[number]

const saidOf = (part: Part) => part.providerOptions?.openai

/**
 * A reply with everything in it that goes back to the model, and no names of
 * items for the service to look up. Reasoning can only go back sealed, and only
 * together with what it led to.
 */
function withoutNames(reply: Reply): Reply {
  const sealed = new Set(
    reply
      .filter((part) => part.type === 'reasoning' && saidOf(part)?.reasoningEncryptedContent)
      .map((part) => saidOf(part)?.itemId)
  )
  const parts = reply
    .filter((part) => part.type !== 'reasoning' || sealed.has(saidOf(part)?.itemId))
    .map((part): Part => {
      const said = saidOf(part)
      if (part.type === 'reasoning' || said?.itemId === undefined) return part
      const rest = { ...said }
      delete rest.itemId
      return { ...part, providerOptions: { ...part.providerOptions, openai: rest } }
    })
  while (parts[parts.length - 1]?.type === 'reasoning') parts.pop()
  return parts
}

/**
 * Sends the whole history with every request over the Responses API.
 *
 * The SDK names the items of earlier replies instead, and the service has not
 * always got them: a reply that was stopped or cut off is never stored, neither
 * is any for organizations with zero data retention, most servers other than
 * OpenAI's keep nothing at all, and none knows what another one said. One such
 * item in a chat had every later message of it refused.
 */
export function selfContainedHistory(): LanguageModelV3Middleware {
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => ({
      ...params,
      providerOptions: {
        ...params.providerOptions,
        openai: { store: false, ...params.providerOptions?.openai },
      },
      prompt: params.prompt.map((message) =>
        message.role === 'assistant'
          ? { ...message, content: withoutNames(message.content) }
          : message
      ),
    }),
  }
}
