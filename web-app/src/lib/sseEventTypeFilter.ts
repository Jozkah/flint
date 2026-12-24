/**
 * W3C-compliant SSE event-type filtering for OpenAI-compatible streams.
 *
 * The Vercel AI SDK's `parseJsonEventStream` destructures only the `data:`
 * field of each SSE event and discards the `event:` type, then validates every
 * payload against the `chat.completion.chunk` schema. Servers that interleave
 * custom named events (e.g. `event: hermes.tool.progress`) therefore trip a
 * fatal "Type validation failed" and the whole stream aborts.
 *
 * Per the SSE spec an event's type defaults to "message"; a client with no
 * handler for other types must ignore them. This filter drops every frame
 * whose event type is not the default before the SDK ever parses it. Only
 * `error` is kept, as an event like any other: LM Studio tells a failure so, and
 * without it the reply just ended, empty, and nobody knew the prompt was too long.
 */
import { distinct } from '@/lib/model/callIds'
import { isWholeObject } from '@/lib/toolCallRepair'

const FRAME_SEPARATOR = /\r\n\r\n|\n\n|\r\r/

/** Returns the frame's SSE event type, defaulting to "message". */
function eventTypeOf(frame: string): string {
  let type = 'message'
  for (const line of frame.split(/\r\n|\n|\r/)) {
    if (!line.startsWith('event:')) continue
    let value = line.slice('event:'.length)
    if (value.startsWith(' ')) value = value.slice(1)
    // An empty event field dispatches as "message" per spec.
    type = value === '' ? 'message' : value
  }
  return type
}

/** What the SDK is given of a frame. */
const kept = (frame: string): string => {
  const type = eventTypeOf(frame)
  if (type === 'message') return frame
  return type === 'error' ? frame.replace(/^event:[^\r\n]*(\r\n|\n|\r)/gm, '') : ''
}

/**
 * Stateful, chunk-boundary-safe filter over the raw SSE text. Feed decoded
 * string chunks to `process()`; call `flush()` once at stream end to emit any
 * trailing frame that never received a terminating blank line.
 */
export class SseEventTypeFilter {
  private buffer = ''
  private position = 0
  private lineStart = 0

  process(chunk: string): string {
    this.buffer += chunk
    let out = ''
    while (this.position < this.buffer.length) {
      const char = this.buffer[this.position]
      if (char !== '\r' && char !== '\n') {
        this.position++
        continue
      }
      // A trailing CR may be the first half of CRLF in the next chunk.
      // Wait so retained frames preserve their original bytes.
      if (char === '\r' && this.position + 1 === this.buffer.length) break
      const end =
        this.position +
        (char === '\r' && this.buffer[this.position + 1] === '\n' ? 2 : 1)
      const emptyLine = this.position === this.lineStart
      this.position = end
      this.lineStart = end
      if (emptyLine) {
        out += kept(this.buffer.slice(0, end))
        this.buffer = this.buffer.slice(end)
        this.position = 0
        this.lineStart = 0
      }
    }
    return out
  }

  flush(): string {
    if (!this.buffer) return ''
    const frame = this.buffer
    this.buffer = ''
    this.position = 0
    this.lineStart = 0
    return kept(frame)
  }
}

/** Wraps an SSE byte stream, dropping any non-default (named) event frames. */
export function filterDefaultSseEvents(
  body: ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> {
  const filter = new SseEventTypeFilter()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const emit = (text: string, controller: TransformStreamDefaultController<Uint8Array>) => {
    if (text) controller.enqueue(encoder.encode(text))
  }
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        emit(filter.process(decoder.decode(chunk, { stream: true })), controller)
      },
      flush(controller) {
        emit(filter.process(decoder.decode()), controller)
        emit(filter.flush(), controller)
      },
    })
  )
}

type Piece = {
  index?: number | null
  id?: string | null
  function?: { name?: string | null; arguments?: unknown } | null
}
type Call = { index: number; id: Piece['id']; name: string; args: string }

const textOf = (args: unknown): string =>
  typeof args === 'string' ? args : args == null ? '' : JSON.stringify(args)

/**
 * Puts the pieces of a reply's tool calls in order for the SDK: each call under
 * a number and an id of its own, named once, its arguments as text.
 *
 * Servers leave the number out, give two calls the same one, file the end of a
 * call under the next, or announce one that never gets a name (vLLM). The SDK
 * gives a whole reply up over some of these, and loses a call, or half of it,
 * over others.
 */
