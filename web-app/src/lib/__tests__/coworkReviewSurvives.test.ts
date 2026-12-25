/**
 * Cowork's diff review over a model server that falters. A review is one
 * request for the findings and one more for each of them; the server is
 * scripted, everything between it and the review is real.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  completes,
  httpError,
  serverOf,
  settled,
  unreachable,
  within,
} from '@/test/scriptedServer'

const h = vi.hoisted(() => ({ model: null as unknown, invoke: vi.fn(), diff: '' }))
vi.mock('@/lib/model-factory', () => ({
  ModelFactory: { createModel: vi.fn(async () => h.model) },
}))
vi.mock('@/lib/backend', async (orig) => ({
  ...(await orig<typeof import('@/lib/backend')>()),
  invokeCommand: h.invoke,
}))

import { forgetAllServerLimits, rememberServerLimit } from '../contextLimitRecovery'
import { runDiffReview } from '../coworkReview'
import { forgetServers } from '../model/patientModel'
import { useModelProvider } from '@/hooks/useModelProvider'

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  forgetServers()
  forgetAllServerLimits()
  h.diff = 'The diff.'
  const main = { id: 'main', capabilities: ['tools'] }
  useModelProvider.setState({
    selectedProvider: 'gateway',
    selectedModel: main,
    providers: [
      {
        provider: 'gateway',
        active: true,
        base_url: 'https://llm-host/v1',
        api_key: 'k',
        settings: [],
        models: [main],
      },
    ],
  } as never)
  h.invoke.mockReset().mockImplementation(async (command: string, args: { reply?: string; findings?: unknown[] }) => {
    switch (command) {
      case 'agent_review_prepare':
        return {
          input: { files: ['a.ts'], truncated: false },
          prompt: { system: 'You review.', user: h.diff },
        }
      case 'agent_review_parse':
        return [{ severity: 'high', file: 'a.ts', line: 1, problem: args.reply, fix: '' }]
      case 'agent_review_verify_prompt':
        return { system: 'You refute.', user: `The finding.\n${h.diff}` }
      case 'agent_review_verdict':
        return args.reply === 'CONFIRMED'
      case 'agent_review_rank':
        return args.findings
      default:
        return undefined
    }
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('goes through with a review while its server comes and goes', async () => {
  const server = serverOf([
    unreachable(),
    httpError(503, 'loading model'),
    completes('a bug'),
    httpError(502, 'bad gateway'),
    unreachable(),
    httpError(503, 'loading model'),
    completes('CONFIRMED'),
  ])
  h.model = server.model

  const { findings } = await settled(
    runDiffReview({ folder: '/repo', sessionId: 's1' })
  )

  expect(findings).toEqual([
    expect.objectContaining({ problem: 'a bug', verdict: 'confirmed' }),
  ])
  expect(server.sent).toHaveLength(7)
})

it.each([
  ['nobody knows', false],
  ['is known', true],
])('reviews what fits of a diff in a window that %s, and says it is not all', async (_, known) => {
  h.diff = '+ a line of the change\n'.repeat(3_000)
  if (known) {
    const gateway = { provider: 'gateway', baseUrl: 'https://llm-host/v1', model: 'main' }
    rememberServerLimit(gateway, { contextTokens: 8_192 } as never)
  }
  const server = serverOf([within(8_192, completes('CONFIRMED'))])
  h.model = server.model

  const { findings, truncated } = await settled(
    runDiffReview({ folder: '/repo', sessionId: 's1' })
  )

  expect(findings).toHaveLength(1)
  expect(truncated).toBe(true)
  // One for the review and one for its finding; the first is refused where the
  // window is not known, which says how large it is.
  expect(server.sent).toHaveLength(known ? 2 : 3)
})

it('does not say that nothing was found when the answer could not be read', async () => {
  const answered = h.invoke.getMockImplementation()!
  h.invoke.mockImplementation(async (command: string, args: unknown) => {
    if (command === 'agent_review_parse') throw 'the answer could not be read'
    return answered(command, args)
  })
  h.model = serverOf([completes('Looks fine to me.')]).model
  await expect(
    settled(runDiffReview({ folder: '/repo', sessionId: 's1' }))
  ).rejects.toBe('the answer could not be read')
})
