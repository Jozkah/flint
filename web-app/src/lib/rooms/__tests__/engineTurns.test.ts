import { beforeEach, describe, expect, it, vi } from 'vitest'
import { contextSafetyMargin, estimateTokens } from '@/lib/context-manager'
import { forgetAllServerLimits } from '@/lib/contextLimitRecovery'
import { learnServerLimit } from '@/lib/runningWindow'
import { thinksFirst } from '@/lib/utilityAgents'
import type { StreamReplyInput, StreamReplyResult } from '../callError'
import { outputReserveTokens } from '../context'
import { runRoom } from '../engine'
import type { EngineDeps } from '../engineShared'
import type { ToolAccess } from '../types'
import {
  engineDeps,
  makeRoom,
  memoryPersistence,
  participant,
  seedMessages,
  seedRoom,
  uniqueText,
} from './helpers'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }))

const REPLY = 1_024
/** A turn whose tools take 8,000 tokens and brought back `results`. */
const used = (results: number) => (sent: number) => ({
  toolTokens: 8_000,
  toolActivity: [{ name: 'read' }] as unknown as StreamReplyResult['toolActivity'],
  usage: { inputTokens: sent + 8_000 + results, outputTokens: 50 },
})

/** So many messages of 400 tokens. */
const long = (count: number) =>
  Array.from({ length: count }, (_, n) => ({
    author: { kind: 'user' as const },
    text: `${n} ${uniqueText()} `.padEnd(400 * 3.5, 'lorem ipsum '),
  }))

/**
 * What a participant is sent, turn by turn, in a discussion longer than its
 * window. `reply` says what its tools took and brought back.
 */
async function turns(
  window: number,
  {
    access = 'full',
    replyTokens = REPLY,
    reply = () => ({}),
    ...over
  }: {
    access?: ToolAccess
    replyTokens?: number
    reply?: (sent: number) => Partial<StreamReplyResult>
  } & Partial<EngineDeps> = {}
) {
  const p = memoryPersistence()
  await seedRoom(
    p,
    makeRoom({
      participants: ['Alice', 'Bob'].map((name, order) =>
        participant(`p-${order}`, name, `provider-${'ab'[order]}`, `model-${order + 1}`, {
          order,
          toolAccess: access,
        } as never)
      ),
      limits: { maxTurns: 4, maxOutputTokensPerTurn: replyTokens } as never,
    })
  )
  await seedMessages(p, 'room-1', long(120))
  const sent: { prompt: number; talk: number; reply: number; window?: number }[] = []
  await runRoom(
    'room-1',
    engineDeps(
      p,
      async (input) => {
        const talk = estimateTokens(input.messages.map((m) => m.content).join('\n'))
        const prompt = estimateTokens(input.system) + talk
        const { window } = input.contextBudget ?? {}
        sent.push({ prompt, talk, reply: input.maxOutputTokens, window })
        return { text: uniqueText(), ...reply(prompt) }
      },
      { contextWindow: () => window, compaction: () => ({ enabled: false }), ...over }
    ),
    new AbortController().signal
  )
  return sent
}

/** What is left of the window beside the prompt and the reply. */
const left = (window: number, sent: { prompt: number }) =>
  window - outputReserveTokens(window, REPLY) - sent.prompt

