import { describe, expect, it, vi } from 'vitest'
import { estimateTokens } from '@/lib/context-manager'
import type { StreamReplyResult } from '../callError'
import { outputReserveTokens } from '../context'
import { runRoom } from '../engine'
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
  }: {
    access?: ToolAccess
    replyTokens?: number
    reply?: (sent: number) => Partial<StreamReplyResult>
  } = {}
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
  await seedMessages(
    p,
    'room-1',
    Array.from({ length: 120 }, (_, n) => ({
      author: { kind: 'user' as const },
      text: `${n} ${uniqueText()} `.padEnd(400 * 3.5, 'lorem ipsum '),
    }))
  )
  const sent: { prompt: number; talk: number; reply: number }[] = []
  await runRoom(
    'room-1',
    engineDeps(
      p,
      async (input) => {
        const talk = estimateTokens(input.messages.map((m) => m.content).join('\n'))
        const prompt = estimateTokens(input.system) + talk
        sent.push({ prompt, talk, reply: input.maxOutputTokens })
        return { text: uniqueText(), ...reply(prompt) }
      },
      { contextWindow: () => window, compaction: () => ({ enabled: false }) }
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
