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
} from '@/test/scriptedServer'

const h = vi.hoisted(() => ({ model: null as unknown, invoke: vi.fn() }))
vi.mock('@/lib/model-factory', () => ({
  ModelFactory: { createModel: vi.fn(async () => h.model) },
}))
vi.mock('@/lib/backend', async (orig) => ({
  ...(await orig<typeof import('@/lib/backend')>()),
  invokeCommand: h.invoke,
}))

import { runDiffReview } from '../coworkReview'
import { forgetServers } from '../model/patientModel'
import { useModelProvider } from '@/hooks/useModelProvider'

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  forgetServers()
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
          prompt: { system: 'You review.', user: 'The diff.' },
        }
      case 'agent_review_parse':
        return [{ severity: 'high', file: 'a.ts', line: 1, problem: args.reply, fix: '' }]
      case 'agent_review_verify_prompt':
        return { system: 'You refute.', user: 'The finding.' }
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
