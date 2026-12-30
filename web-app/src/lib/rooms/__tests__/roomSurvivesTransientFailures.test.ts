/**
 * A room over a server that falters: the engine, the participant's call, the
 * AI SDK's tool loop and the patient model are real; the server is scripted.
 *
 * A turn that met one bad request ended there, and two of them in a row put
 * the participant out of the room, so a server restart could empty it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonSchema, tool } from 'ai'
import {
  answers,
  calls,
  delta,
  drops,
  httpError,
  readsPromptFor,
  repeat,
  says,
  sends,
  serverOf,
  settled,
  unreachable,
  type Reply,
} from '@/test/scriptedServer'

const h = vi.hoisted(() => ({
  /** One model per creation, the last one for ever. */
  models: [] as unknown[],
  reloadModel: vi.fn(async () => undefined),
  read: vi.fn(async () => 'the file'),
  tools: false,
}))
vi.mock('@/lib/model-factory', () => ({
  ModelFactory: {
    createModel: vi.fn(async () => (h.models.length > 1 ? h.models.shift() : h.models[0])),
  },
}))
vi.mock('@/hooks/useServiceHub', () => {
  const serviceHub = { models: () => ({ reloadModel: h.reloadModel }) }
  return {
    useServiceStore: { getState: () => ({ serviceHub }) },
    getServiceHub: () => serviceHub,
  }
})
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }))
vi.mock('@janhq/tauri-plugin-llamacpp-api', () => ({
  getLoadedModels: vi.fn(async () => ['m']),
  unloadLlamaModel: vi.fn(),
  cancelModelLoad: vi.fn(),
}))
vi.mock('../roomTools', async (orig) => ({
  ...(await orig<typeof import('../roomTools')>()),
  buildRoomTools: vi.fn(async (_ctx: unknown, onActivity: (a: unknown) => void) => ({
    read: tool({
      description: 'read a file',
      inputSchema: jsonSchema<{ path: string }>({
        type: 'object',
        properties: { path: { type: 'string' } },
      }),
      execute: async (args) => {
        const output = await h.read()
        onActivity({ name: 'read', ok: true, args, output })
        return output
      },
    }),
  })),
}))

import { runRoom, type EngineUpdate } from '../engine'
import { streamParticipantReply } from '../participantModel'
import { forgetServers, RUN_PATIENCE_MS } from '@/lib/model/patientModel'
import type { LiveTurn, Participant } from '../types'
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

const lookup = providerLookup([
  makeProvider('gateway', [{ id: 'm', capabilities: ['tools'] }], {
    base_url: 'https://llm-host/v1',
  }),
  makeProvider('llamacpp', [{ id: 'm', capabilities: ['tools'] }]),
])

/** A room whose two participants speak once each, over servers with `replies`. */
async function run(
  replies: Reply[][],
  { provider = 'gateway', turns = 2, ...over }: Partial<Participant> & {
    provider?: string
    turns?: number
  } = {}
) {
  const servers = replies.map((list) => serverOf(list))
  h.models = servers.map((s) => s.model)
  const p = memoryPersistence()
  await seedRoom(
    p,
    makeRoom({
      participants: ['Alice', 'Bob'].map((name, order) =>
        participant(`p-${order}`, name, provider, 'm', { order, ...over })
      ),
      limits: { maxTurns: turns },
    })
  )
  const lives: LiveTurn[] = []
  const started = Date.now()
  const room = await settled(
    runRoom(
      'room-1',
      engineDeps(p, (input) => streamParticipantReply(input, { lookup }), {
        now: Date.now,
        lookupProvider: lookup,
        sleep: undefined,
        random: Math.random,
        onUpdate: (u: EngineUpdate) => {
          if (u.type === 'live' && u.live) lives.push(u.live)
        },
      }),
      new AbortController().signal
    )
  )
  return {
    room,
    lives,
    sent: servers.flatMap((s) => s.sent),
    said: messagesOf(p).filter((m) => m.kind === 'speech'),
    tookMs: Date.now() - started,
  }
}

const finds = (id: string) =>
  sends(calls(id, 'read', `{"path":"${id}.txt"}`), delta({}, 'tool_calls'))

