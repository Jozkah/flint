/** What a summary loses where there is no room for all of it. */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const runUtilityAgent = vi.hoisted(() => vi.fn())
vi.mock('@/lib/utilityAgents', () => ({ runUtilityAgent }))
vi.mock('@/lib/model-factory', () => ({ ModelFactory: {} }))
vi.mock('@/hooks/useModelProvider', () => ({ useModelProvider: {} }))
vi.mock('@/hooks/useAppState', () => ({ useAppState: {} }))

import { CUT_OFF_SUMMARY_NOTE, modelSummarizer } from '../compactionSummarizer'

const answers = (text: string, cutOff: boolean) =>
  runUtilityAgent.mockImplementation(async (req: { onTruncated?: () => void }) => {
    if (cutOff) req.onTruncated?.()
    return text
  })

const summarize = () =>
  modelSummarizer({ provider: 'p', modelId: 'm', session: 's', model: () => ({}) as never })('user: hi')

beforeEach(() => {
  runUtilityAgent.mockReset()
})

describe('a transcript that its window has no room for', () => {
  // Its beginning was cut off, and an earlier summary stands there.
  it('loses its middle, not the earlier summary it opens with', async () => {
    answers('<summary>ok</summary>', false)
    await modelSummarizer({
      provider: 'p',
      modelId: 'm',
      session: 's',
      model: () => ({}) as never,
      window: 4_096,
      maxOutputTokens: 512,
    })(`earlier summary: the code word is amber heron\n\n${'old '.repeat(4_000)}\n\nuser: my latest question`)
    const { content } = runUtilityAgent.mock.calls[0][0].messages[0]
    expect(content).toContain('the code word is amber heron')
    expect(content).toContain('my latest question')
    expect(content).toContain('characters left out of this transcript')
    expect(content.length).toBeGreaterThan(7_100)
    expect(content.length).toBeLessThan(7_400)
  })
})

describe('a transcript that is refused for its length', () => {
  const asks = (window?: number) =>
    modelSummarizer({ provider: 'p', modelId: 'm', session: 's', model: () => ({}) as never, window })
  const transcript = `the code word is amber heron\n\n${'old '.repeat(30_000)}\n\nuser: my latest question`
  const sent = () =>
    runUtilityAgent.mock.calls.map(([asked]) => asked.messages[0].content as string)

  // A window nobody knows, and one that was stated larger than it is.
  it.each([undefined, 32_768])('is read as far as it goes in (%s)', async (window) => {
    runUtilityAgent.mockImplementation(async ({ messages }: { messages: { content: string }[] }) => {
      if (messages[0].content.length > 20_000) throw new Error('prompt is too long')
      return '<summary>ok</summary>'
    })
    expect(await asks(window)(transcript)).toBe('<summary>ok</summary>')
    const last = sent().at(-1)!
    expect(last).toMatch(/^Summarize this earlier part/)
    expect(last).toContain('the code word is amber heron')
    expect(last).toContain('my latest question')
    expect(last.length).toBeGreaterThan(9_000)
    expect(sent().length).toBeLessThan(6)
  })

  it('is given up when it is refused for another reason', async () => {
    runUtilityAgent.mockRejectedValue(new Error('no such key'))
    await expect(asks()(transcript)).rejects.toThrow('no such key')
    expect(sent()).toHaveLength(1)
  })
})

// janhq/jan#9824
describe('a summary cut off at its output limit', () => {
  it('ends with a note the model can read', async () => {
    answers('<analysis>plan</analysis><summary>- chose sqlite\n- next: wri', true)
    expect(await summarize()).toBe(`- chose sqlite\n- next: wri\n\n${CUT_OFF_SUMMARY_NOTE}`)
  })

  it('is empty when it never got past its analysis, so the fallback is used', async () => {
    answers('<analysis>first, the user asked', true)
    expect(await summarize()).toBe('')
  })

  it('is left alone when it finished', async () => {
    answers('<summary>- chose sqlite</summary>', false)
    expect(await summarize()).toBe('<summary>- chose sqlite</summary>')
  })
})
