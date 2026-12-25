/**
 * Helper requests whose material may be larger than the window of the model
 * that reads it. The model call is scripted by size: what is sent, and how much
 * the answer may take of the window, decide whether it is refused.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const runUtilityAgent = vi.hoisted(() => vi.fn())
vi.mock('@/lib/utilityAgents', () => ({ runUtilityAgent }))

import { runUtilityAgentWithin } from '../utilityWindow'
import { contextSafetyMargin, estimateTokens } from '../context-manager'
import type { UtilityRequest } from '../utilityAgents'

type Message = UtilityRequest['messages'][number]
const words = (chars: number) => 'some words '.repeat(chars / 11).padEnd(chars, '.')
const material = (chars: number) => `BEGIN ${words(chars - 10)} END`

const request = (messages: Message[], maxOutputTokens = 1_000): UtilityRequest => ({
  kind: 'classify',
  session: 's',
  model: {} as never,
  modelId: 'm',
  system: 'You check.',
  messages,
  maxOutputTokens,
})

const sent = () => runUtilityAgent.mock.calls.map(([asked]) => asked as UtilityRequest)
const size = ({ system, messages, maxOutputTokens }: UtilityRequest) =>
  estimateTokens(system ?? '') +
  estimateTokens(messages.map((m) => String(m.content)).join('')) +
  maxOutputTokens
const texts = ({ messages }: UtilityRequest) => messages.map((m) => String(m.content))

/** A server that counts the answer it may be asked for toward its window. */
const hasRoomFor = (window: number) =>
  runUtilityAgent.mockImplementation(async (asked: UtilityRequest) => {
    if (size(asked) > window) throw new Error(`prompt is too long: more than ${window} tokens`)
    return 'yes'
  })

beforeEach(() => {
  runUtilityAgent.mockReset()
})