beforeEach(() => {
  vi.useFakeTimers()
  forgetServers()
  h.reloadModel.mockClear()
  h.read.mockClear()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a room over a server that falters', () => {
  it('waits for a server that is restarting, and says so', async () => {
    const { said, room, lives, tookMs } = await run([
      [...repeat(8, httpError(503, 'down')), answers('Alice speaks'), answers('Bob speaks')],
    ])
    expect(said.map((m) => [m.status, m.text])).toEqual([
      ['complete', 'Alice speaks'],
      ['complete', 'Bob speaks'],
    ])
    expect(room.participants.map((x) => x.availability.state)).toEqual(['available', 'available'])
    expect(tookMs).toBeGreaterThan(60_000)
    expect(lives).toContainEqual(
      expect.objectContaining({ waiting: expect.objectContaining({ reason: 'down' }) })
    )
    expect(lives.at(-1)?.waiting).toBeUndefined()
  })

  it('finishes a reply whose connection dropped', async () => {
    const { said } = await run(
      [[drops([says('I would'), says(' keep')]), sends(says('keep it.'), delta({}, 'stop'))]],
      { turns: 1 }
    )
    expect(said.map((m) => [m.status, m.text])).toEqual([['complete', 'I would keep it.']])
  })

  it('goes on from the tools it already ran', async () => {
    const { said } = await run(
      [[finds('a'), unreachable(), httpError(502, 'bad gateway'), answers('It is there.')]],
      { turns: 1, toolAccess: 'read' }
    )
    expect(said.map((m) => [m.status, m.text])).toEqual([['complete', 'It is there.']])
    expect(h.read).toHaveBeenCalledTimes(1)
  })

  it('brings back a local engine that went away', async () => {
    const { said } = await run(
      [
        [unreachable('127.0.0.1:3390 could not connect: tcp connect error (os error 10061)')],
        [answers('Back again.')],
      ],
      { turns: 1, provider: 'llamacpp' }
    )
    expect(said.map((m) => [m.status, m.text])).toEqual([['complete', 'Back again.']])
    expect(h.reloadModel).toHaveBeenCalledTimes(1)
  })

  it('waits for a slot of the local engine once, not once per layer', async () => {
    const { said, tookMs } = await run(
      [[httpError(503, 'all 1 model slots are busy; retry shortly')]],
      { turns: 1, provider: 'llamacpp' }
    )
    expect(said[0]).toMatchObject({ status: 'failed', error: { code: 'busy' } })
    expect(tookMs).toBeGreaterThan(RUN_PATIENCE_MS - 60_000)
    expect(tookMs).toBeLessThanOrEqual(RUN_PATIENCE_MS)
  })

  it('waits for a server that never comes back once, not once per turn', async () => {
    const { said, room, tookMs } = await run([[answers('hi'), httpError(503, 'down')]])
    expect(said.map((m) => m.status)).toEqual(['complete', 'failed', 'failed', 'failed'])
    expect(said[1].error?.message).toContain('down')
    expect(room).toMatchObject({ status: 'paused', stopReason: { kind: 'no-participants' } })
    expect(tookMs).toBeGreaterThan(RUN_PATIENCE_MS - 60_000)
    expect(tookMs).toBeLessThan(RUN_PATIENCE_MS + 30_000)
  })

  it('is as patient as before with a server that did come back', async () => {
    const { said } = await run(
      [
        [
          ...repeat(20, httpError(503, 'down')),
          answers('back'),
          ...repeat(8, httpError(503, 'down again')),
          answers('and still here'),
        ],
      ],
      { turns: 2 }
    )
    expect(said.filter((m) => m.status === 'complete').map((m) => m.text)).toEqual([
      'back',
      'and still here',
    ])
  })

  it('does not ask again when the server says the request is wrong', async () => {
    const { said, sent } = await run([[httpError(401, 'Incorrect API key provided')]], { turns: 1 })
    expect(said[0]).toMatchObject({ status: 'failed', error: { code: 'auth:401' } })
    // Once each: the other participant is asked next.
    expect(sent.length).toBeLessThanOrEqual(4)
  })

  it('lets a slow machine read its prompt for as long as it takes', async () => {
    const { said, sent } = await run(
      [[readsPromptFor(45, says('Read it all.'), delta({}, 'stop'))]],
      { turns: 1, provider: 'llamacpp' }
    )
    expect(said.map((m) => [m.status, m.text])).toEqual([['complete', 'Read it all.']])
    expect(sent).toHaveLength(1)
  })
})
