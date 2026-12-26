import type { UIMessage } from 'ai'
import { userRequests } from '@/lib/appNotes'

export function latestUserMessage(messages: UIMessage[]): { id: string; text: string } | null {
  for (const message of userRequests(messages).reverse()) {
    const text = message.parts
      .map((part) => (part.type === 'text' ? part.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim()
    if (text) return { id: message.id, text }
  }
  return null
}

/**
 * The text of the last request the user typed. A Flint note is passed over
 * (RQA-010): the delegation nudge says "survey", which turned the system
 * prompt's survey hint on mid-run, told the model its first call must be
 * `task`, and changed the prompt prefix so every later step was re-read
 * uncached.
 */
export function lastUserText(messages: UIMessage[]): string | undefined {
  return userRequests(messages)
    .at(-1)
    ?.parts.map((p) => (p.type === 'text' ? p.text : ''))
    .join('')
    .trim()
}
