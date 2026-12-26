/**
 * The check on a finished campaign task, over a model server that falters or is
 * slow. The host's own call, the patient model and the AI SDK are real; the
 * server is scripted.
 *
 * A check that cannot be made leaves its task waiting for a person and holds up
 * every task after it, so one bad moment used to stop a whole campaign.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  completes,
  httpError,
  repeat,
  serverOf,
  sizeOf,
  settled,
  slowly,
  unreachable,
  within,
  type Reply,
} from '@/test/scriptedServer'

const h = vi.hoisted(() => ({ model: null as unknown }))
vi.mock('@/lib/model-factory', () => ({
  ModelFactory: { createModel: vi.fn(async () => h.model) },
}))

import { createRunnerHost } from '../campaignHost'
import { forgetAllServerLimits, rememberServerLimit } from '../contextLimitRecovery'
import { forgetServers } from '../model/patientModel'
import { thinksFirst } from '../utilityAgents'
import { useModelProvider } from '@/hooks/useModelProvider'
import type { Campaign } from '../campaignModel'

const VERDICT = 'VERDICT: PASS\nEVIDENCE: the tests pass'
const MINUTE = 60_000

const check = (...replies: Reply[]) => checkOf('Here is the change.', ...replies)

const checkOf = (change: string, ...replies: Reply[]) => {
  const server = serverOf(replies)
  h.model = server.model
  const verdict = createRunnerHost().askVerifier?.(
    {
      messages: [
        { role: 'system', content: 'You verify finished work.' },
        { role: 'user', content: change },
      ],
    },
    { model: 'gateway/main', coordinatorSession: 'boss' } as Campaign
  )
  return { server, verdict: settled(Promise.resolve(verdict)) }
}

beforeEach(() => {
  vi.useFakeTimers()
  // The real one runs on a clock of its own, which the fake one does not move.
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const limit = new AbortController()
    setTimeout(() => limit.abort(new DOMException('Timed out', 'TimeoutError')), ms)
    return limit.signal
  })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  forgetServers()
  forgetAllServerLimits()
  thinksFirst.clear()
  useModelProvider.setState({
    providers: [
      {
        provider: 'gateway',
        active: true,
        base_url: 'https://llm-host/v1',
        api_key: 'k',
        settings: [],
        models: [{ id: 'main', capabilities: ['tools'] }],
      },
    ] as unknown as ModelProvider[],
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('checking a finished campaign task', () => {
  it('waits for a model server that is restarting', async () => {
    const { server, verdict } = check(
      ...repeat(2, unreachable()),
      ...repeat(6, httpError(503, 'loading model')),
      completes(VERDICT)
    )
    expect((await verdict)?.text).toBe(VERDICT)
    expect(server.sent).toHaveLength(9)
  })

  it('gives a slow machine the time it needs', async () => {
    const { server, verdict } = check(slowly(25 * MINUTE, completes(VERDICT)))
    expect(await verdict).toMatchObject({ text: VERDICT, inPart: false })
    expect(server.sent).toHaveLength(1)
  })

  it('hears a model out that spends the limit on thinking', async () => {
    const { server, verdict } = check(completes('', 'length'), completes(VERDICT))
    expect((await verdict)?.text).toBe(VERDICT)
    expect(server.sent.map((s) => s.limit)).toEqual([3000, undefined])
  })

  it('hears it out when thinking left the verdict half said', async () => {
    const { server, verdict } = check(
      completes('VERDICT: FAIL\nEVIDENCE: the mig', 'length', 'Let me see.'),
      completes(VERDICT)
    )
    expect((await verdict)?.text).toBe(VERDICT)
    expect(server.sent).toHaveLength(2)
  })

  it.each([4_096, 8_192, 16_384])('shows a model with a window of %i what it can read', async (tokens) => {
    const change = `BEGIN the task\n${'+ a line of the change\n'.repeat(3_000)}the claims END`
    // Like most servers: the reply asked for counts too, and the window is named.
    const { server, verdict } = checkOf(change, (sent) => {
      const wanted = sizeOf(sent) + (sent.limit ?? 0)
      if (wanted <= tokens) return completes(VERDICT)(sent)
      return httpError(
        400,
        `This model's maximum context length is ${tokens} tokens. However, you requested ${wanted} tokens.`
      )(sent)
    })
    // Half a change is no ground to pass the whole.
    expect(await verdict).toMatchObject({ text: VERDICT, inPart: true })
    expect(server.sent).toHaveLength(2)
    const read = String(server.sent.at(-1)!.messages.at(-1)!.content)
    expect(read).toMatch(/^BEGIN the task\n/)
    expect(read).toMatch(/\nthe claims END$/)
    expect(read).toMatch(/[\d,]+ characters .*left out/)
    // More than half of what fits beside an answer.
    const fits = tokens - Math.min(3_000, tokens / 2)
    expect(read.length).toBeGreaterThan(fits * 3.5 * 0.6)
  })

  it('is not refused first where the window is known', async () => {
    const gateway = { provider: 'gateway', baseUrl: 'https://llm-host/v1', model: 'main' }
    rememberServerLimit(gateway, { contextTokens: 8_192 } as never)
    const change = '+ a line of the change\n'.repeat(3_000)
    const { server, verdict } = checkOf(change, within(8_192 - 3_000, completes(VERDICT)))
    expect((await verdict)?.text).toBe(VERDICT)
    expect(server.sent).toHaveLength(1)
  })

  it('says why when nothing it could leave out would help', async () => {
    const { server, verdict } = check(within(10, completes(VERDICT)))
    await expect(verdict).rejects.toThrow('exceeds the available context size')
    expect(server.sent).toHaveLength(1)
  })

  it('does not wait for ever on a server that never answers', async () => {
    const { verdict } = check(slowly(24 * 60 * MINUTE, completes(VERDICT)))
    const started = Date.now()
    await expect(verdict).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(3 * 60 * MINUTE)
  })

  it('says at once what waiting cannot change', async () => {
    const { server, verdict } = check(httpError(401, 'no such key'))
    await expect(verdict).rejects.toThrow('no such key')
    expect(server.sent).toHaveLength(1)
  })
})
