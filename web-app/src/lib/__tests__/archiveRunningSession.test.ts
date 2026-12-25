import { beforeEach, expect, it, vi } from 'vitest'

const put = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined))
vi.mock('@/lib/archive', async (original) => ({
  ...(await original<typeof import('@/lib/archive')>()),
  archiveEnabled: async () => true,
  archiveApi: { put },
}))

import { beginRun, isRunning } from '@/lib/coworkRunner'
import { archiveCoworkSession } from '@/lib/coworkSessionLifecycle'
import { useCoworkRun } from '@/hooks/useCoworkRun'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { useMessageQueue } from '@/stores/message-queue-store'

beforeEach(() => {
  put.mockClear()
  useCoworkSessions.setState({
    sessions: [{ id: 'A', title: 'A', folder: null, turns: [], messages: [], subagents: [], created: 1, updated: 1 }] as never,
    currentId: 'A',
  })
  useCoworkRun.setState({ runs: {}, outcomes: {}, liveTurns: {} })
  useMessageQueue.setState({ queues: {} } as never)
})

// A run saves its question and what it did when it ends. The copy was made
// before that, so a restored session had lost them.
it('archives a session at work with the question it was working on', async () => {
  const run = new AbortController()
  beginRun('A', 'run-a', run)
  useCoworkRun.getState().startRun('A', 'run-a')
  run.signal.addEventListener('abort', () =>
    setTimeout(() => {
      useCoworkSessions.getState().commitTurns('A', [{ role: 'user', content: 'Count the files' }], [], [])
      useCoworkRun.getState().finishRun('A', 'run-a', { stoppedBy: 'aborted' })
    }, 5)
  )
  expect(await archiveCoworkSession('A', false)).toBe(true)
  const saved = put.mock.calls[0][3] as { session: { turns: { content: string }[] } }
  expect(saved.session.turns.map((t) => t.content)).toEqual(['Count the files'])
  expect(isRunning('A')).toBe(false)
  expect(useCoworkSessions.getState().sessions).toEqual([])
})