describe('the discussion a participant with tools is sent', () => {
  it('leaves room for all tools before it is known what they take', async () => {
    const [first] = await turns(32_768)
    expect(left(32_768, first)).toBeGreaterThan(16_000)
  })

  it('then leaves room for what they took, and for their results', async () => {
    const [, , third] = await turns(32_768, { reply: () => ({ toolTokens: 15_000 }) })
    expect(left(32_768, third)).toBeGreaterThan(15_000 + 2_500)
    // And no more than that.
    expect(left(32_768, third)).toBeLessThan(15_000 + 8_000)
  })

  it('leaves room for as much as they brought back before', async () => {
    const [, , third] = await turns(32_768, { reply: used(6_000) })
    expect(left(32_768, third)).toBeGreaterThan(8_000 + 6_000)
  })

  it('does not take the tools for their results', async () => {
    const [, , third] = await turns(32_768, { reply: used(500) })
    expect(left(32_768, third)).toBeLessThan(8_000 + 8_000)
  })

  it('gives way to the tools in a small window, down to a share of it', async () => {
    const [, , third] = await turns(16_384, { reply: () => ({ toolTokens: 8_000 }) })
    expect(left(16_384, third)).toBeGreaterThan(8_000)
    const [, , crowded] = await turns(16_384, { reply: () => ({ toolTokens: 30_000 }) })
    expect(crowded.prompt).toBeGreaterThan(16_384 / 6)
  })

  it('has a long reply give way as well', async () => {
    const [beside] = await turns(8_192, { access: 'read', replyTokens: 8_192 })
    expect(beside.reply).toBe(2_048)
    expect(beside.talk).toBeGreaterThan(8_192 / 7)
    const [alone] = await turns(8_192, { access: 'none', replyTokens: 8_192 })
    expect(alone.reply).toBe(4_096)
  })
})

/**
 * Someone answered "Use 8,192 (safe default)". That keeps the discussion small;
 * the model may well have a million.
 */
describe('a window nobody knows', () => {
  const nobody = { contextWindow: undefined, replyTokens: 4_096 }

  it.each(['read', 'none'] as const)(
    'has the discussion kept small, and nothing else (tools: %s)',
    async (access) => {
      for (const sent of await turns(0, { ...nobody, access })) {
        expect(sent.prompt + 2_048).toBeLessThan(8_192)
        expect(sent.talk).toBeGreaterThan(8_192 / 7)
        expect(sent.reply).toBe(4_096)
        // What tells the turn to hold tools back and to end its tool loop early.
        expect(sent.window).toBe(0)
      }
    }
  )

  it('is known once a server names it, also a larger one', async () => {
    let refused = false
    const [first, again, , third] = await turns(0, {
      ...nobody,
      access: 'none',
      reply: () => {
        if (refused) return {}
        refused = true
        throw new Error(
          "This model's maximum context length is 32768 tokens. However, you requested 34000 tokens"
        )
      },
    })
    expect(first.window).toBe(0)
    expect(again.window).toBe(32_768)
    expect(third.window).toBe(32_768)
    expect(third.prompt).toBeGreaterThan(8_192)
  })
})

describe('the window a model runs in', () => {
  beforeEach(() => forgetAllServerLimits())

  const longest = async (over: Parameters<typeof turns>[1], described = 32_768) =>
    Math.max(...(await turns(described, { access: 'none', ...over })).map((s) => s.prompt + s.reply))

  it('is what whoever runs it says, whatever is known of the model', async () => {
    expect(await longest({})).toBeGreaterThan(20_000)
    const asked: string[] = []
    const runningWindow = async (model: { id: string }) => {
      asked.push(model.id)
      return 8_192
    }
    expect(await longest({ runningWindow })).toBeLessThan(8_192)
    // Before each turn: it may have been started anew with another one since.
    expect(asked).toEqual(['model-1', 'model-2', 'model-1', 'model-2'])
    expect(await longest({ runningWindow }, 4_096)).toBeGreaterThan(5_000)
  })

  it('is no more than the user has set for the model', async () => {
    const compaction = () => ({ enabled: false, window: 6_000 })
    expect(await longest({ compaction, runningWindow: async () => 16_384 })).toBeLessThan(6_000)
    expect(await longest({ compaction, runningWindow: async () => 4_096 })).toBeLessThan(4_096)
  })

  it('is what is known of the model where nobody says', async () => {
    expect(await longest({ runningWindow: async () => null })).toBeGreaterThan(20_000)
    const answers: (number | null)[] = [8_192, 8_192]
    const runningWindow = async () => answers.shift() ?? null
    expect(await longest({ runningWindow })).toBeLessThan(8_192)
  })

  it('does not have a reply written again that was done before it was found out', async () => {
    const learns = (finishReason: string) => () => {
      const binding = { provider: 'provider-a', baseUrl: '', model: 'model-1' }
      learnServerLimit(binding, { contextTokens: 8_192, requestTokens: null, via: 'full-window' })
      return { finishReason }
    }
    expect(await turns(32_768, { reply: learns('stop') })).toHaveLength(4)
    forgetAllServerLimits()
    // Alice's first one broke off there. By the next she fits it.
    expect(await turns(32_768, { reply: learns('length') })).toHaveLength(5)
  })
})

