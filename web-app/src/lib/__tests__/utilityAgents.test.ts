/**
 * Hidden utility agents (AH-208): no tools, not shown, always recorded, and
 * the record never holds what was said.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const generateText = vi.fn()
vi.mock('ai', () => ({
  generateText: (...a: unknown[]) => generateText(...a),
}))
const invoke = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...a: unknown[]) => invoke(...a),
}))

import { runUtilityAgent } from '../utilityAgents'

const request = (over = {}) => ({
  kind: 'title' as const,
  session: 'thread-1',
  model: {} as never,
  modelId: 'pxa-27b',
  messages: [
    { role: 'user' as const, content: 'the user said something private' },
  ],
  maxOutputTokens: 64,
  ...over,
})

const recorded = () =>
  invoke.mock.calls
    .filter((c) => c[0] === 'utility_agent_record')
    .map((c) => c[1].record)

beforeEach(() => {
  generateText.mockReset()
  invoke.mockReset().mockResolvedValue(undefined)
})

describe('runUtilityAgent', () => {
  it('calls the model with no tools and tool use switched off', async () => {
    generateText.mockResolvedValue({
      text: 'Trip plan',
      usage: { inputTokens: 40, outputTokens: 3 },
    })
    await runUtilityAgent(request())
    const args = generateText.mock.calls[0][0]
    expect(args.tools).toBeUndefined()
    expect(args.toolChoice).toBe('none')
  })

  it('says when the answer stopped at the output limit, and only then', async () => {
    const onTruncated = vi.fn()
    generateText.mockResolvedValue({ text: 'done', finishReason: 'stop' })
    await runUtilityAgent(request({ onTruncated }))
    expect(onTruncated).not.toHaveBeenCalled()
    generateText.mockResolvedValue({ text: 'half a', finishReason: 'length' })
    expect(await runUtilityAgent(request({ onTruncated }))).toBe('half a')
    expect(onTruncated).toHaveBeenCalledOnce()
  })

  it('records a success with counts and without content', async () => {
    generateText.mockResolvedValue({
      text: 'Trip plan to Lisbon',
      usage: { inputTokens: 40, outputTokens: 3 },
    })
    expect(await runUtilityAgent(request())).toBe('Trip plan to Lisbon')
    const [entry] = recorded()
    expect(entry).toMatchObject({
      kind: 'title',
      session: 'thread-1',
      model: 'pxa-27b',
      outcome: 'succeeded',
      promptTokens: 40,
      completionTokens: 3,
      toolsOffered: false,
    })
    const serialized = JSON.stringify(entry)
    expect(serialized).not.toContain('private')
    expect(serialized).not.toContain('Lisbon')
  })

  it('records a failure and still throws it to the caller', async () => {
    generateText.mockRejectedValue(new Error('server said no'))
    await expect(runUtilityAgent(request())).rejects.toThrow('server said no')
    expect(recorded()[0].outcome).toBe('failed')
    expect(JSON.stringify(recorded()[0])).not.toContain('server said no')
  })

  it('records a cancellation as cancelled, not as a failure', async () => {
    const controller = new AbortController()
    controller.abort()
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
    generateText.mockRejectedValue(abort)
    await expect(
      runUtilityAgent(request({ abortSignal: controller.signal }))
    ).rejects.toThrow()
    expect(recorded()[0].outcome).toBe('cancelled')
  })

  it('never fails the call because the record could not be written', async () => {
    invoke.mockRejectedValue(new Error('no backend'))
    generateText.mockResolvedValue({ text: 'ok', usage: {} })
    await expect(runUtilityAgent(request())).resolves.toBe('ok')
  })
})

describe('a model that thinks before it answers', () => {
  const spent = (text: string, outputTokens = 512) => ({
    text,
    finishReason: 'length',
    usage: { inputTokens: 40, outputTokens },
  })
  const answers = (text: string) => ({
    text,
    finishReason: 'stop',
    usage: { inputTokens: 40, outputTokens: 900 },
  })

  it.each([
    ['nothing but hidden thinking', ''],
    ['thinking that was cut off', '<think>The user wants a summary, so first'],
    ['notes that were cut off', '<analysis>The conversation opens with'],
  ])('is asked again without a limit when it wrote %s', async (modelId, text) => {
    generateText
      .mockResolvedValueOnce(spent(text))
      .mockResolvedValueOnce(answers('The answer.'))

    expect(
      await runUtilityAgent(request({ modelId, kind: 'summary', maxOutputTokens: 512 }))
    ).toBe('The answer.')
    expect(generateText.mock.calls.map(([sent]) => sent.maxOutputTokens)).toEqual(
      [512, undefined]
    )
    // Both requests were made, so both are accounted for.
    expect(recorded()).toHaveLength(1)
    expect(recorded()[0]).toMatchObject({
      outcome: 'succeeded',
      promptTokens: 80,
      completionTokens: 1412,
    })
  })

  // Every summary of a long conversation cost it one request for nothing.
  it('is asked without one from then on', async () => {
    const thinker = { modelId: 'thinker', kind: 'summary', maxOutputTokens: 512 }
    generateText.mockResolvedValueOnce(spent('')).mockResolvedValue(answers('The answer.'))
    await runUtilityAgent(request(thinker))
    await runUtilityAgent(request(thinker))
    await runUtilityAgent(request({ ...thinker, modelId: 'another' }))
    await runUtilityAgent(request({ ...thinker, kind: 'title' }))
    expect(generateText.mock.calls.map(([sent]) => sent.maxOutputTokens)).toEqual([
      512,
      undefined,
      undefined,
      512,
      512,
    ])
  })

  it.each([
    ['shown', { reasoningText: 'The user wants a summary.' }],
    ['only counted', { usage: { outputTokens: 512, outputTokenDetails: { reasoningTokens: 400 } } }],
    ['left in the answer', { text: '<think>A summary.</think>- the first ha' }],
  ])('is asked again when thinking, %s, left no room for all of it', async (modelId, over) => {
    generateText
      .mockResolvedValueOnce({ ...spent('- the first ha'), ...over })
      .mockResolvedValueOnce(answers('The answer.'))
    expect(
      await runUtilityAgent(request({ modelId, kind: 'summary', maxOutputTokens: 512 }))
    ).toBe('The answer.')
    expect(generateText.mock.calls.map(([sent]) => sent.maxOutputTokens)).toEqual([512, undefined])
  })

  it.each([
    ['did not think', spent('- the first half of a long summ')],
    ['wrote all that was asked for', { ...spent('word '.repeat(600)), reasoningText: 'Hm.' }],
  ])('keeps an answer that was cut short when it %s', async (modelId, reply) => {
    generateText.mockResolvedValue(reply)
    expect(
      await runUtilityAgent(request({ modelId, kind: 'summary', maxOutputTokens: 512 }))
    ).toBe(reply.text)
    expect(generateText).toHaveBeenCalledTimes(1)
  })

  it('takes silence for an answer when there was room for more', async () => {
    generateText.mockResolvedValue({ text: '', finishReason: 'stop', usage: {} })
    expect(await runUtilityAgent(request({ kind: 'summary' }))).toBe('')
    expect(generateText).toHaveBeenCalledTimes(1)
  })

  it('does not think twice about a title', async () => {
    generateText.mockResolvedValue(spent(''))
    expect(await runUtilityAgent(request({ kind: 'title' }))).toBe('')
    expect(generateText).toHaveBeenCalledTimes(1)
  })
})
