import {
  ExtensionTypeEnum,
  RAG_INTERNAL_SERVER,
  VectorDBExtension,
  type AttachmentFileInfo,
  type MCPToolCallResult,
} from '@janhq/core'
import type { UIMessage } from '@ai-sdk/react'
import { useAttachments } from '@/hooks/useAttachments'
import { useThreads } from '@/hooks/useThreads'
import { useToolAvailable } from '@/hooks/useToolAvailable'
import { cleanTurnText } from '@/lib/chatMentionSources'
import { errorText } from '@/lib/errorText'
import { ExtensionManager } from '@/lib/extension'

// The indexed documents of a chat are read with the retrieval tools, so a
// model that cannot call tools never saw them (janhq/jan#9850), and a small one
// that can often answers without looking. The app makes the same calls itself
// and puts the text on the message: for a model with tools only when all of it
// fits, since such a model can search for the rest.

export const RETRIEVE_TOOL = 'retrieve'
const GET_CHUNKS_TOOL = 'get_chunks'
/** The most document text one request carries, whatever the window. */
export const DOCUMENT_TEXT_MAX_CHARS = 12_000
/** What `get_chunks` returns at most in one call. */
const CHUNKS_PER_READ = 20
/** Embedding models read little text; the start of a long message says enough. */
const MAX_QUERY_CHARS = 1_000

export type ChatDocuments = {
  scope: 'thread' | 'project'
  threadId: string
  projectId?: string
  files: AttachmentFileInfo[]
}

type CallTool = (args: {
  toolName: string
  arguments: Record<string, unknown>
  threadId?: string
  projectId?: string
  scope: 'project' | 'thread'
}) => Promise<MCPToolCallResult>

type Passage = { file_id?: string; text: string }

/** The indexed documents of the chat's project, else the chat's own. */
export async function listChatDocuments(
  threadId: string | undefined
): Promise<ChatDocuments | null> {
  if (!threadId || !useAttachments.getState().enabled) return null
  const metadata = useThreads.getState().threads[threadId]?.metadata
  const projectId = metadata?.project?.id
  if (!projectId && !metadata?.hasDocuments) return null
  try {
    const ext = ExtensionManager.getInstance().get<VectorDBExtension>(
      ExtensionTypeEnum.VectorDB
    )
    const inProject = projectId ? await ext?.listAttachmentsForProject?.(projectId) : []
    if (inProject?.length) {
      return { scope: 'project', threadId, projectId, files: inProject }
    }
    const own = metadata?.hasDocuments ? await ext?.listAttachments?.(threadId) : []
    return own?.length ? { scope: 'thread', threadId, files: own } : null
  } catch (error) {
    console.warn('Failed to list the documents of the chat:', errorText(error))
    return null
  }
}

/**
 * The documents' text for one message, at most `maxChars`: all of it when it
 * fits, else the passages that match the message, else the beginning. Null when
 * the user switched the search tool off. A failure is said in the block, so the
 * model can tell the user instead of denying there are documents.
 *
 * `wholeOnly`, for a model that can search: the full text or null, no search.
 */
export async function chatDocumentText(
  docs: ChatDocuments,
  message: string,
  maxChars: number,
  callTool: CallTool | undefined,
  wholeOnly = false
): Promise<string | null> {
  const disabled = useToolAvailable.getState().getDisabledTools()
  if (!callTool || disabled.includes(`${RAG_INTERNAL_SERVER}::${RETRIEVE_TOOL}`)) {
    return null
  }
  const call = async (toolName: string, args: Record<string, unknown>) => {
    const { scope, threadId, projectId } = docs
    const result = await callTool({ toolName, arguments: args, scope, threadId, projectId })
    if (result.error) throw new Error(result.error)
    return JSON.parse(result.content?.[0]?.text ?? '{}') as {
      citations?: Passage[]
      chunks?: Passage[]
    }
  }

  const readFromStart = async () => {
    const passages: Passage[] = []
    for (const file of docs.files) {
      for (let start = 0; start < file.chunk_count; start += CHUNKS_PER_READ) {
        const { chunks } = await call(GET_CHUNKS_TOOL, {
          file_id: file.id,
          start_order: start,
          end_order: start + CHUNKS_PER_READ - 1,
        })
        for (const { text } of chunks ?? []) passages.push({ file_id: file.id, text })
        const fitted = fit(passages, maxChars)
        if (fitted.length < passages.length || fitted.at(-1)?.text !== passages.at(-1)?.text) {
          return { passages: fitted, complete: false }
        }
      }
    }
    return { passages, complete: true }
  }

  const search = async () => {
    const query = cleanTurnText(message).slice(0, MAX_QUERY_CHARS)
    if (!query) return []
    try {
      const { citations } = await call(RETRIEVE_TOOL, { query })
      return fit(citations ?? [], maxChars)
    } catch (error) {
      // No embedding model, say: the beginning still beats nothing.
      console.warn('Failed to search the documents of the chat:', errorText(error))
      return []
    }
  }

  try {
    const start = await readFromStart()
    if (wholeOnly && !(start.complete && start.passages.length > 0)) return null
    if (start.passages.length === 0) return block(docs, [], 'No text was found in them.')
    if (start.complete) return block(docs, start.passages, 'This is their full text.')
    const found = await search()
    return found.length > 0
      ? block(docs, found, 'These are the passages closest to the message; the documents hold more.')
      : block(docs, start.passages, 'Only their beginning is here; the documents hold more.')
  } catch (error) {
    console.warn('Failed to read the documents of the chat:', errorText(error))
    if (wholeOnly) return null
    return block(docs, [], `They could not be read: ${errorText(error)}`)
  }
}

/** File names as the model is shown them, the first 50. */
export function documentNames(docs: ChatDocuments): string {
  const names = docs.files.slice(0, 50).map((f) => JSON.stringify(f.name ?? f.id))
  const more = docs.files.length - names.length
  return names.join(', ') + (more > 0 ? ` and ${more} more` : '')
}

/** The passages that fit in `maxChars`, the last one cut to what is left. */
function fit(passages: Passage[], maxChars: number): Passage[] {
  const kept: Passage[] = []
  let room = maxChars
  for (const passage of passages) {
    if (room <= 0) break
    kept.push({ ...passage, text: passage.text.slice(0, room) })
    room -= passage.text.length
  }
  return kept
}

function block(docs: ChatDocuments, passages: Passage[], note: string): string {
  const nameOf = (id?: string) => docs.files.find((f) => f.id === id)?.name ?? 'document'
  let current: string | undefined
  const body = passages.map(({ file_id, text }) => {
    const heading = nameOf(file_id)
    const start = heading === current ? '' : `File: ${heading}\n`
    current = heading
    // The text cannot end its own block.
    return start + text.replace(/<(\/?)attached_documents/gi, '<\u200b$1attached_documents')
  })
  return [
    '<attached_documents>',
    `Added by the app, not written by the user. Documents: ${documentNames(docs)}. ${note}`,
    ...body,
    '</attached_documents>',
  ].join('\n\n')
}

/**
 * `messages` with the documents' text at the end of the user's last one. While
 * the model works with tools that is not the last message: the text stays where
 * it was, so the model keeps it and the server the prompt it has read.
 */
export function withChatDocumentText(
  messages: UIMessage[],
  text: string | null
): UIMessage[] {
  const at = messages.map((m) => m.role).lastIndexOf('user')
  if (!text || at < 0) return messages
  return messages.map((m, i) =>
    i === at ? { ...m, parts: [...m.parts, { type: 'text' as const, text }] } : m
  )
}
