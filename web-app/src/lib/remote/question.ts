// A question as the desktop's bubble shows it. What was sent also holds what
// was added for the model (the list of attached documents, mentioned
// conversations, a command written out), and none of that is the person's.

import { agentMessageOf } from '@/containers/AgentMessageHeader'
import { i18n } from '@/i18n/react-i18next-compat'
import { nameMentions, splitMentionBlocks } from '@/lib/chatMentions'
import { extractFilesFromPrompt, injectFilesIntoPrompt } from '@/lib/fileMetadata'
import { unwrapForDisplay } from '@/lib/sessionMailbox'
import { parseSlashMarker, slashDisplay } from '@/lib/slashCommands'
import type { RemoteAttachment } from './protocol'

export function shownQuestion(sent: string, metadata: unknown): { text: string; attachments: RemoteAttachment[] } {
  if (agentMessageOf(metadata)) return { text: unwrapForDisplay(sent), attachments: [] }
  const { clean, mentions } = splitMentionBlocks(sent)
  const { files, cleanPrompt } = extractFilesFromPrompt(clean)
  const command = parseSlashMarker(cleanPrompt)
  return {
    text: command ? slashDisplay(command.invocation) : nameMentions(cleanPrompt, mentions),
    attachments: files.map((f) => ({ name: f.name, kind: 'file' })),
  }
}

/** A Cowork question's documents, which its transcript names in a last line. */
export function shownTask(content: string, metadata: unknown): ReturnType<typeof shownQuestion> {
  const [before, after] = i18n.t('common:coworkHelpers.attached', { names: '\n' }).split('\n')
  const at = content.lastIndexOf(`\n\n${before}`)
  if (at < 0 || !content.endsWith(after)) return shownQuestion(content, metadata)
  const names = content.slice(at + 2 + before.length, content.length - after.length).split(', ')
  const { text, attachments } = shownQuestion(content.slice(0, at), metadata)
  return { text, attachments: [...attachments, ...names.map((name) => ({ name, kind: 'file' as const }))] }
}

/** The edited question with the documents of the one it replaces. */
export function withDocumentsOf(sent: string, edited: string): string {
  return injectFilesIntoPrompt(edited, extractFilesFromPrompt(sent).files)
}
