import type {
  LanguageModelV3Message,
  LanguageModelV3Middleware,
  LanguageModelV3Prompt,
} from '@ai-sdk/provider'

/** A message in which the model only thought: it was stopped before it spoke. */
const isSilent = ({ role, content }: LanguageModelV3Message): boolean =>
  role === 'assistant' &&
  content.every((part) => part.type === 'reasoning' || (part.type === 'text' && !part.text.trim()))

function spoken(prompt: LanguageModelV3Prompt): LanguageModelV3Prompt {
  const out: LanguageModelV3Prompt = []
  for (const [at, message] of prompt.entries()) {
    // The last one is there to be gone on with.
    if (isSilent(message) && at < prompt.length - 1) continue
    const before = out[out.length - 1]
    if (message.role === 'user' && before?.role === 'user' && isSilent(prompt[at - 1])) {
      out[out.length - 1] = { ...message, content: [...before.content, ...message.content] }
    } else out.push(message)
  }
  return out
}

/**
 * Leaves out the messages in which a model said and did nothing.
 *
 * Claude, Gemini, Mistral, DeepSeek and Kimi refuse such a message, so a chat
 * whose reply was stopped while the model was thinking was refused from then on.
 * What the user said before and after it becomes one message, because some
 * templates want user and assistant in turns.
 */
export function withoutSilentTurns(): LanguageModelV3Middleware {
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => ({ ...params, prompt: spoken(params.prompt) }),
  }
}
