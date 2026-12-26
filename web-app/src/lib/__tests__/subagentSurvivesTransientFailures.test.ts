/**
 * A subagent over a server that falters, started the way every surface starts
 * one: the child runner, the child's loop, its compaction, the AI SDK and the
 * patient model are real; the server is scripted.
 *
 * A child that died took everything it had found with it, and its parent, told
 * only the error, did the errand again or gave up on it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonSchema, tool, type LanguageModel } from 'ai'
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
  within,
  type Reply,
} from '@/test/scriptedServer'

const h = vi.hoisted(() => ({
  /** One model per creation, the last one for ever. */
  models: [] as unknown[],
  reloadModel: vi.fn(async () => undefined),
}))
vi.mock('../model-factory', () => ({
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
vi.mock('@/lib/eventLog', () => ({ recordEvents: vi.fn() }))
vi.mock('@/lib/toolActivity', async (orig) => ({
  ...(await orig<typeof import('../toolActivity')>()),
  recordToolActivity: vi.fn(async () => {}),
}))

import { createChildRunner, type ChildRunnerEnv } from '../coworkChildRunner'
import { beginRun } from '../coworkRunner'
import { __historyTesting, recallSubagent } from '../coworkSubagentHistory'
import { forgetAllServerLimits } from '../contextLimitRecovery'
import { forgetServers, RUN_PATIENCE_MS, type Waiting } from '../model/patientModel'
import { patientFor } from '../model/patientFor'
import { useAppState } from '@/hooks/useAppState'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useSubagentSettings } from '@/hooks/useSubagentSettings'
import type { StreamEvent } from '@/hooks/useCoworkRun'
import type { SubagentRequest } from '../coworkSubagent'

const providers = [
  {
    provider: 'gateway',
    active: true,
    base_url: 'https://llm-host/v1',
    api_key: 'k',
    settings: [],
    models: [{ id: 'main', capabilities: ['tools'] }],
  },
  {
    provider: 'llamacpp',
    active: true,
    settings: [],
    models: [{ id: 'small', capabilities: ['tools'] }],
  },
] as unknown as ProviderObject[]

const read = tool({
  description: 'read a file',
  inputSchema: jsonSchema<{ path: string }>({
    type: 'object',
    properties: { path: { type: 'string' } },
  }),
})

/** The parent's own model, over a server with `replies`. */
function parentOf(...replies: Reply[]) {
  const s = serverOf(replies)
  return { ...s, model: patientFor(s.model, providers[0], { forMs: RUN_PATIENCE_MS }) }
}

async function run(
  model: LanguageModel,
  {
    finds = 'found it',
    request,
    ...over
  }: Partial<ChildRunnerEnv> & { finds?: string; request?: Partial<SubagentRequest> } = {}
) {
  const inner: StreamEvent[] = []
  const dispatch = vi.fn(async () => ({ output: finds }))
  const started = Date.now()
  const child = createChildRunner({
    sessionId: 's1',
    runId: 'r1',
    run: { sessionId: 's1', runId: 'r1', title: 'ask' },
    modelId: 'main',
    providerId: 'gateway',
    definitions: [
      {
        name: 'explorer',
        description: 'reads',
        system_prompt: 'You explore.',
        allowed_tools: null,
        model: null,
        scope: 'builtin',
      },
    ],
    signal: new AbortController().signal,
    model: () => model,
    providerOptions: () => undefined,
    parentTools: () => ({ read }),
    anchorMessageId: () => undefined,
    setup: () => ({
      system: { workspacePath: '/ws', readOnlyFolder: null, bashAvailable: false },
      dispatch,
      activity: () => ({ session: 's1', run: 'r1', agent: 'explorer' }) as never,
    }),
    lane: {
      queue: () => {},
      start: () => {},
      inner: (_id, event) => inner.push(event),
      turns: () => undefined,
      end: () => {},
      attach: () => {},
    },
    ...over,
  })
  const out = await settled(
    child('c1', { subagent_name: 'explorer', description: 'find the config', ...request })
  )
  return { ...out, inner, dispatch, tookMs: Date.now() - started }
}

const reads = (id: string) => calls(id, 'read', `{"path":"${id}.txt"}`)
const step = (...events: unknown[]) => sends(...events, delta({}, 'tool_calls'))

beforeEach(() => {
  vi.useFakeTimers()
  forgetServers()
  forgetAllServerLimits()
  __historyTesting.reset()
  h.models = []
  h.reloadModel.mockClear()
  useModelProvider.setState({ providers: providers as never })
  useSubagentSettings.getState().reset()
  beginRun('s1', 'r1', new AbortController())
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  expect(useAppState.getState().connectionWaits).toEqual({})
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a subagent over a server that falters', () => {
  it('waits for a server that is restarting, and the run it holds up says so', async () => {
    const waits: (Waiting | undefined)[] = []
    const off = useAppState.subscribe((s) => waits.push(s.connectionWaits.s1))
    const parent = parentOf(...repeat(8, httpError(503, 'down')), answers('the config is here'))
    const out = await run(parent.model).finally(off)
    expect(out.isError).toBeUndefined()
    expect(out.output).toContain('the config is here')
    expect(out.tookMs).toBeGreaterThan(60_000)
    expect(waits).toContainEqual(expect.objectContaining({ reason: 'down' }))
  })

  it('leaves the run alone about it when it works in the background', async () => {
    const waits: (Waiting | undefined)[] = []
    const off = useAppState.subscribe((s) => waits.push(s.connectionWaits.s1))
    const parent = parentOf(httpError(503, 'down'), answers('here'))
    await run(parent.model, { request: { background: true } }).finally(off)
    expect(waits.filter(Boolean)).toEqual([])
  })

  it('lets a slow machine read its prompt for as long as it takes', async () => {
    const parent = parentOf(readsPromptFor(45, says('the config is here'), delta({}, 'stop')))
    const out = await run(parent.model)
    expect(out.output).toContain('the config is here')
    expect(parent.sent).toHaveLength(1)
  })

  it('finishes an answer whose connection dropped', async () => {
    const parent = parentOf(
      drops([says('The config'), says(' is')]),
      sends(says('is here.'), delta({}, 'stop'))
    )
    expect((await run(parent.model)).output).toContain('The config is here.')
  })

  it('settles the row of a call that was cut off, and never runs it', async () => {
    const parent = parentOf(
      drops([calls('c1', 'read', '{"path":"a')]),
      step(reads('c2')),
      answers('done')
    )
    const out = await run(parent.model)
    expect(out.output).toContain('done')
    expect(out.dispatch).toHaveBeenCalledTimes(1)
    expect(out.inner).toContainEqual(
      expect.objectContaining({ type: 'tool_result', id: 'c1', is_error: true })
    )
  })

  it('goes on when a file it read fills the window', async () => {
    const parent = parentOf(within(16_384, step(reads('c1'))), within(16_384, answers('done')))
    const out = await run(parent.model, {
      finds: `HEAD ${'const a = 1\n'.repeat(5_400)} TAIL`,
    })
    expect(out.isError).toBeUndefined()
    expect(out.output).toContain('done')
    expect(String(parent.sent.at(-1)?.messages.at(-1)?.content)).toContain('left out to fit')
  })

  it('never sends too much when the run knows the window', async () => {
    const WINDOW = 16_384
    const parent = parentOf(
      ...Array.from({ length: 12 }, (_, at) => within(WINDOW, step(reads(`c${at}`)))),
      within(WINDOW, answers('done'))
    )
    const sizes = () =>
      parent.sent.map((one) => Math.ceil(JSON.stringify(one.messages).length / 3.5))
    const out = await run(parent.model, {
      finds: 'const a = 1\n'.repeat(1_000),
      window: () => WINDOW,
    })
    expect(out.isError).toBeUndefined()
    expect(Math.max(...sizes())).toBeLessThanOrEqual(WINDOW)
  })

  it('hands over what it found when it does fail, and can be sent on from there', async () => {
    const parent = parentOf(
      step(says('The config is in src/app.toml.'), reads('c1')),
      httpError(401, 'Incorrect API key provided')
    )
    const out = await run(parent.model)
    expect(out.isError).toBe(true)
    expect(out.output).toContain('Incorrect API key provided')
    expect(out.output).toContain('The config is in src/app.toml.')
    expect(recallSubagent('s1', 'c1')?.messages.length).toBeGreaterThan(1)
    expect(parent.sent).toHaveLength(2)
  })

  it('has the same patience with a model of its own, engine reload included', async () => {
    useSubagentSettings.getState().setRole('explorer', 'model', { provider: 'llamacpp', id: 'small' })
    const crashed = serverOf([
      unreachable('127.0.0.1:8080 could not connect: error sending request (os error 10061)'),
    ])
    const back = serverOf([answers('the small model found it')])
    h.models = [crashed.model, back.model]
    const parent = parentOf(answers('not asked'))
    const out = await run(parent.model)
    expect(out.output).toContain('the small model found it')
    expect(h.reloadModel).toHaveBeenCalledTimes(1)
    expect(parent.sent).toHaveLength(0)
  })
})
