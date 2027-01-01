import { describe, expect, it, vi } from 'vitest'
import type { UIMessage, UIMessageChunk } from 'ai'
import { runTurn } from '@/lib/coworkRunner'
import { coworkTurnsToUIMessages } from '@/lib/coworkTurns'
import type { CoworkTurn } from '@/types/coworkSession'
import { createRunState } from '../runState'
import { createStepHandlers, type StepHandlersContext } from '../stepHandlers'
import { createStreamSink, type StreamSinkContext } from '../streamSink'

const TOKENS = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }

const says = (text: string, finishReason = 'stop'): UIMessageChunk[] => [
  ...(text.match(/.{1,5}/gs) ?? []).map((delta) => ({ type: 'text-delta', id: 't', delta }) as UIMessageChunk),
  {
    type: 'finish',
    messageMetadata: { finishReason, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
  } as unknown as UIMessageChunk,
]
const calls = (name: string): UIMessageChunk[] => [
  { type: 'tool-input-available', toolCallId: 'c1', toolName: name, input: {} } as UIMessageChunk,
]

/** The rows a run leaves behind, and what they showed after every delta. */
async function rowsOf(
  steps: (UIMessageChunk[] | Error)[],
  between?: (push: (turns: CoworkTurn[]) => void, step: number) => void
) {
  const rs = createRunState([{ role: 'user', content: 'write it' }])
  const seen: string[] = []
  const look = () => void seen.push(shown(rs.runTurns))
  const pushLive = (turns: CoworkTurn[]) => {
    rs.runTurns = [...rs.runTurns, ...turns]
    look()
  }
  const decodeClock = { tick: vi.fn(), endStep: vi.fn(), reset: vi.fn(), result: () => ({}) }
  const { sink, streamed, clearStreamedTurns } = createStreamSink({
    rs,
    run: {},
    decodeClock,
    scheduleFrame: look,
    publish: look,
    pushLive,
    saveInFlight: vi.fn(),
    anchorMessageId: () => undefined,
    setThinking: vi.fn(),
  } as unknown as StreamSinkContext)
  const { onStep } = createStepHandlers({
    rs,
    sid: 's',
    runId: 'r',
    run: {},
    modelId: 'm',
    runDeadline: {},
    transport: { answering: () => undefined },
    decodeClock,
    streamed,
    latestSnapshot: () => undefined,
    originOfPath: () => 'sandbox',
    saveInFlight: vi.fn(),
    pushLive,
  } as unknown as StepHandlersContext)
  let at = 0
  let id = 0
  await runTurn({
    messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'write it' }] } as UIMessage],
    signal: new AbortController().signal,
    deps: {
      sendStep: async () => {
        clearStreamedTurns()
        const step = steps[at++]
        between?.(pushLive, at)
        return new ReadableStream({
          start(c) {
            if (step instanceof Error) {
              c.enqueue({ type: 'text-delta', id: 't', delta: 'a few words, then ' } as UIMessageChunk)
              setTimeout(() => c.error(step), 0)
              return
            }
            for (const chunk of step) c.enqueue(chunk)
            c.close()
          },
        })
      },
      dispatch: async () => ({ output: 'ok' }),
      sink,
      onStep,
      nextMessageId: () => `m${id++}`,
    },
  } as never)
  return { rows: rs.runTurns, seen }
}

/** The answer as the page draws it: its text blocks, one under the other. */
const shown = (rows: CoworkTurn[]): string =>
  coworkTurnsToUIMessages(rows)
    .filter((m) => m.role === 'assistant')
    .flatMap((m) => m.parts.map((p) => (p.type === 'text' ? p.text : '')))
    .filter(Boolean)
    .join('\n¶\n')

describe('an answer the reply limit cut in pieces', () => {
  const CODE = 'Run this:\n```py\nfor x in range(3):\n    pri'
  const REST = 'print(x)\n```\nThat is all.'
  const WHOLE = 'Run this:\n```py\nfor x in range(3):\n    print(x)\n```\nThat is all.'

  it('is one text again, with the word it was cut in', async () => {
    const { rows, seen } = await rowsOf([says(CODE, 'length'), says(REST)])
    expect(shown(rows)).toBe(WHOLE)
    // At no time was half of a code block drawn apart from the rest of it.
    expect(seen.filter((text) => text.includes('¶'))).toEqual([])
    // The last row with words is what other surfaces take for the answer.
    expect(rows.filter((row) => row.role === 'assistant' && row.content).map((row) => row.content)).toEqual([WHOLE])
  })

  it('still counts what each of its requests used', async () => {
    const { rows } = await rowsOf([says(CODE, 'length'), says(REST)])
    expect(rows.flatMap((row) => (row.usage ? [row.usage.total_tokens] : []))).toEqual([
      TOKENS.total_tokens,
      TOKENS.total_tokens,
    ])
  })

  it('goes on past a reply without words and past the line of a summary', async () => {
    const { rows } = await rowsOf([says(CODE, 'length'), says('', 'length'), says(REST)], (push, step) => {
      if (step === 3) push([{ role: 'assistant', content: '', compaction: { at: 1 } } as never])
    })
    expect(shown(rows)).toBe(WHOLE)
  })

  it('keeps what it had when a piece breaks off and is asked for again', async () => {
    const { rows, seen } = await rowsOf([says(CODE, 'length'), new Error('socket closed'), says(REST)])
    expect(shown(rows)).toBe(WHOLE)
    const from = seen.findIndex((text) => text.includes('range(3)'))
    expect(seen.slice(from).filter((text) => !text.includes('range(3)'))).toEqual([])
    expect(seen.at(-1)).not.toContain('a few words')
  })

  it('leaves what the model says after its next tool on its own', async () => {
    const { rows } = await rowsOf([
      says('I look at the', 'length'),
      [...says('the file.').slice(0, -1), ...calls('read')],
      says('It is empty.'),
    ])
    expect(shown(rows)).toBe('I look at the file.\n¶\nIt is empty.')
  })
})
