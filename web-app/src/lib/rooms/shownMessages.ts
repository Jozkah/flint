import type { RoomJournalRecord, RoomMessage } from './types'

export const messagesOf = (journal: RoomJournalRecord[]): RoomMessage[] =>
  journal
    .flatMap((r) => (r.type === 'message' ? [r.message] : []))
    .sort((a, b) => a.seq - b.seq)

/**
 * The messages the transcript shows, on the computer and on a phone. A
 * participant that only ended the discussion said nothing, and the note right
 * after it says so.
 */
export const shownMessages = (journal: RoomJournalRecord[]): RoomMessage[] =>
  messagesOf(journal).filter(
    (m, i, messages) =>
      m.kind !== 'speech' ||
      m.status !== 'complete' ||
      !!m.text.trim() ||
      !!m.toolCalls?.length ||
      messages[i + 1]?.note?.key !== 'objectiveMet'
  )