class OpenAiToolCallSseSanitizer {
  private buffer = ''
  private readonly calls: Call[] = []
  /** The call the server means by each of its numbers. */
  private readonly numbered = new Map<number, Call>()

  /** `used`: the ids of the conversation's calls so far, to which these are added. */
  constructor(private readonly used: Set<string>) {}

  /** The call a piece belongs to, and whether it is the first of it. */
  private callOf({ index, id }: Piece, name: string, args: string): [Call | undefined, boolean] {
    const last = this.calls[this.calls.length - 1] as Call | undefined
    const call =
      index != null
        ? this.numbered.get(index)
        : id
          ? this.calls.find((c) => c.id === id)
          : last
    // Under a number of no call: the rest of what is being written, or nothing.
    if (!name) return [call ?? (args ? last : undefined), false]
    if (call?.name === name) {
      const otherId = !!id && id !== call.id
      const another = isWholeObject(call.args)
        ? otherId || args.trim() !== ''
        : otherId && args.trimStart().startsWith('{')
      if (!another) return [call, false]
    }
    const begun = { index: this.calls.length, id, name, args: '' }
    this.calls.push(begun)
    return [begun, true]
  }

  private inOrder(piece: Piece | null): object[] {
    if (!piece || typeof piece !== 'object') return []
    const { index, function: said } = piece
    const given = textOf(said?.arguments)
    const [call, first] = this.callOf(piece, said?.name?.trim() ? said.name : '', given)
    // Nothing belongs to arguments that are whole.
    if (!call || isWholeObject(call.args)) return []
    // An empty object to begin with only holds the place of what follows.
    const args = !call.args && given.trim() === '{}' ? '' : given
    if (!first && !args) return []
    if (index != null) this.numbered.set(index, call)
    call.args += args
    return [
      {
        ...piece,
        index: call.index,
        id: first ? distinct(piece.id ?? '', this.used) : undefined,
        function: { name: first ? call.name : undefined, arguments: args },
      },
    ]
  }

  private sanitizeFrame(frame: string): string {
    // Most frames are plain text deltas: skip the JSON parse for them.
    if (!frame.includes('"tool_calls"')) return frame
    const lines = frame.split(/\r\n|\n|\r/)
    const dataIndex = lines.findIndex((line) => line.startsWith('data:'))
    if (dataIndex < 0) return frame
    try {
      const payload = JSON.parse(lines[dataIndex].slice('data:'.length)) as {
        choices?: ({ delta?: { tool_calls?: unknown } | null } | null)[] | null
      }
      const delta = payload.choices?.[0]?.delta
      if (!Array.isArray(delta?.tool_calls)) return frame
      delta.tool_calls = delta.tool_calls.flatMap((piece) => this.inOrder(piece as Piece | null))
      lines[dataIndex] = `data: ${JSON.stringify(payload)}`
      return lines.join('\n')
    } catch {
      return frame
    }
  }

  process(chunk: string): string {
    this.buffer += chunk
    let out = ''
    for (;;) {
      const match = FRAME_SEPARATOR.exec(this.buffer)
      if (!match) break
      const end = match.index + match[0].length
      out += this.sanitizeFrame(this.buffer.slice(0, end))
      this.buffer = this.buffer.slice(end)
    }
    return out
  }

  flush(): string {
    if (!this.buffer) return ''
    const frame = this.buffer
    this.buffer = ''
    return this.sanitizeFrame(frame)
  }
}

/** Puts the tool calls of an OpenAI-compatible reply in order before the SDK reads it. */
export function sanitizeOpenAiToolCallSseEvents(
  body: ReadableStream<Uint8Array>,
  used = new Set<string>()
): ReadableStream<Uint8Array> {
  const sanitizer = new OpenAiToolCallSseSanitizer(used)
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const emit = (text: string, controller: TransformStreamDefaultController<Uint8Array>) => {
    if (text) controller.enqueue(encoder.encode(text))
  }
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        emit(sanitizer.process(decoder.decode(chunk, { stream: true })), controller)
      },
      flush(controller) {
        emit(sanitizer.process(decoder.decode()), controller)
        emit(sanitizer.flush(), controller)
      },
    })
  )
}