describe('the summary of what is no longer sent', () => {
  beforeEach(() => thinksFirst.clear())

  const size = (input: StreamReplyInput) =>
    estimateTokens(input.system) + estimateTokens(input.messages.map((m) => m.content).join('\n'))

  /** Ten turns in a window of `window`. `summary` answers each request for one before turn `turn`, or throws. */
  async function discuss(
    window: number,
    summary: (turn: number, input: StreamReplyInput) => Partial<StreamReplyResult>
  ) {
    const p = memoryPersistence()
    await seedRoom(p, makeRoom({ limits: { maxTurns: 10 } as never }))
    await seedMessages(p, 'room-1', long(12))
    const summaries: StreamReplyInput[] = []
    const prompts: string[] = []
    await runRoom(
      'room-1',
      engineDeps(
        p,
        async (input) => {
          if (input.system.startsWith('You summarise')) {
            summaries.push(input)
            return { text: '', ...summary(prompts.length + 1, input) }
          }
          prompts.push(input.messages.map((m) => m.content).join('\n'))
          return { text: `${uniqueText()} `.padEnd(300 * 3.5, 'lorem ipsum ') }
        },
        { contextWindow: () => window }
      ),
      new AbortController().signal
    )
    expect(prompts).toHaveLength(10)
    return { summaries, prompts }
  }

  it.each([
    ['comes back empty', () => ({ finishReason: 'length' })],
    [
      'fails',
      () => {
        throw new Error('the server is on fire')
      },
    ],
  ])('says what the one before it said when it %s', async (_, fail) => {
    const { prompts } = await discuss(4_096, (turn) =>
      turn === 1 ? { text: 'The code word is amber heron.' } : fail()
    )
    for (const prompt of prompts) expect(prompt).toContain('The code word is amber heron.')
    expect(prompts.at(-1)).toContain('No summary could be written of the rest.')
    // What that one covers is not told twice.
    expect(prompts.at(-1)).not.toContain('[User to room]: 0 ')
  })

  it.each([4_096, 8_192])('has room in %i tokens for the thoughts of a model that thinks first', async (window) => {
    // Given that much, it writes until it is stopped.
    const { summaries, prompts } = await discuss(window, (_, { maxOutputTokens }) =>
      maxOutputTokens < 1_500
        ? { finishReason: 'length' }
        : { text: 'The code word is amber heron. '.padEnd(maxOutputTokens * 3.5, 'And so on. ') }
    )
    expect(prompts.at(-1)).toContain('The code word is amber heron.')
    // Found out once for each of the two.
    const cut = summaries.filter((s) => s.maxOutputTokens < 1_500).map((s) => s.model.id)
    expect(cut).toEqual([...new Set(cut)])
    for (const s of summaries) {
      expect(size(s) + s.maxOutputTokens).toBeLessThan(window - contextSafetyMargin(window))
      expect(s.contextBudget).toEqual({ window })
    }
    // It is asked for no longer a summary than any other.
    const lengths = summaries.flatMap((s) => s.messages[0].content.match(/at most (\d+) tokens/)?.[1] ?? [])
    expect(lengths).not.toEqual([])
    expect(Math.max(...lengths.map(Number))).toBeLessThan(1_024)
  })

  it('is read in smaller pieces where the server takes less than was thought', async () => {
    const { prompts } = await discuss(6_000, (_, input) => {
      if (size(input) > 2_500) {
        throw new Error("This model's maximum context length is 2500 tokens. However, you requested 4000 tokens")
      }
      return { text: 'The code word is amber heron.' }
    })
    expect(prompts[0]).toContain('The code word is amber heron.')
  })
})
