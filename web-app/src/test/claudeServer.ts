/**
 * A stand-in for Claude's Messages API that ties its thinking to the
 * conversation, by the rules Anthropic publishes under "Prefix checks on
 * thinking blocks": a thinking block is good only behind the `system`, the
 * `tools` and the messages it was written after, and behind the thinking block
 * it followed. Fable 5.2, Opus 5.6 and Sonnet 5.6 answer anything else with a
 * 400, and the 5.5 models may.
 */

type Json = Record<string, unknown>

/** A block of a reply, as the API writes it. */
export type Block =
  | { type: 'thinking'; thinking: string }
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Json }
  | { type: 'gone' }

export const thinks = (thinking = ''): Block => ({ type: 'thinking', thinking })
export const says = (text: string): Block => ({ type: 'text', text })
export const calls = (id: string, name: string, input: Json = {}): Block => ({
  type: 'tool_use',
  id,
  name,
  input,
})

/** The stream ends here, inside the block before, without a word about it. */
export const breaksOff: Block = { type: 'gone' }

export type Sent = {
  model: string
  system?: unknown
  tools?: { name: string; input_schema?: unknown }[]
  messages: { role: string; content: Json[] }[]
  max_tokens: number
  thinking?: Json
  stream?: boolean
}

export const isThinking = (block: Json) => /^(redacted_)?thinking$/.test(String(block.type))

/** `value` as the check reads it: no cache markers, no thinking, keys in order. */
function plain(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter((v) => !(v && typeof v === 'object' && isThinking(v as Json))).map(plain)
  }
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, v]) => key !== 'cache_control' && v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, v]) => [key, plain(v)])
  )
}

/** Everything a block at `content[at]` of message `turn` was written after. */
const prefix = (sent: Sent, turn: number, before: Json[]) =>
  JSON.stringify(
    plain([
      sent.system,
      [...(sent.tools ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
      sent.messages.slice(0, turn),
      before,
    ])
  )

/** What no request may hold, whoever wrote it. */
function unusable({ messages }: Sent): string | undefined {
  const empty = messages.findIndex((m, at) => m.content.length === 0 && at < messages.length - 1)
  return empty < 0
    ? undefined
    : `messages.${empty}: all messages must have non-empty content except for the optional final assistant message`
}

const refusal = (turn: number, at: number) =>
  `messages.${turn}.content.${at}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation. Remove the block, or set \`thinking.block_binding.prefix_mismatch_behavior\` to "drop_block". That setting requires the \`thinking-binding-controls-2026-08-01\` value in the \`anthropic-beta\` header.`

export type Reply = Block[] | ((sent: Sent) => Block[])

/**
 * Gives `replies` in order and then the last one for ever; refusals use none
 * up. `rule` is what it refuses over instead, for a service of someone else's
 * that speaks the same protocol.
 */
export function claudeServer(replies: Reply[], rule?: (sent: Sent) => string | undefined) {
  /** Every request, and those among them that were turned away. */
  const sent: Sent[] = []
  const refused: string[] = []
  const issued = new Map<string, { prefix: string; after: string | undefined }>()
  let given = 0

  /** The first block that does not belong where it stands. */
  const misplaced = (body: Sent): string | undefined => {
    let after: string | undefined
    for (const [turn, message] of body.messages.entries()) {
      for (const [at, block] of message.content.entries()) {
        if (!isThinking(block)) continue
        const signature = String(block.signature)
        const record = issued.get(signature)
        if (
          !record ||
          record.prefix !== prefix(body, turn, message.content.slice(0, at)) ||
          (after !== undefined && record.after !== after)
        ) {
          return refusal(turn, at)
        }
        after = signature
      }
    }
    return undefined
  }

  const lastThought = (body: Sent) =>
    body.messages
      .flatMap((m) => m.content)
      .filter(isThinking)
      .map((b) => String(b.signature))
      .at(-1)

  const fetch = async (_url: unknown, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as Sent
    sent.push(body)
    const wrong = unusable(body) ?? (rule ?? misplaced)(body)
    if (wrong) {
      refused.push(wrong)
      return new Response(
        JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: wrong } }),
        { status: 400, headers: { 'content-type': 'application/json' } }
      )
    }
    const reply = replies[Math.min(given++, replies.length - 1)]
    const blocks = typeof reply === 'function' ? reply(body) : reply
    let after = lastThought(body)
    const content = blocks.map((block, at): Json => {
      if (block.type !== 'thinking') return block
      const signature = `sig-${issued.size + 1}`
      issued.set(signature, {
        prefix: prefix(body, body.messages.length, blocks.slice(0, at)),
        after,
      })
      after = signature
      return { ...block, signature }
    })
    const stop_reason = blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn'
    const message = { id: `msg_${given}`, type: 'message', role: 'assistant', model: body.model }
    const usage = { input_tokens: Math.ceil(JSON.stringify(body).length / 4), output_tokens: 20 }
    if (!body.stream) {
      return new Response(JSON.stringify({ ...message, content, stop_reason, usage }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    const all: Json[] = [
      { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage } },
      ...content.flatMap((block, index) => (block.type === 'gone' ? [block] : streamed(block, index))),
      { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage },
      { type: 'message_stop' },
    ]
    const end = all.findIndex((e) => e.type === 'gone')
    const events = end < 0 ? all : all.slice(0, end - 1)
    return new Response(
      events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } }
    )
  }
  return { fetch: fetch as typeof globalThis.fetch, sent, refused }
}

function streamed(block: Json, index: number): Json[] {
  const delta = (d: Json) => ({ type: 'content_block_delta', index, delta: d })
  const [empty, ...deltas] =
    block.type === 'thinking'
      ? [
          { ...block, thinking: '', signature: '' },
          delta({ type: 'thinking_delta', thinking: block.thinking }),
          delta({ type: 'signature_delta', signature: block.signature }),
        ]
      : block.type === 'text'
        ? [{ ...block, text: '' }, delta({ type: 'text_delta', text: block.text })]
        : [
            { ...block, input: {} },
            delta({ type: 'input_json_delta', partial_json: JSON.stringify(block.input) }),
          ]
  return [
    { type: 'content_block_start', index, content_block: empty },
    ...deltas,
    { type: 'content_block_stop', index },
  ]
}
