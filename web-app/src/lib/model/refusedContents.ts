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
const WANTS_TURNS =
  /roles must alternate|only user and assistant roles|successive user or assistant messages/i
// Three of Mistral's, on its own service and wherever its models are served.
const WANTS_AN_ANSWER = /unexpected role .?user.? after role .?tool/i
const WANTS_THEM_APART = /either content or tool_calls, but not both/i
const thinks = (message: Message): boolean =>
  Array.isArray(message.content) &&
  message.content.some((part: TextPart) => part?.type === 'thinking')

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

/** Messages of one speaker in a row, as one. A call and its result stay as they are. */
function inTurns(messages: Message[]): Message[] {
  const out: Message[] = []
  for (const message of messages) {
    const before = out[out.length - 1]
    if (
      before?.role !== message.role ||
      message.role === 'tool' ||
      before.tool_calls ||
      message.tool_calls
    ) {
      out.push(message)
    } else {
      const contents = [before?.content, message.content]
      const content = contents.every((c) => typeof c === 'string')
        ? contents.join('\n\n')
        : contents.flatMap((c) => (Array.isArray(c) ? c : { type: 'text', text: c ?? '' }))
      out[out.length - 1] = { ...before, content }
    }
  }
  return out
}

const withoutThinking = (message: Message): Message =>
  thinks(message)
    ? {
        ...message,
        content: asText((message.content as TextPart[]).filter((part) => part.type !== 'thinking')),
      }
    : message

/** What a message says, and what it calls, as two. */
const apart = (message: Message): Message[] => {
  const { tool_calls, ...said } = message
  return tool_calls && message.content ? [said, { ...message, content: '' }] : [message]
}

/** The user's word after a tool's result only once the assistant had one. */
const answered = (messages: Message[]): Message[] =>
  messages.flatMap((message, i) =>
    message.role === 'user' && messages[i - 1]?.role === 'tool'
      ? [{ role: 'assistant', content: ' ' }, message]
      : [message]
  )

type Plain = {
  text?: boolean
  noSystem?: boolean
  turns?: boolean
  noCalls?: boolean
  answered?: boolean
  apart?: boolean
  noThinking?: boolean
}

/**
 * Puts a conversation in its plainest form for a server, or the chat template
 * of a model, that reads no other: contents that are one text each, no message
 * from the system, user and assistant in turns with no calls between them.
 * Flint always sends a system message, so such a model answered nothing at all.
 */
export function plainContents(server: {
  baseUrl: string | undefined
  modelId: string
}): Quirk {
  const plain = memoryOf<Plain>('contents', server.baseUrl, server.modelId)
  return {
    fit(body) {
      const wanted = plain.get()
      if (!wanted || !Array.isArray(body.messages)) return body
      let messages = body.messages as Message[]
      if (wanted.noThinking) messages = messages.map(withoutThinking)
      if (wanted.noCalls) messages = toldByTheUser(messages)
      if (wanted.noSystem) messages = saidByTheUser(messages)
      if (wanted.turns) messages = inTurns(messages)
      if (wanted.apart) messages = messages.flatMap(apart)
      if (wanted.answered) messages = answered(messages)
      if (wanted.text) messages = messages.map((m) => ({ ...m, content: asText(m.content) }))
      return { ...body, messages }
    },
    learn(refusal, sent) {
      const before = plain.get() ?? {}
      const turns = WANTS_TURNS.test(refusal)
      const now: Plain = {
        text: before.text || WANTS_TEXT.test(refusal),
        // A template that takes one of these says so: "After the optional system
        // message, roles must alternate … except for tool calls and results."
        // DeepSeek's "successive" is about nothing but two in a row.
        noSystem:
          before.noSystem ||
          WANTS_NO_SYSTEM.test(refusal) ||
          (turns && !/optional system|successive/i.test(refusal)),
        noCalls:
          before.noCalls || (turns && !/except for tool calls|successive/i.test(refusal)),
        turns: before.turns || turns,
        answered: before.answered || WANTS_AN_ANSWER.test(refusal),
        apart: before.apart || WANTS_THEM_APART.test(refusal),
        noThinking:
          before.noThinking ||
          (/thinking/i.test(refusal) && !!(sent.messages as Message[] | undefined)?.some(thinks)),
      }
      if (!(Object.keys(now) as (keyof Plain)[]).some((k) => !!now[k] !== !!before[k])) return false
      plain.set(now)
      return true
    },
  }
}
