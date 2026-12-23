/** A summary that stops at its output limit says so (janhq/jan#9824). */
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
