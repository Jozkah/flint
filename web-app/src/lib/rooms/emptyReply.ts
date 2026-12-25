import type { RoomMessage } from './types'

/**
 * Why a participant's finished turn has no text (the reply limit ran out while
 * it was thinking, or it only used tools); null when there is nothing to explain.
 */
export function emptyReplyReason(
  message: RoomMessage,
  t: (key: string, values?: Record<string, unknown>) => string
): string | null {
  if (message.author.kind !== 'participant') return null
  if (!['speech', 'final-position', 'vote'].includes(message.kind)) return null
  if (message.status !== 'complete' || message.text.trim()) return null
  if (message.finishReason === 'length') {
    return t('rooms:transcript.emptyReply.length', { count: message.usage?.outputTokens ?? 0 })
  }
  return t(message.toolCalls?.length ? 'rooms:transcript.emptyReply.tools' : 'rooms:transcript.emptyReply.none')
}
