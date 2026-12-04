import type { ThreadMessage } from '@janhq/core'
import { TEMPORARY_CHAT_ID } from '@/constants/chat'
import { useMessages } from '@/hooks/useMessages'
import { useThreads } from '@/hooks/useThreads'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { messagesToFork } from '@/lib/forkThread'
import {
  countOutputImages,
  outputTextWithoutImages,
} from '@/lib/toolOutputImages'
import type { CoworkTurn } from '@/types/coworkSession'

/**
 * Continue a chat in Cowork: the shown branch becomes the session's
 * transcript. User and assistant text, data-URL images on user rows, inline
 * text attachments and tool calls with their results carry over; the session
 * runs on the chat's model and, when the user agrees, on a folder inferred
 * from the paths the chat's tool calls touched. Whatever cannot come along is
 * counted so the UI can say so, never dropped without a word.
 *
 * Nothing that grants anything is copied: the session starts in Ask, like a
 * fork, and the chat itself is not changed.
 */

/** What the conversion left behind, for the dialog to name. */
export type ConversionLosses = {
  /** Attachments that are not text or data-URL images on a user row. */
  attachments: number
  /** Images a tool returned; the call's text result still carries over. */
  toolImages: number
  /** Tool calls the chat never recorded a result for. */
  unfinishedToolCalls: number
}

export type ChatConversion = {
  title: string
  turns: CoworkTurn[]
  model: { provider: string; id: string } | null
  /** The folder the chat's tool calls worked in, when there is one. */
  folderGuess: string | null
  counts: { messages: number; toolCalls: number }
  losses: ConversionLosses
}

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null

/** An MCP result wraps its blocks as `{ content: [...] }`; plain blocks pass through. */
function unwrapOutput(output: unknown): unknown {
  if (isRec(output) && Array.isArray(output.content)) return output.content
  return output
}

/** A legacy `metadata.tool_calls` result, `{ content: [{ type, text }] }`. */
function legacyResult(response: unknown): unknown {
  if (!isRec(response) || !Array.isArray(response.content)) return response
  const blocks = response.content as Rec[]
  if (blocks.length === 1 && blocks[0]?.type === 'text') return blocks[0].text
  return blocks
}

function parseArgs(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

type ToolCallIn = {
  id: string | undefined
  name: string
  args: unknown
  output: unknown
  errorText?: string
  finished: boolean
}

function toolTurn(call: ToolCallIn, losses: ConversionLosses): CoworkTurn {
  const base = {
    role: 'tool' as const,
    content: '',
    ...(call.id ? { callId: call.id } : {}),
    name: call.name,
    args: call.args ?? {},
    status: 'done' as const,
  }
  if (typeof call.errorText === 'string') {
    return { ...base, result: call.errorText, isError: true, toolState: 'failed' }
  }
  if (!call.finished) {
    losses.unfinishedToolCalls++
    // A call with no result in the history breaks the next request on most
    // providers, so it is closed with a note instead.
    return {
      ...base,
      result: 'No result was recorded for this call in the original chat.',
      isError: true,
      toolState: 'cancelled',
    }
  }
  const output = unwrapOutput(call.output)
  losses.toolImages += countOutputImages(output)
  return { ...base, result: outputTextWithoutImages(output), toolState: 'succeeded' }
}

/** A `tool_call` content part as the chat persists it. */
function contentToolCall(part: Rec): ToolCallIn {
  return {
    id: typeof part.tool_call_id === 'string' ? part.tool_call_id : undefined,
    name: String(part.tool_name ?? 'tool'),
    args: part.input ?? {},
    output: part.output,
    errorText: typeof part.error_text === 'string' ? part.error_text : undefined,
    finished: part.output != null,
  }
}

/** Calls older chats kept on the message metadata, minus ones already in its content. */
function legacyToolCalls(m: ThreadMessage, seen: Set<string>): ToolCallIn[] {
  const legacy = (m.metadata as Rec | undefined)?.tool_calls
  if (!Array.isArray(legacy)) return []
  const calls: ToolCallIn[] = []
  for (const tc of legacy as Rec[]) {
    const tool = isRec(tc.tool) ? tc.tool : {}
    const fn = isRec(tool.function) ? tool.function : {}
    const id = (tool.id ?? tc.id) as string | undefined
    if (id && seen.has(id)) continue
    const output = legacyResult(tc.response)
    calls.push({
      id,
      name: String(fn.name ?? tc.name ?? 'tool'),
      args: parseArgs(fn.arguments ?? tc.args),
      output,
      finished:
        output != null ||
        tc.state === 'ready' ||
        tc.state === 'completed' ||
        tc.state === 'result',
    })
  }
  return calls
}

/** The user, assistant and tool turns of a chat's shown branch. */
export function chatToTurns(
  messages: readonly ThreadMessage[],
  threadMetadata?: Record<string, unknown> | null,
  losses: ConversionLosses = { attachments: 0, toolImages: 0, unfinishedToolCalls: 0 }
): CoworkTurn[] {
  const turns: CoworkTurn[] = []
  for (const m of messagesToFork(messages, undefined, threadMetadata)) {
    if (m.role !== 'user' && m.role !== 'assistant') continue
    const texts: string[] = []
    const images: string[] = []
    const seen = new Set<string>()
    // An assistant reply interleaves text and tool calls; each run of text
    // becomes its own row so the session reads in the order things happened.
    const flushText = () => {
      const content = texts.splice(0).join('\n\n')
      if (content) turns.push({ role: 'assistant', content })
    }
    for (const part of (m.content ?? []) as unknown as Rec[]) {
      if (part.type === 'text') {
        const value = (part.text as Rec | undefined)?.value
        if (typeof value === 'string' && value) texts.push(value)
      } else if (part.type === 'image_url') {
        const url = (part.image_url as Rec | undefined)?.url
        if (m.role === 'user' && typeof url === 'string' && url.startsWith('data:'))
          images.push(url)
        else losses.attachments++
      } else if (part.type === 'input_audio' || part.type === 'input_video') {
        losses.attachments++
      } else if (part.type === 'tool_call' && m.role === 'assistant') {
        flushText()
        const call = contentToolCall(part)
        if (call.id) seen.add(call.id)
        turns.push(toolTurn(call, losses))
      }
    }
    if (m.role === 'assistant') {
      flushText()
      for (const call of legacyToolCalls(m, seen)) turns.push(toolTurn(call, losses))
      continue
    }
    // Text files attached to the message went to the model inline; they
    // carry over the same way.
    const inline = (m.metadata as Rec | undefined)?.inline_file_contents
    if (Array.isArray(inline)) {
      for (const f of inline as Rec[]) {
        if (typeof f?.content === 'string' && f.content)
          texts.push(`File: ${typeof f.name === 'string' && f.name ? f.name : 'attachment'}\n${f.content}`)
      }
    }
    const content = texts.join('\n\n')
    if (!content && images.length === 0) continue
    turns.push({ role: 'user', content, ...(images.length ? { images } : {}) })
  }
  return turns
}

const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\/)/
const PATH_KEY = /path|dir|folder|file|root|cwd|source|destination|target/i

