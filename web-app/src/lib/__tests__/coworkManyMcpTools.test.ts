/**
 * A Cowork run with more MCP tools connected than its window holds. The
 * transport, the tool budget, the run loop and its compaction are real; the
 * MCP servers and the model server are scripted.
 *
 * Only some of the tools are sent, and the run has to reckon with those. It
 * counted every one of them, so it took each step for too long: the history
 * was summarized over and over and every tool result cut to a stub.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonSchema, tool, type UIMessage } from 'ai'
import {
  answers,
  calls,
  delta,
  sends,
  serverOf,
  settled,
  within,
} from '@/test/scriptedServer'

const WINDOW = 32_000
const FILE = `HEAD ${'const a = 1\n'.repeat(1_000)} TAIL`

const h = vi.hoisted(() => ({ model: undefined as unknown, mcpTools: [] as unknown[] }))
vi.mock('../model-factory', () => ({
  ModelFactory: { createModel: vi.fn(async () => h.model) },
  DISPATCH_PARAM_KEY: '__janDispatch',
}))
vi.mock('@/hooks/useServiceHub', () => {
  const serviceHub = {
    mcp: () => ({ getTools: async () => h.mcpTools, getServerSummaries: async () => [] }),
    rag: () => ({ getTools: async () => [] }),
  }
  return {
    useServiceStore: { getState: () => ({ serviceHub }) },
    getServiceHub: () => serviceHub,
  }
})
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }))
vi.mock('sonner', () => ({ toast: { info: vi.fn(), warning: vi.fn() } }))
vi.mock('../coworkTools', async (orig) => ({
  ...(await orig<typeof import('../coworkTools')>()),
  buildCoworkTools: vi.fn(async () => ({
    read: tool({
      description: 'read a file',
      inputSchema: jsonSchema<{ path: string }>({
        type: 'object',
        properties: { path: { type: 'string' } },
      }),
    }),
  })),
}))

import { CoworkChatTransport } from '../coworkTransport'
import { runTurn, type PendingToolCall } from '../coworkRunner'
import { createCompactRun } from '../cowork/run/compactRun'
import { DEFAULT_COMPACTION_POLICY } from '../compactionPolicy'
import { forgetAllServerLimits } from '../contextLimitRecovery'
import { accountedTotal } from '../coworkReadiness'
import { MCP_FIND_TOOLS_NAME, resetMcpDeck } from '../mcp-orchestrator/tool-budget'
import { useMCPServers } from '@/hooks/useMCPServers'
import { useModelProvider } from '@/hooks/useModelProvider'

const history: UIMessage[] = [
  { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'which helper for binaries does the file name?' }] },
]

const transportOf = () =>
  new CoworkChatTransport('s1', {
    planMode: false,
    webSearch: false,
    subagentNames: [],
    allowSubagents: false,
    workspacePath: '/ws/s1',
    readOnlyFolder: null,
  })

const route = (enableSmartToolRouting: boolean) =>
  useMCPServers.setState((s) => ({ settings: { ...s.settings, enableSmartToolRouting } }))

/** Names the window of the model, as a provider's model list does, or leaves it out. */
const useModel = (context_length?: number) => {
  const model = { id: 'main', capabilities: ['tools'], context_length }
  useModelProvider.setState({
    selectedProvider: 'gateway',
    selectedModel: model as never,
    providers: [
      {
        provider: 'gateway',
        active: true,
        base_url: 'https://llm-host/v1',
        api_key: 'k',
        settings: [],
        models: [model],
      } as never,
    ],
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  forgetAllServerLimits()
  resetMcpDeck('s1')
  h.mcpTools = Array.from({ length: 120 }, (_, at) => ({
    name: `helper_${at}`,
    server: 'rea',
    description: `Reverse engineering helper number ${at} for binaries. `.repeat(28),
    inputSchema: { type: 'object', properties: { address: { type: 'string' } } },
  }))
})
afterEach(() => {
  route(true)
  vi.useRealTimers()
})

/** One request that calls a tool and answers, over a server with `WINDOW` tokens. */
async function run(
  knownWindow: number | null,
  call: [name: string, args: string] = ['read', '{"path":"a.txt"}']
) {
  useModel(knownWindow ?? undefined)
  const server = serverOf([
    within(WINDOW, (sent) =>
      sent.messages.at(-1)?.role === 'tool'
        ? answers('It says TAIL.')(sent)
        : sends(calls('c1', ...call), delta({}, 'tool_calls'))(sent)
    ),
  ])
  h.model = server.model
  const transport = transportOf()
  const summarize = vi.fn(async () => 'a summary')
  const dispatched: PendingToolCall[] = []
  let learned: number | null = null
  const outcome = await settled(
    runTurn({
      messages: history,
      signal: new AbortController().signal,
      deps: {
        sendStep: (messages, abortSignal, opts) => {
          transport.lengthRecoveryNext = opts?.lengthRecovery === true
          return transport.sendMessages({
            chatId: 's1',
            messages,
            abortSignal,
            trigger: 'submit-message',
            messageId: undefined,
          } as never)
        },
        stepFailure: () => transport.lastFailure,
        preflightRefusal: () => transport.lastPreflightRefusal,
        dispatch: async (one) => {
          dispatched.push(one)
          return { output: FILE }
        },
        sink: {
          onText: () => {},
          onToolStart: () => {},
          onToolArgsDelta: () => {},
          onToolCall: () => {},
        },
        onStep: () => {},
        nextMessageId: () => 'a1',
        compact: createCompactRun({
          sid: 's1',
          runId: 'r1',
          autoCompact: true,
          runWindow: knownWindow,
          compactionPolicy: DEFAULT_COMPACTION_POLICY,
          selectedProvider: 'gateway',
          selectedModelId: 'main',
          transport,
          summarize,
          getLearnedWindow: () => learned,
          setLearnedWindow: (tokens) => {
            learned = tokens
          },
          setCompacting: () => {},
          pushLive: () => {},
        }),
      },
    })
  )
  return { outcome, sent: server.sent, summarize, dispatched }
}
const names = (sent: { tools: { function: { name: string } }[] } | undefined) =>
  sent?.tools.map((one) => one.function.name) ?? []

describe.each([
  ['with smart tool routing', true],
  ['without smart tool routing', false],
])('a run with too many MCP tools, %s', (_, routed) => {
  beforeEach(() => route(routed))

  it('keeps what it read, and fits', async () => {
    const { outcome, sent, summarize } = await run(WINDOW)
    expect(outcome.errorText).toBeUndefined()
    expect(outcome.stoppedBy).toBe('done')
    expect(sent).toHaveLength(2)
    expect(names(sent[1])).toContain(MCP_FIND_TOOLS_NAME)
    expect(summarize).not.toHaveBeenCalled()
    expect(sent[1].messages.at(-1)?.content).toBe(FILE)
  })

  it('sends fewer of them once a server says how little it holds', async () => {
    const { outcome, sent, summarize } = await run(null)
    expect(outcome.errorText).toBeUndefined()
    expect(outcome.stoppedBy).toBe('done')
    expect(sent.at(-1)?.tools.length).toBeLessThan(h.mcpTools.length)
    expect(summarize).not.toHaveBeenCalled()
    expect(sent.at(-1)?.messages.at(-1)?.content).toBe(FILE)
  })

  it('runs a tool the model remembers though it was held back, and offers it again', async () => {
    const { outcome, sent, dispatched } = await run(WINDOW, ['helper_99', '{"address":"0x10"}'])
    expect(names(sent[0])).not.toContain('helper_99')
    expect(dispatched).toMatchObject([{ toolName: 'helper_99', input: { address: '0x10' } }])
    expect(dispatched[0].invalid).toBeUndefined()
    expect(names(sent[1])).toContain('helper_99')
    expect(outcome.stoppedBy).toBe('done')
  })

  it('is measured as what it will send, before the first request too', async () => {
    useModel(WINDOW)
    const transport = transportOf()
    await transport.refreshTools()
    const measured = accountedTotal(transport.measureContext(history, WINDOW))
    expect(measured.tokens).toBeLessThan(WINDOW * 0.75)
  })
})
