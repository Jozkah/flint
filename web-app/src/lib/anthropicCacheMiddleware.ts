import type {
  LanguageModelV3Middleware,
  LanguageModelV3Prompt,
} from '@ai-sdk/provider'

/**
 * Marks where Claude should cache the prompt.
 *
 * Claude caches only up to a `cache_control` marker, and the SDK adds none, so
 * every turn paid full input price for the whole conversation again
 * (AtomicBot-ai/Atomic-Chat#463). The prefix order is tools, system, messages:
 * the marker on the newest message covers everything before it, and Claude looks
 * back from it for the longest prefix already cached. The one on the system
 * prompt keeps tools and system cached when the messages are compacted or
 * edited. The gateway places its markers the same way (server/converters.rs).
 */
export function markCacheBreakpoints(
  prompt: LanguageModelV3Prompt
): LanguageModelV3Prompt {
  const system = prompt.map((m) => m.role).lastIndexOf('system')
  return prompt.map((message, i) =>
    i === system || i === prompt.length - 1
      ? {
          ...message,
          providerOptions: {
            ...message.providerOptions,
            anthropic: {
              ...message.providerOptions?.anthropic,
              cacheControl: { type: 'ephemeral' },
            },
          },
        }
      : message
  )
}

export function anthropicCacheMiddleware(): LanguageModelV3Middleware {
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => ({
      ...params,
      prompt: markCacheBreakpoints(params.prompt),
    }),
  }
}
