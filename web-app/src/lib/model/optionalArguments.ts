import type { LanguageModelV3Middleware } from '@ai-sdk/provider'

/**
 * Leaves the optional arguments of a tool to the model.
 *
 * The Responses API has it fill in every one of them unless told otherwise,
 * with '' or 0 where it means none. Tools take that at its word: they look for
 * nothing, read no lines, or refuse the call, and a run that got the same
 * refusal over and over was ended. Chat Completions has it the other way round.
 */
export function optionalArguments(): LanguageModelV3Middleware {
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => ({
      ...params,
      tools: params.tools?.map((tool) =>
        tool.type === 'function' ? { ...tool, strict: tool.strict ?? false } : tool
      ),
    }),
  }
}
