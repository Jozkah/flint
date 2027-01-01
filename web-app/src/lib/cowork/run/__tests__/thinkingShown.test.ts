/**
 * Most services send what a model thinks apart from its answer. Cowork kept that
 * for the history but told the screen nothing of it. So a model that thought for
 * two minutes looked like one that does not answer, and the user was told to stop.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type { UIMessageChunk } from 'ai'
import { useCoworkRun } from '@/hooks/useCoworkRun'
import { runStatus } from '@/lib/runStatus'
import { consumeStep } from '../runStepStream'
import { createStreamSink, type StreamSinkContext } from '../streamSink'

const shown = () => !!useCoworkRun.getState().thinking.s

/** What the status line says two minutes after each piece of a step. */
async function linesOf(chunks: UIMessageChunk[]): Promise<string[]> {
  const rs = {
    runTurns: [{ role: 'tool', content: 'ok', callId: 'c0', name: 'read', status: 'done' }],
  } as unknown as StreamSinkContext['rs']
  const { sink } = createStreamSink({
    rs,
    run: { sessionId: 's', runId: 'r' } as never,
    decodeClock: { tick: () => {} } as never,
    scheduleFrame: () => {},
    publish: () => {},
    pushLive: (turns) => void rs.runTurns.push(...turns),
    saveInFlight: () => {},
    anchorMessageId: () => undefined,
    setThinking: (on) => useCoworkRun.getState().setThinking('s', on),
  })
  const lines: string[] = []
  let at = 0
  // Asked for the next piece only when the last one has been dealt with.
  const stream = new ReadableStream<UIMessageChunk>(
    {
      pull(c) {
        if (at > 0) lines.push(runStatus(true, rs.runTurns, undefined, shown())!.label(125_000))
        if (at < chunks.length) c.enqueue(chunks[at++])
        else c.close()
      },
    },
    { highWaterMark: 0 }
  )
  await consumeStep(stream, sink)
  return lines
}

describe('a model that thinks before it answers', () => {
  beforeEach(() => useCoworkRun.getState().startRun('s', 'r'))

  it('is said to think until it calls a tool', async () => {
    const lines = await linesOf([
      { type: 'reasoning-start', id: 'r1' },
      { type: 'reasoning-delta', id: 'r1', delta: 'The amounts are in cents, so' },
      { type: 'reasoning-delta', id: 'r1', delta: ' none may be a float.' },
      { type: 'reasoning-end', id: 'r1' },
      { type: 'tool-input-start', toolCallId: 'c1', toolName: 'write' },
    ])
    expect(lines).toEqual([
      'No reply to the tool results yet. Stop to cancel, or keep waiting.',
      'Thinking hard…',
      'Thinking hard…',
      'Thinking hard…',
      'Still running write…',
    ])
  })

  it('is said to write as soon as the answer begins', async () => {
    const lines = await linesOf([
      { type: 'reasoning-delta', id: 'r1', delta: 'Short is best.' },
      { type: 'text-delta', id: 't1', delta: 'It is done.' },
    ])
    expect(lines).toEqual(['Thinking hard…', 'Writing…'])
  })

  // While its calls run nothing more comes from the model.
  it('is not said to think any more when its reply has ended with a thought', async () => {
    const lines = await linesOf([
      { type: 'tool-input-start', toolCallId: 'c1', toolName: 'bash' },
      { type: 'reasoning-delta', id: 'r1', delta: 'That may take a while.' },
    ])
    expect(lines).toEqual(['Still running bash…', 'Still running bash…'])
    expect(shown()).toBe(false)
  })

  it('is not said to think any more when its run has ended', () => {
    useCoworkRun.getState().setThinking('s', true)
    useCoworkRun.getState().finishRun('s', 'r')
    expect(shown()).toBe(false)
  })
})