/** Absolute paths found in a tool call's arguments, under path-like keys. */
function pathsInArgs(args: unknown, out: string[], key = '', depth = 0): void {
  if (depth > 4) return
  if (typeof args === 'string') {
    if (PATH_KEY.test(key) && ABSOLUTE.test(args.trim())) out.push(args.trim())
    return
  }
  if (Array.isArray(args)) {
    for (const v of args) pathsInArgs(v, out, key, depth + 1)
    return
  }
  if (isRec(args)) {
    for (const [k, v] of Object.entries(args)) pathsInArgs(v, out, k, depth + 1)
  }
}

/**
 * The deepest folder every path the chat's tool calls touched lies in, or
 * null when they share none below a drive or filesystem root.
 */
export function inferFolder(turns: readonly CoworkTurn[]): string | null {
  const paths: string[] = []
  for (const t of turns) if (t.role === 'tool') pathsInArgs(t.args, paths)
  if (paths.length === 0) return null

  const windows = paths.some((p) => /^[A-Za-z]:/.test(p))
  const sep = windows ? '\\' : '/'
  const split = (p: string) =>
    p.replace(/[\\/]+$/, '').split(/[\\/]+/).filter((s, i) => s !== '' || i === 0)
  const fold = (s: string) => (windows ? s.toLowerCase() : s)

  let common = split(paths[0])
  for (const p of paths.slice(1)) {
    const parts = split(p)
    let n = 0
    while (n < common.length && n < parts.length && fold(common[n]) === fold(parts[n])) n++
    common = common.slice(0, n)
  }
  // A single file (or several calls on one file): its folder, not the file.
  const last = common.at(-1) ?? ''
  const isWhole = paths.every((p) => split(p).length === common.length)
  if (isWhole && /\.[A-Za-z0-9]{1,8}$/.test(last)) common = common.slice(0, -1)

  // `['', 'home']` is /home; `['C:', 'x']` is C:\x. A root alone is no project.
  if (common.length < 2) return null
  if (common[0] === '') return '/' + common.slice(1).join('/')
  return common.join(sep)
}

/** Builds the conversion of a chat's messages; pure. */
export function planChatConversion(
  messages: readonly ThreadMessage[],
  thread: Pick<Thread, 'title' | 'model' | 'metadata'>
): ChatConversion {
  const losses: ConversionLosses = { attachments: 0, toolImages: 0, unfinishedToolCalls: 0 }
  const turns = chatToTurns(messages, thread.metadata, losses)
  return {
    title: thread.title ?? '',
    turns,
    model:
      thread.model?.id && thread.model.provider
        ? { provider: thread.model.provider, id: thread.model.id }
        : null,
    folderGuess: inferFolder(turns),
    counts: {
      messages: turns.filter((t) => t.role !== 'tool').length,
      toolCalls: turns.filter((t) => t.role === 'tool').length,
    },
    losses,
  }
}

/**
 * The conversion of a stored chat, or `null` when the chat has nothing to
 * carry over (a temporary chat, an unknown thread, no messages).
 */
export async function loadChatConversion(
  threadId: string,
  loadMessages: (id: string) => Promise<ThreadMessage[]>
): Promise<ChatConversion | null> {
  if (threadId === TEMPORARY_CHAT_ID) return null
  const thread = useThreads.getState().threads[threadId]
  if (!thread) return null

  let stored = useMessages.getState().getMessages(threadId)
  if (stored.length === 0) stored = await loadMessages(threadId)

  const plan = planChatConversion(stored, thread)
  return plan.turns.length === 0 ? null : plan
}

/** Creates the Cowork session; returns its id. */
export function createCoworkFromConversion(
  plan: ChatConversion,
  folder: string | null
): string {
  const store = useCoworkSessions.getState()
  const id = store.createFromTurns(plan.title, plan.turns)
  if (plan.model) store.setModel(id, plan.model)
  if (folder) store.setFolder(id, folder)
  return id
}

/** Load and create in one step, with no folder. Returns `null` as `loadChatConversion` does. */
export async function convertChatToCowork(
  threadId: string,
  loadMessages: (id: string) => Promise<ThreadMessage[]>
): Promise<string | null> {
  const plan = await loadChatConversion(threadId, loadMessages)
  return plan ? createCoworkFromConversion(plan, null) : null
}
