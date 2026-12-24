import { memoryOf, type Json, type Quirk } from './serverQuirks'

type Message = Json & { role?: string; content?: unknown }
type TextPart = { type?: unknown; text?: unknown }

const WANTS_TEXT =
  /content.{0,80}(must|should) be a (valid )?string|invalid type: sequence, expected a string/i
const WANTS_NO_SYSTEM =
  /(system|developer) ?(role|messages?|prompts?|instructions?)?.{0,20}not (supported|enabled|allowed)|roles must alternate/i

const onlyText = (content: unknown): content is TextPart[] =>
  Array.isArray(content) &&
  content.every((part: TextPart) => part?.type === 'text' && typeof part.text === 'string')

/** A content as one text, when there is nothing else in it. */
const asText = (content: unknown): unknown =>
  content === null
    ? ''
    : onlyText(content)
      ? content.map((part) => part.text).join('\n\n')
      : content

const inFront = (words: string, content: unknown): unknown =>
  Array.isArray(content)
    ? [{ type: 'text', text: words }, ...content]
    : `${words}\n\n${content ?? ''}`

/** What the system says, said by the user at the start of the next message. */
function saidByTheUser(messages: Message[]): Message[] {
  const out: Message[] = []
  let words: unknown[] = []
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'developer') {
      words.push(asText(message.content))
    } else if (message.role === 'user' && words.length > 0) {
      out.push({ ...message, content: inFront(words.join('\n\n'), message.content) })
      words = []
    } else out.push(message)
  }
  if (words.length > 0) out.push({ role: 'user', content: words.join('\n\n') })
  return out
}

/**
 * Puts a conversation in its plainest form for a server, or the chat template
 * of a model, that reads no other: contents that are one text each, and no
 * message from the system. Flint always sends one, so such a model answered
 * nothing at all.
 */
export function plainContents(server: {
  baseUrl: string | undefined
  modelId: string
}): Quirk {
  const plain = memoryOf<{ text?: boolean; noSystem?: boolean }>(
    'contents',
    server.baseUrl,
    server.modelId
  )
  return {
    fit(body) {
      const { text, noSystem } = plain.get() ?? {}
      if ((!text && !noSystem) || !Array.isArray(body.messages)) return body
      let messages = body.messages as Message[]
      if (noSystem) messages = saidByTheUser(messages)
      if (text) messages = messages.map((m) => ({ ...m, content: asText(m.content) }))
      return { ...body, messages }
    },
    learn(refusal) {
      const before = plain.get() ?? {}
      const text = before.text || WANTS_TEXT.test(refusal)
      const noSystem = before.noSystem || WANTS_NO_SYSTEM.test(refusal)
      plain.set({ text, noSystem })
      return text !== !!before.text || noSystem !== !!before.noSystem
    },
  }
}
