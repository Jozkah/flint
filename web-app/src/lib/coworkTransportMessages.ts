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
