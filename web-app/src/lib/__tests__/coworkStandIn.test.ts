/**
 * A Cowork run whose model is down and has another stand in for it (Settings:
 * "Fallback models"). The other one is often a small model on the user's own
 * machine.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UIMessage } from 'ai'
import { cowork, net, offers, says, selects } from '@/test/surfaces'
import {
  answers,
  calls,
  completes,
  delta,
  httpError,
  scripted,
  sends,
  used,
  type Reply,
  type Sent,
} from '@/test/scriptedServer'
import { forgetAllServerLimits, serverReportedLimit } from '@/lib/contextLimitRecovery'
import { resetPrimaryDown } from '@/lib/custom-chat-transport'
import { CoworkChatTransport } from '@/lib/coworkTransport'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { useModelProvider } from '@/hooks/useModelProvider'

const CLOUD = { provider: 'gateway', base_url: 'https://llm-host/v1', model: 'house-model', window: 200_000 }
const SMALL = 32_768
const OWN = {
  provider: 'my-server',
  active: true,
  base_url: 'http://192.168.1.7:8000/v1',
  api_key: 'k',
  settings: [],
  models: [{ id: 'small-model', capabilities: ['tools'] }],
}

const tools = () =>
  Object.fromEntries(
    Array.from({ length: 12 }, (_, n) => [`tool_${n}`, offers(`tool ${n}: ${'what it does. '.repeat(60)}`)])
  )
const size = (sent: Sent) => Math.ceil(JSON.stringify([sent.messages, sent.tools]).length / 3.5)
const forSummary = (sent: Sent) => JSON.stringify(sent.messages).includes('Summarize this earlier part')

/** The user's own server: it says how much it has room for when it is too much. */
const fits =
  (reply: Reply): Reply =>
  (sent) => {
    const asked = size(sent) + (sent.limit ?? 0)
    return asked <= SMALL
      ? reply(sent)
      : httpError(400, `This model's maximum context length is ${SMALL} tokens. However, you requested ${asked} tokens. Please reduce the length of the messages.`)(sent)
  }

const long = (): UIMessage[] =>
  Array.from({ length: 30 }, (_, n) => [
    says(`question ${n}`),
    { id: `a${n}`, role: 'assistant' as const, parts: [{ type: 'text' as const, text: `answer ${n}. ${'It went on. '.repeat(600)}` }] },
  ]).flat()

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  forgetAllServerLimits()
  resetPrimaryDown()
  selects(CLOUD)
  useModelProvider.setState((s) => ({ providers: [...s.providers, OWN as never] }))
  useGeneralSetting.setState({ fallbackModels: ['my-server::small-model'] })
})
afterEach(() => {
  useGeneralSetting.setState({ fallbackModels: [] })
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a run whose model is down', () => {
  it.each([
    ['is known', { contextWindow: SMALL }, 0],
    ['shows in its refusal', {}, 1],
  ])('goes on with a smaller one, whose window is not taken for its own: %s', async (_, known, refused) => {
    useModelProvider.setState((s) => ({
      providers: s.providers.map((p) =>
        p.provider === OWN.provider ? { ...p, models: [{ ...p.models[0], ...known }] } : p
      ),
    }))
    let down = true
    const cloud = scripted(
      [answers('from the cloud')],
      (sent) => (down ? httpError(503, 'Service unavailable') : forSummary(sent) ? completes('it went on') : undefined)
    )
    const turns = [
      sends(calls('c0', 'tool_1', '{"q":"x"}'), delta({}, 'tool_calls'), used(20, 100)),
      answers('from the small one'),
    ]
    const small = scripted([], (sent) => {
      if (forSummary(sent)) return completes('it went on')
      return fits((it) => turns.shift()!(it))
    })
    net.fetch = ((url: string, init: RequestInit) =>
      (String(url).includes('192.168.1.7') ? small : cloud).fetch(url as never, init)) as never

    const fitted = vi.spyOn(CoworkChatTransport.prototype, 'fitTools')
    const history = [...long(), says('go on')]
    const { outcome, ran } = await cowork(history, { tools, window: CLOUD.window })
    expect(outcome.stoppedBy).toBe('done')
    expect(JSON.stringify(outcome)).toContain('from the small one')
    expect(ran).toHaveLength(1)
    expect(small.sent).toHaveLength(2 + refused)
    expect(outcome.messages).toHaveLength(history.length + 2)
    // The tools it keeps for the rest of the run are for its own model.
    expect(fitted.mock.calls.filter(([, window]) => window === SMALL)).toEqual([])

    const { provider, base_url: baseUrl, model } = CLOUD
    expect(serverReportedLimit({ provider, baseUrl, model })).toBeNull()
    // Back up, it is asked as if nothing had been.
    down = false
    resetPrimaryDown()
    const before = cloud.sent.length
    await cowork(history, { tools, window: CLOUD.window })
    const [sent] = cloud.sent.slice(before)
    expect(sent.tools).toHaveLength(12)
    expect(sent.messages.length).toBeGreaterThan(60)
  })
})
