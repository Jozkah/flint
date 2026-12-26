/**
 * An imitation of OpenAI's Responses API and what it holds a history to: an
 * item can be named only once its reply was finished and stored, a call that is
 * named needs the reasoning before it, reasoning needs what followed it, and
 * sealed reasoning is read only by the service that sealed it.
 */

type Json = Record<string, unknown>

/** An item of a reply. */
export type Item =
  | { type: 'reasoning'; summary: string }
  | { type: 'message'; text: string }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }

export const thinks = (summary: string): Item => ({ type: 'reasoning', summary })
export const says = (text: string): Item => ({ type: 'message', text })
export const calls = (call_id: string, name: string, args: Json = { q: 'x' }): Item => ({
  type: 'function_call',
  call_id,
  name,
  arguments: JSON.stringify(args),
})

export type Sent = {
  model: string
  input: (Json & { type?: string; role?: string; id?: string })[]
  store?: boolean
  tools?: { name: string }[]
}

let services = 0

/**
 * Gives `replies` in order and then the last one for ever; refusals use none
 * up. `keeps` is false for an organization with zero data retention, and for
 * a server that has no store at all.
 */
export function responsesServer(replies: Item[][], { keeps = true } = {}) {
  const service = ++services
  const sent: Sent[] = []
  const refused: string[] = []
  const stored = new Map<string, Json>()
  let made = 0

  const complaint = ({ input }: Sent): string | undefined => {
    const items: Json[] = []
    for (const item of input) {
      if (item.type !== 'item_reference') {
        items.push(item)
        continue
      }
      const known = stored.get(String(item.id))
      if (!known) {
        return `Item with id '${item.id}' not found.${keeps ? '' : ' Items are not persisted when `store` is set to false. Try again with `store` set to true, or remove this item from your input.'}`
      }
      items.push(known)
    }
    for (const [at, item] of items.entries()) {
      const next = items[at + 1]
      const follows = next && (next.type === 'function_call' || next.role === 'assistant' || next.type === 'message' || next.type === 'reasoning')
      if (item.type === 'reasoning' && !follows) {
        return `Item '${item.id}' of type 'reasoning' was provided without its required following item.`
      }
      if (item.type === 'reasoning' && !String(item.encrypted_content).startsWith(`sealed-by-${service}-`)) {
        return `The encrypted content for item ${item.id} could not be verified. Reason: Encrypted content could not be decrypted or parsed.`
      }
      if (item.type === 'function_call' && item.id) {
        const needs = stored.get(String(item.id))?.reasoning
        if (needs && !items.some((other) => other.id === needs)) {
          return `Item '${item.id}' of type 'function_call' was provided without its required 'reasoning' item: '${needs}'.`
        }
      }
    }
    return undefined
  }

  const fetch = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Sent
    const answered = sent.length - refused.length
    sent.push(body)
    const complains = complaint(body)
    if (complains) {
      refused.push(complains)
      return new Response(
        JSON.stringify({
          error: { message: complains, type: 'invalid_request_error', param: 'input', code: null },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } }
      )
    }
    const reply = `${service}_${answered + 1}`
    let reasoning: string | undefined
    const items = replies[Math.min(answered, replies.length - 1)].map((item): Json => {
      const n = `${reply}_${++made}`
      if (item.type === 'reasoning') {
        reasoning = `rs_${n}`
        return {
          type: 'reasoning',
          id: reasoning,
          summary: [{ type: 'summary_text', text: item.summary }],
          encrypted_content: `sealed-by-${service}-${n}`,
        }
      }
      if (item.type === 'message') {
        return {
          type: 'message',
          role: 'assistant',
          id: `msg_${n}`,
          content: [{ type: 'output_text', text: item.text, annotations: [] }],
          reasoning,
        }
      }
      return { ...item, id: `fc_${n}`, reasoning }
    })
    const events: Json[] = [
      { type: 'response.created', response: { id: `resp_${reply}`, created_at: 1, model: body.model } },
      ...items.flatMap((item, output_index) => streamed(item, output_index)),
      {
        type: 'response.completed',
        response: { usage: { input_tokens: 10, output_tokens: 5 } },
      },
    ]
    const encoder = new TextEncoder()
    return new Response(
      new ReadableStream<Uint8Array>({
        // One at a time, and stored only once all of it was sent: a reply that
        // is called off is not one that can be named.
        async pull(c) {
          await new Promise((read) => setTimeout(read, 20))
          if (init?.signal?.aborted) return c.error(init.signal.reason)
          const event = events.shift()
          if (!event) {
            if (keeps && body.store !== false) {
              for (const item of items) stored.set(String(item.id), item)
            }
            return c.close()
          }
          c.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`))
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    )
  }) as unknown as typeof globalThis.fetch

  return { fetch, sent, refused }
}

function streamed(made: Json, output_index: number): Json[] {
  const item = { ...made }
  delete item.reasoning
  const item_id = item.id
  const added = (over: Json) => ({
    type: 'response.output_item.added',
    output_index,
    item: { ...item, ...over },
  })
  const done = {
    type: 'response.output_item.done',
    output_index,
    item: item.type === 'reasoning' ? item : { ...item, status: 'completed' },
  }
  if (item.type === 'reasoning') {
    const [{ text }] = item.summary as { text: string }[]
    const part = { item_id, output_index, summary_index: 0 }
    return [
      added({ summary: [], encrypted_content: null }),
      { type: 'response.reasoning_summary_part.added', ...part },
      { type: 'response.reasoning_summary_text.delta', ...part, delta: text },
      { type: 'response.reasoning_summary_part.done', ...part },
      done,
    ]
  }
  if (item.type === 'message') {
    const [{ text }] = item.content as { text: string }[]
    return [
      added({ content: [] }),
      { type: 'response.output_text.delta', item_id, output_index, content_index: 0, delta: text },
      done,
    ]
  }
  return [
    added({ arguments: '' }),
    { type: 'response.function_call_arguments.delta', item_id, output_index, delta: item.arguments },
    done,
  ]
}
