/**
 * A room whose server will not take a request as it is: the engine, the
 * participant's call, the AI SDK and the fetch wrapper are real; the server is
 * scripted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonSchema, tool } from 'ai'
import { answers, serverOf, settled, type Reply } from '@/test/scriptedServer'

const h = vi.hoisted(() => ({ model: undefined as unknown }))
vi.mock('@/lib/model-factory', () => ({
  ModelFactory: { createModel: vi.fn(async () => h.model) },
}))
vi.mock('@/hooks/useServiceHub', () => ({
  useServiceStore: { getState: () => ({ serviceHub: {} }) },
  getServiceHub: () => ({}),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }))
vi.mock('sonner', () => ({ toast: { info: vi.fn(), warning: vi.fn() } }))
vi.mock('../roomTools', async (orig) => ({
  ...(await orig<typeof import('../roomTools')>()),
  buildRoomTools: vi.fn(async () => ({
    read: tool({
      description: 'read a file',
      inputSchema: jsonSchema<{ path: string }>({
        type: 'object',
        properties: { path: { type: 'string' } },
      }),
      execute: async () => 'the file',
    }),
  })),
}))

import { runRoom } from '../engine'
import { streamParticipantReply } from '../participantModel'
import { DEFAULT_ROOM_LIMITS, ROOM_LIMIT_CEILINGS } from '../types'
import { forgetServers } from '@/lib/model/patientModel'
import {
  engineDeps,
  makeProvider,
  makeRoom,
  memoryPersistence,
  messagesOf,
  participant,
  providerLookup,
  seedRoom,
} from './helpers'

/** Two participants that speak once each, both over `replies`. */
async function run(
  replies: Reply[],
  model: Record<string, unknown> = {},
  limits: Partial<typeof DEFAULT_ROOM_LIMITS> = {}
) {
  const server = serverOf(replies)
  h.model = server.model
  const lookup = providerLookup([
    makeProvider('gateway', [{ id: 'm', capabilities: ['tools'], ...model } as never], {
      base_url: 'https://llm-host/v1',
    }),
  ])
  const p = memoryPersistence()
  await seedRoom(
    p,
    makeRoom({
      participants: ['Alice', 'Bob'].map((name, order) =>
        participant(`p-${order}`, name, 'gateway', 'm', { order })
      ),
      limits: { ...DEFAULT_ROOM_LIMITS, maxTurns: 2, ...limits },
    })
  )
  await settled(
    runRoom(
      'room-1',
      engineDeps(p, (input) => streamParticipantReply(input, { lookup }), {
        now: Date.now,
        lookupProvider: lookup,
        // The window the model's own entry names.
        contextWindow: undefined,
        sleep: undefined,
        random: Math.random,
      }),
      new AbortController().signal
    )
  )
  const said = messagesOf(p).filter((m) => m.kind === 'speech')
  return { said: said.map((m) => [m.status, m.text]), sent: server.sent }
}

beforeEach(() => {
  vi.useFakeTimers()
  forgetServers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const spoken = [
  ['complete', 'hello'],
  ['complete', 'hello'],
]

describe('a room limit for one reply raised to the most it can be', () => {
  it.each([4_096, 8_192, 16_384])('leaves room for the discussion in a window of %i', async (contextWindow) => {
    const { said, sent } = await run(
      [answers('hello')],
      { contextWindow },
      { maxOutputTokensPerTurn: ROOM_LIMIT_CEILINGS.maxOutputTokensPerTurn }
    )
    expect(said).toEqual(spoken)
    // A server counts the cap with the prompt.
    expect(sent[0].limit).toBeLessThanOrEqual(contextWindow / 2)
  })
})