describe('a helper request with something to read', () => {
  it('is sent as it is where that fits', async () => {
    hasRoomFor(200_000)
    const messages: Message[] = [{ role: 'user', content: material(60_000) }]
    for (const window of [null, 200_000]) {
      expect(await runUtilityAgentWithin(window, request(messages))).toEqual({
        text: 'yes',
        shortened: false,
      })
    }
    expect(sent().map((r) => r.messages)).toEqual([messages, messages])
    expect(sent().map((r) => r.maxOutputTokens)).toEqual([1_000, 1_000])
  })

  it.each([4_096, 8_192, 32_768])('is cut to a window of %i before it is sent', async (window) => {
    hasRoomFor(window)
    const messages: Message[] = [
      { role: 'user', content: words(1_000) },
      { role: 'user', content: material(300_000) },
    ]
    const asking = { ...request(messages, 6_000), system: words(1_000) }
    const reply = await runUtilityAgentWithin(window, asking)
    expect(reply).toEqual({ text: 'yes', shortened: true })
    expect(sent()).toHaveLength(1)
    const [asked] = sent()
    expect(asked.maxOutputTokens).toBe(Math.min(6_000, window / 2))
    const left = window - contextSafetyMargin(window) - size(asked)
    // The note on what is left out comes on top, from the margin.
    expect(left).toBeGreaterThan(-50)
    expect(left).toBeLessThan(50)
  })

  it('leaves out the middle of the longest message and nothing else', async () => {
    hasRoomFor(6_000)
    const reminder = 'Reply again with the verdict first.'
    await runUtilityAgentWithin(
      null,
      request([
        { role: 'user', content: material(100_000) },
        { role: 'assistant', content: 'Looks fine.' },
        { role: 'user', content: reminder },
      ])
    )
    const [work, ...rest] = texts(sent().at(-1)!)
    expect(rest).toEqual(['Looks fine.', reminder])
    expect(work).toMatch(/^BEGIN /)
    expect(work).toMatch(/ END$/)
    // Counted from the whole, however often it was cut.
    const [note, count] = work.match(
      /\[\.\.\. ([\d,]+) characters left out here to make it fit, not in the original \.\.\.\]\n/
    )!
    expect(Number(count.replace(/,/g, ''))).toBe(100_000 - (work.length - note.length - 1))
    expect(work.match(/left out/g)).toHaveLength(1)
  })

  it('is halved for a server that says it is too long, whatever was known', async () => {
    for (const window of [null, 32_768]) {
      runUtilityAgent.mockReset()
      hasRoomFor(8_000)
      expect(
        await runUtilityAgentWithin(window, request([{ role: 'user', content: material(80_000) }]))
      ).toEqual({ text: 'yes', shortened: true })
      expect(sent().map((r) => Math.round(texts(r)[0].length / 1_000))).toEqual([80, 40, 20])
    }
  })

  /** One that has room for `room` tokens, and says that it has `named`. */
  const says = (named: number, room = named) =>
    runUtilityAgent.mockImplementation(async (asked: UtilityRequest) => {
      if (size(asked) > room) {
        throw new Error(
          `This model's maximum context length is ${named} tokens. However, your messages resulted in ${Math.max(size(asked), named + 1)} tokens.`
        )
      }
      return 'yes'
    })

  // Seen live: five tries, and a third of what there was room for.
  it('fills the window a refusal names, at the second try', async () => {
    for (const window of [null, 1_048_576]) {
      runUtilityAgent.mockReset()
      says(8_192)
      const learned = vi.fn()
      const asked = request([{ role: 'user', content: material(80_000) }], 6_000)
      expect(await runUtilityAgentWithin(window, asked, learned)).toEqual({ text: 'yes', shortened: true })
      expect(sent()).toHaveLength(2)
      expect(sent()[1].maxOutputTokens).toBe(4_096)
      expect(size(sent()[1])).toBeGreaterThan(6_500)
      expect(learned.mock.calls).toEqual([[8_192]])
    }
  })

  it('still gets through where the server counts more than we do', async () => {
    says(8_192, 5_000)
    const asked = request([{ role: 'user', content: material(80_000) }])
    expect(await runUtilityAgentWithin(null, asked)).toEqual({ text: 'yes', shortened: true })
    expect(sent().length).toBeLessThan(5)
    // What fits by our count is refused all the same: not asked twice.
    runUtilityAgent.mockReset()
    says(8_192, 3_000)
    const small = request([{ role: 'user', content: material(20_000) }])
    await runUtilityAgentWithin(null, small)
    const sizes = sent().map(size)
    expect(new Set(sizes).size).toBe(sizes.length)
  })

  it('does not take a larger window than the one that is known', async () => {
    says(8_192, 3_000)
    const learned = vi.fn()
    await runUtilityAgentWithin(4_096, request([{ role: 'user', content: material(80_000) }]), learned)
    expect(learned).not.toHaveBeenCalled()
  })

  it('ends when what is left is not the reason', async () => {
    hasRoomFor(500)
    const asked = request([{ role: 'user', content: material(5_000) }])
    await expect(runUtilityAgentWithin(null, asked)).rejects.toThrow('too long')
    expect(sent().length).toBeLessThan(6)
    expect(texts(sent().at(-1)!)[0].length).toBeGreaterThan(1_000)
  })

  it('says something of it however little room there seems to be', async () => {
    runUtilityAgent.mockResolvedValue('yes')
    const asked = { ...request([{ role: 'user', content: material(9_000) }]), system: words(8_000) }
    await runUtilityAgentWithin(1_024, asked)
    expect(texts(sent()[0])[0]).toMatch(/^BEGIN [^]{1000,1100} END$/)
  })

  it('does not go on about any other failure', async () => {
    runUtilityAgent.mockRejectedValue(new Error('no such key'))
    const asked = request([{ role: 'user', content: material(50_000) }])
    await expect(runUtilityAgentWithin(null, asked)).rejects.toThrow('no such key')
    expect(sent()).toHaveLength(1)
  })

  it('leaves a picture alone', async () => {
    runUtilityAgent.mockResolvedValue('A cat.')
    const content = [{ type: 'image' as const, image: 'data:image/png;base64,AAAA' }]
    await runUtilityAgentWithin(4_096, request([{ role: 'user', content }]))
    expect(sent()[0].messages).toEqual([{ role: 'user', content }])
  })
})
