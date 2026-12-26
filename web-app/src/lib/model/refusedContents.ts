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
// Llama 3's template.
const WANTS_ONE_CALL = /only supports? single tool-?calls?/i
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

/**
 * Calls and their results, told by the user: some templates have no place for
 * them. The turn they were made in stays, or the model takes the results for a
 * part of the request and begins anew. It does not say what was called, or the
 * model would write its next call into the text the same way.
 */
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
    } else out.push(tool_calls ? { ...said, content: said.content || '…' } : message)
  }
  return out
}

/** Calls made at once, one after the other: each with its result right behind it. */
function oneByOne(messages: Message[]): Message[] {
  const out: Message[] = []
  for (let i = 0; i < messages.length; i++) {
    const { tool_calls: calls = [] } = messages[i]
    out.push(calls.length > 1 ? { ...messages[i], tool_calls: [calls[0]] } : messages[i])
    if (calls.length < 2) continue
    const results: Message[] = []
    while (messages[i + 1]?.role === 'tool') results.push(messages[++i])
    calls.forEach((call, n) => {
      if (n > 0) out.push({ role: 'assistant', content: '', tool_calls: [call] })
      out.push(...results.filter((result) => result.tool_call_id === call.id))
    })
  }
  return out
}

/** Messages of one speaker in a row, as one. A call and its result stay as they are. */
function inTurns(messages: Message[]): Message[] {
  const out: Message[] = []
  for (const message of messages) {
    const before = out[out.length - 1]
    if (before?.role !== message.role || message.role === 'tool' || before.tool_calls) {
      out.push(message)
    } else {
      const contents = [before.content, message.content].filter((c) => c)
      const content = contents.every((c) => typeof c === 'string')
        ? contents.join('\n\n')
        : contents.flatMap((c) => (Array.isArray(c) ? c : { type: 'text', text: c }))
      out[out.length - 1] = { ...before, ...message, content }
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

/**
 * Somebody's word wherever it was not their turn. A call and its result are
 * nobody's, so a user who speaks after one speaks twice in a row; and the first
 * turn is the user's.
 */
function answered(messages: Message[]): Message[] {
  let last = 'assistant'
  return messages.flatMap((message) => {
    const { role } = message
    if (role !== 'user' && (role !== 'assistant' || message.tool_calls)) return [message]
    const between = { role: last === 'user' ? 'assistant' : 'user', content: last === 'user' ? ' ' : '…' }
    const outOfTurn = role === last
    last = role
    return outOfTurn ? [between, message] : [message]
  })
}

type Plain = {
  text?: boolean
  noSystem?: boolean
  turns?: boolean
  noCalls?: boolean
  oneCall?: boolean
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
      if (wanted.oneCall) messages = oneByOne(messages)
      if (wanted.noSystem) messages = saidByTheUser(messages)
      if (wanted.turns || wanted.answered) messages = inTurns(messages)
      if (wanted.answered) messages = answered(messages)
      if (wanted.apart) messages = messages.flatMap(apart)
      if (wanted.text) messages = messages.map((m) => ({ ...m, content: asText(m.content) }))
      return { ...body, messages }
    },
    learn(refusal, sent) {
      const before = plain.get() ?? {}
      const turns = WANTS_TURNS.test(refusal)
      // DeepSeek's "successive" is about nothing but two in a row.
      const strict = turns && !/successive/i.test(refusal)
      // A template that takes a system message says so: "After the optional
      // system message, …". Most of those take calls as well, so they are told
      // in words only where it still refuses.
      const plainest = strict && !/optional system/i.test(refusal)
      const messages = (sent.messages ?? []) as Message[]
      const stillCalls =
        strict && !!before.answered && messages.some((m) => m.tool_calls || m.role === 'tool')
      const now: Plain = {
        text: before.text || WANTS_TEXT.test(refusal),
        noSystem: before.noSystem || WANTS_NO_SYSTEM.test(refusal) || plainest,
        noCalls: before.noCalls || plainest || stillCalls,
        oneCall: before.oneCall || WANTS_ONE_CALL.test(refusal),
        turns: before.turns || turns,
        answered: before.answered || WANTS_AN_ANSWER.test(refusal) || strict,
        apart: before.apart || WANTS_THEM_APART.test(refusal),
        noThinking:
          before.noThinking || (/thinking/i.test(refusal) && messages.some(thinks)),
      }
      if (!(Object.keys(now) as (keyof Plain)[]).some((k) => !!now[k] !== !!before[k])) return false
      plain.set(now)
      return true
    },
  }
}
