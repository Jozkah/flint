/**
 * The guard against repetition in a run that is summed up again and again. The
 * run loop, its compaction and the way to the network are real.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cowork, net, offers, says, selects } from '@/test/surfaces'
import { answers, calls, completes, delta, scripted, sends, used, type Sent } from '@/test/scriptedServer'
import { forgetAllServerLimits } from '@/lib/contextLimitRecovery'

const SERVICE = { provider: 'gateway', base_url: 'https://llm-host/v1', model: 'house-model' }
const ROUNDS = 18
const tools = () => ({ open: offers('open a file'), notes: offers('look at the notes') })
const text = (sent: Sent) => JSON.stringify(sent.messages)
const forSummary = (sent: Sent) => /Summarize this earlier part|<summary>/.test(text(sent).slice(-6_000))

beforeEach(() => {
  vi.useFakeTimers()
  forgetAllServerLimits()
  selects(SERVICE)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('lets a run look at its notes again after each summary', async () => {
  let n = 0
  const server = scripted(
    [
      (sent) => {
        const round = Math.floor(n / 2)
        if (round >= ROUNDS) return answers('all done')(sent)
        const [tool, q] = n++ % 2 ? ['open', `file ${round}`] : ['notes', '']
        return sends(calls(`c${n}`, tool, JSON.stringify({ q })), delta({}, 'tool_calls'), used(20, 100))(sent)
      },
    ],
    (sent) =>
      !forSummary(sent)
        ? undefined
        : sent.stream
          ? answers(`<summary>${'it went on. '.repeat(12)}</summary>`)
          : completes('it went on')
  )
  net.fetch = server.fetch
  const { outcome, ran } = await cowork([says('go through the files')], {
    tools,
    window: 24_000,
    result: (call) =>
      call.toolName === 'notes' ? 'no notes yet' : `${JSON.stringify(call.input)} holds this. `.repeat(1_200),
  })
  expect(server.sent.filter(forSummary).length).toBeGreaterThan(3)
  expect(outcome).toMatchObject({ stoppedBy: 'done', answer: 'all done' })
  expect(ran).toHaveLength(2 * ROUNDS)
  expect(server.sent.filter((sent) => text(sent).includes('This is not making progress'))).toEqual([])
})
