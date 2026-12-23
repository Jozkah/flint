import type { LanguageModelV3Middleware } from '@ai-sdk/provider'

/** What Claude writes in one reply, from its fifth generation on. */
const CLAUDE_REPLY_TOKENS = 128_000
/** Within what the services that speak Claude's protocol let their models write. */
const OTHER_REPLY_TOKENS = 32_000

/**
 * How long a reply to ask for when nobody said, or undefined to leave it to the
 * SDK.
 *
 * Anthropic's protocol makes the caller name a length. The SDK takes it from a
 * table that ends at Claude 4.7, so every newer model, and every other model
 * served behind the protocol, was held to 4,096 tokens, thinking included: long
 * answers stopped in the middle, and so did the files Cowork wrote.
 */
export function anthropicReplyCap(
  modelId: string,
  window: number | null
): number | undefined {
  const [, generation, dotted] = /claude-(?:[a-z]+-)?(\d+)(\.)?/i.exec(modelId) ?? []
  // In the SDK's table, under the ids Anthropic gives them.
  if (Number(generation) < 4 || (generation === '4' && !dotted)) return undefined
  const cap = Number(generation) > 4 ? CLAUDE_REPLY_TOKENS : OTHER_REPLY_TOKENS
  return window ? Math.min(cap, Math.floor(window / 2)) : cap
}

export function replyCapMiddleware(cap: number | undefined): LanguageModelV3Middleware {
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => ({
      ...params,
      maxOutputTokens: params.maxOutputTokens ?? cap,
    }),
  }
}
