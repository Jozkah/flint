import { memoryOf, type Json, type Quirk } from './serverQuirks'

type Call = { id?: string; function?: { name?: string; arguments?: string } }
type Message = Json & {
  role?: string
  content?: unknown
  tool_calls?: Call[]
  tool_call_id?: string
}
type TextPart = { type?: unknown; text?: unknown }

const WANTS_TEXT =
  /content.{0,80}(must|should) be a (valid )?string|invalid type: sequence, expected a string/i
const WANTS_NO_SYSTEM =
  /(system|developer) ?(role|messages?|prompts?|instructions?)?.{0,20}not (supported|enabled|allowed)/i
const WANTS_TURNS = /roles must alternate|only user and assistant roles/i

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

/** Calls and their results, told by the user: some templates have no place for them. */
function toldByTheUser(messages: Message[]): Message[] {
  const calls = new Map<string | undefined, string>()
  const out: Message[] = []
  for (const message of messages) {
    const { tool_calls, ...said } = message
    for (const { id, function: called } of tool_calls ?? [])
      calls.set(id, `${called?.name}(${called?.arguments ?? ''})`)
    if (message.role === 'tool') {
      const what = calls.get(message.tool_call_id) ?? 'A tool'
      out.push({ role: 'user', content: `[${what} returned]\n${asText(message.content)}` })
    } else if (!tool_calls) out.push(message)
    else if (said.content) out.push(said)
  }
  return out
}

/** Messages of one speaker in a row, as one. */
function inTurns(messages: Message[]): Message[] {
  const out: Message[] = []
  for (const message of messages) {
    const before = out.at(-1)
    if (before?.role !== message.role) out.push(message)
    else {
      const contents = [before?.content, message.content]
      const content = contents.every((c) => typeof c === 'string')
        ? contents.join('\n\n')
        : contents.flatMap((c) => (Array.isArray(c) ? c : { type: 'text', text: c ?? '' }))
      out[out.length - 1] = { ...before, content }
    }
  }
  return out
}

type Plain = { text?: boolean; noSystem?: boolean; turns?: boolean; noCalls?: boolean }

/**
 * Puts a conversation in its plainest form for a server, or the chat template
 * of a model, that reads no other: contents that are one text each, no message
 * from the system, and user and assistant in turns with no calls between them.
 * Flint always sends a system message, so such a model answered nothing at all.
 */
export function plainContents(server: {
  baseUrl: string | undefined
  modelId: string
}): Quirk {
  const plain = memoryOf<Plain>('contents', server.baseUrl, server.modelId)
  return {
    fit(body) {
      const { text, noSystem, turns, noCalls } = plain.get() ?? {}
      if (!(text || noSystem || turns) || !Array.isArray(body.messages)) return body
      let messages = body.messages as Message[]
      if (noCalls) messages = toldByTheUser(messages)
      if (noSystem) messages = saidByTheUser(messages)
      if (turns) messages = inTurns(messages)
      if (text) messages = messages.map((m) => ({ ...m, content: asText(m.content) }))
      return { ...body, messages }
    },
    learn(refusal) {
      const before = plain.get() ?? {}
      const turns = WANTS_TURNS.test(refusal)
      const now: Plain = {
        text: before.text || WANTS_TEXT.test(refusal),
        // A template that takes one of these says so: "After the optional system
        // message, roles must alternate … except for tool calls and results."
        noSystem:
          before.noSystem ||
          WANTS_NO_SYSTEM.test(refusal) ||
          (turns && !/optional system/i.test(refusal)),
        noCalls: before.noCalls || (turns && !/except for tool calls/i.test(refusal)),
        turns: before.turns || turns,
      }
      plain.set(now)
      return (Object.keys(now) as (keyof Plain)[]).some((k) => !!now[k] !== !!before[k])
    },
  }
}
