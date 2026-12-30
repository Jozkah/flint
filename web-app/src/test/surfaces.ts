import { vi } from 'vitest'
import {
  jsonSchema,
  lastAssistantMessageIsCompleteWithToolCalls,
  readUIMessageStream,
  tool,
  type UIMessage,
} from 'ai'
import { settled } from '@/test/scriptedServer'

/**
 * Chat, Cowork, a subagent and a room as they run in the app, down to the
 * network: the model factory, the AI SDK and every wrapper between them are the
 * real ones, and only `net.fetch` answers for the provider.
 *
 * Import this before anything from `@/lib`: the mocks below must be in place.
 */

const hoisted = vi.hoisted(() => {
  const net = {
    fetch: (async () => {
      throw new Error('no network in this test')
    }) as unknown as typeof globalThis.fetch,
    /** The tools a room's participants have. */
    roomTools: (() => ({})) as () => Record<string, unknown>,
  }
  globalThis.fetch = ((...args: Parameters<typeof fetch>) =>
    net.fetch(...args)) as typeof fetch
  return net
})
/** What the network answers with. Set it in every test. */
export const net = hoisted

vi.mock('@/hooks/useServiceHub', () => {
  const serviceHub = {
    mcp: () => ({ getTools: async () => [], getServerSummaries: async () => [] }),
    rag: () => ({ getTools: async () => [] }),
    models: () => ({ startModel: vi.fn(), reloadModel: vi.fn() }),
  }
  return { useServiceStore: { getState: () => ({ serviceHub }) }, getServiceHub: () => serviceHub }
})
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }))
// What Flint's own engines are reached with, whatever the surroundings. Asked
// about itself, a server does not answer.
vi.mock('@/lib/providerFetch', async (orig) => ({
  ...(await orig<typeof import('@/lib/providerFetch')>()),
  providerFetch: async (...args: Parameters<typeof fetch>) => {
    if (!String(args[0]).endsWith('/chat/completions')) throw new Error('nobody there')
    return hoisted.fetch(...args)
  },
}))
vi.mock('sonner', () => ({
  toast: { info: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}))
vi.mock('@/lib/rooms/roomTools', async (orig) => ({
  ...(await orig<typeof import('@/lib/rooms/roomTools')>()),
  buildRoomTools: vi.fn(async () => hoisted.roomTools()),
}))

import { APP_NOTE } from '@/lib/appNotes'
import { CustomChatTransport } from '@/lib/custom-chat-transport'
import { CoworkChatTransport } from '@/lib/coworkTransport'
import { runTurn, type PendingToolCall } from '@/lib/coworkRunner'
import { childCompaction } from '@/lib/cowork/run/childCompaction'
import { createCompactRun, effectiveWindow } from '@/lib/cowork/run/compactRun'
import { DEFAULT_COMPACTION_POLICY, type CompactionPolicy } from '@/lib/compactionPolicy'
import { modelSummarizer } from '@/lib/compactionSummarizer'
import { runSubagent } from '@/lib/coworkSubagent'
import { runRoom } from '@/lib/rooms/engine'
import { streamParticipantReply } from '@/lib/rooms/participantModel'
import { DEFAULT_ROOM_LIMITS, type ToolAccess } from '@/lib/rooms/types'
import {
  engineDeps,
  makeProvider,
  makeRoom,
  memoryPersistence,
  messagesOf,
  participant,
  providerLookup,
  seedRoom,
} from '@/lib/rooms/__tests__/helpers'
import { useModelProvider } from '@/hooks/useModelProvider'
import { createPatientModel } from '@/lib/model/patientFor'
import { forgetServers } from '@/lib/model/patientModel'
import { forgetQuirks } from '@/lib/model/serverQuirks'

export type Service = {
  provider: string
  base_url: string
  model: string
  /** The most its model may write in one reply, when its entry says. */
  cap?: number
  /** The window the user has set for its model. */
  window?: number
  /** More of the provider's own record, such as `api_type`. */
  over?: Record<string, unknown>
}

const entryOf = ({ model, cap, window }: Service) => ({
  id: model,
  capabilities: ['tools'],
  ...(cap ? { maxOutputTokens: cap } : {}),
  ...(window ? { contextWindow: window } : {}),
})

const recordOf = (service: Service) =>
  ({
    provider: service.provider,
    active: true,
    base_url: service.base_url,
    api_key: 'k',
    settings: [],
    models: [entryOf(service)],
    ...service.over,
  }) as unknown as ModelProvider

/** Makes `service` the one the app talks to, as if the app had just been started. */
export function selects(service: Service) {
  forgetServers()
  forgetQuirks()
  useModelProvider.setState({
    selectedProvider: service.provider,
    selectedModel: entryOf(service) as never,
    providers: [recordOf(service)],
  })
}

/** A tool the model is offered; what it returns is up to the test. */
export const offers = (description = 'look something up') =>
  tool({
    description,
    inputSchema: jsonSchema<{ q: string }>({
      type: 'object',
      properties: { q: { type: 'string' } },
    }),
  })

export const says = (text: string, id = `u-${text}`): UIMessage => ({
  id,
  role: 'user',
  parts: [{ type: 'text', text }],
})

type ToolPart = {
  type: string
  toolCallId: string
  state: string
  input?: unknown
  output?: unknown
  errorText?: string
}

/** A chat: every message is answered, and its tool calls are run, before the next. */
export class Chat {
  messages: UIMessage[] = []
  error: Error | undefined
  tools: Record<string, ReturnType<typeof offers>> = { look: offers() }
  /** The MCP server each tool comes from; one that is not here is Flint's own. */
  servers: Record<string, string> = {}
  /** What those servers say about using their tools, by name. */
  guides: Record<string, string> = {}
  /** Whether tools are held back until the conversation needs them, as with Agent tools on. */
  gated = false
  /** Called when the calls of a reply have been run. */
  ran: () => void = () => {}
  /** What a call comes back with; one that throws has failed. */
  result: (call: ToolPart) => string = () => 'found'
  system: string
  private partial = ''
  private sender: ReturnType<Chat['connect']> | undefined

  constructor(system = 'Be brief.') {
    this.system = system
  }

  /** One for the whole chat, as in the app: it learns how its server counts. */
  private get transport() {
    this.sender ??= this.connect()
    return this.sender
  }

  private connect() {
    const offered = () => ({ ...this.tools })
    const gated = () => this.gated
    const servers = this.servers
    const guides = Object.entries(this.guides).map(([name, instructions]) => ({
      name,
      capabilities: [],
      description: '',
      instructions,
    }))
    return new (class extends CustomChatTransport {
      protected override toolServers = new Map(Object.entries(servers))
      protected override mcpInstructions = guides
      override async refreshTools() {
        this.tools = offered()
      }
      protected override appliesChatToolGating() {
        return gated()
      }
    })(this.system, 't')
  }

  /** One request; `stopAt` presses Stop once it says so of the reply so far. */
  private async request(stopAt?: (reply: UIMessage) => boolean) {
    const stop = new AbortController()
    const last = this.messages.at(-1)
    const going = last?.role === 'assistant' ? last : undefined
    const transport = this.transport
    transport.updateSystemMessage(this.system)
    if (this.partial) transport.setContinueFromContent(this.partial)
    this.partial = ''
    const stream = await transport.sendMessages({
      chatId: 't',
      messages: this.messages,
      abortSignal: stop.signal,
      trigger: 'submit-message',
      messageId: undefined,
    } as never)
    let reply = going
    this.error = undefined
    const reading = readUIMessageStream({
      message: going,
      stream,
      onError: (e) => {
        this.error ??= e as Error
      },
    })
    for await (const next of reading) {
      reply = next
      if (stopAt?.(next)) stop.abort()
    }
    if (reply && reply !== going) {
      reply.id ||= `a-${this.messages.length}`
      this.messages = [...(going ? this.messages.slice(0, -1) : this.messages), reply]
    }
    return reply
  }

  /** What the model said to `text`, tool calls run on the way. */
  async say(text: string, stopAt?: (reply: UIMessage) => boolean): Promise<string> {
    this.messages = [...this.messages, says(text)]
    return this.goOn(stopAt)
  }

  /** `/compact`: has what was said so far summed up. */
  async compact() {
    return settled(this.transport.compactNow('t', this.messages))
  }

  /** `/btw`: asks about what was said so far, beside the conversation. */
  async aside(question: string) {
    return settled(this.transport.sideQuestion('t', this.messages, question))
  }

  /** The reply once Continue was pressed on it, when it had got as far as `partial`. */
  async resume(partial: string): Promise<string> {
    this.partial = partial
    return this.goOn()
  }

  /** What the model says to the messages as they are. */
  async goOn(stopAt?: (reply: UIMessage) => boolean): Promise<string> {
    return settled(this.finish(stopAt))
  }

  private async finish(stopAt?: (reply: UIMessage) => boolean): Promise<string> {
    for (let round = 0; round < 100; round++) {
      const reply = await this.request(stopAt)
      const said = (reply?.parts ?? []).map((p) => (p.type === 'text' ? p.text : '')).join('')
      if (this.error || stopAt) return said
      const open = ((reply?.parts ?? []) as unknown as ToolPart[]).filter(
        (p) => p.state === 'input-available'
      )
      for (const call of open) {
        try {
          call.output = this.result(call)
          call.state = 'output-available'
        } catch (e) {
          call.errorText = (e as Error).message
          call.state = 'output-error'
        }
      }
      // A call the SDK refused has its answer as well.
      if (!lastAssistantMessageIsCompleteWithToolCalls({ messages: this.messages })) return said
      this.ran()
    }
    throw new Error('the chat never came to an end')
  }
}

class Cowork extends CoworkChatTransport {
  offered: () => Record<string, ReturnType<typeof offers>> = () => ({ look: offers() })
  override async refreshTools() {
    this.tools = this.offered() as never
  }
}

const quiet = {
  onText: () => {},
  onToolStart: () => {},
  onToolDropped: () => {},
  onToolArgsDelta: () => {},
  onToolCall: () => {},
}

/** The compaction of a run in `window`, whose summaries the run's own model writes. */
function compactionIn(
  window: number,
  transport: Cowork,
  autoCompact: boolean,
  set: Partial<CompactionPolicy>
) {
  const { selectedProvider, selectedModel } = useModelProvider.getState()
  const modelId = selectedModel?.id ?? ''
  let learned: number | null = null
  const compactionPolicy = { ...DEFAULT_COMPACTION_POLICY, ...set }
  return createCompactRun({
    sid: 's1',
    runId: 'r1',
    autoCompact,
    runWindow: window,
    compactionPolicy,
    selectedProvider,
    selectedModelId: modelId,
    transport,
    summarize: modelSummarizer({
      provider: selectedProvider,
      modelId,
      session: 's1',
      maxOutputTokens: compactionPolicy.summaryMaxTokens,
      window: () => effectiveWindow(window, learned),
      model: () => transport.model,
    }),
    getLearnedWindow: () => learned,
    setLearnedWindow: (tokens) => {
      learned = tokens
    },
    setCompacting: () => {},
    pushLive: () => {},
  })
}

/** A Cowork run over `history`. */
export async function cowork(
  history: UIMessage[],
  opts: {
    tools?: () => Record<string, ReturnType<typeof offers>>
    /** The window the run plans for; without one nothing is ever compacted. */
    window?: number
    autoCompact?: boolean
    /** What the user has set for compaction. */
    policy?: Partial<CompactionPolicy>
    /** What a call comes back with. */
    result?: (call: PendingToolCall) => string
    /** Whether it comes back as failed. */
    fails?: boolean
    /** What the app tells the model after each step with calls. */
    news?: string
  } = {}
) {
  const transport = new Cowork('s1', {
    planMode: false,
    webSearch: false,
    subagentNames: [],
    allowSubagents: false,
    workspacePath: '/ws/s1',
    readOnlyFolder: null,
  })
  if (opts.tools) transport.offered = opts.tools
  const autoCompact = opts.autoCompact ?? true
  transport.sumsUpItself = !!opts.window && autoCompact
  const ran: PendingToolCall[] = []
  let toldAt = 0
  let id = 0
  const outcome = await settled(
    runTurn({
      messages: history,
      signal: new AbortController().signal,
      deps: {
        sendStep: (messages, abortSignal, step) => {
          transport.textOnlyNext = step?.textOnly === true
          transport.lengthRecoveryNext = step?.lengthRecovery === true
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
        dispatch: async (call) => {
          ran.push(call)
          return { output: opts.result?.(call) ?? 'found', isError: opts.fails }
        },
        sink: quiet,
        onStep: () => {},
        takeSteering: async () => {
          if (!opts.news || ran.length === toldAt) return []
          toldAt = ran.length
          return [{ ...says(opts.news), metadata: APP_NOTE }]
        },
        ...(opts.window
          ? { compact: compactionIn(opts.window, transport, autoCompact, opts.policy ?? {}) }
          : {}),
        nextMessageId: () => `a${history.length}-${id++}`,
      },
    })
  )
  return { outcome, ran }
}

/** A subagent sent off with one task, over `service`. */
export async function subagent(
  service: Service,
  opts: {
    tools?: () => Record<string, ReturnType<typeof offers>>
    /** The window it is known to run in; without one it does not shorten its conversation. */
    window?: number
    /** What a call comes back with. */
    result?: string
  } = {}
) {
  const model = await createPatientModel(service.model, recordOf(service))
  return settled(
    runSubagent({
      resolved: { name: 'scout', systemPrompt: 'You look.', allowedTools: null, model: null },
      description: 'look for it',
      model,
      parentTools: (opts.tools?.() ?? { look: offers() }) as never,
      system: { workspacePath: '/ws/s1', readOnlyFolder: null, bashAvailable: false },
      dispatch: async () => ({ output: opts.result ?? 'found' }),
      compact:
        opts.window &&
        childCompaction({
          sessionId: 's1',
          runId: 'r1',
          providerId: service.provider,
          modelId: service.model,
          model,
          window: opts.window,
        }),
      signal: new AbortController().signal,
      events: { onQueued: () => {}, onStart: () => {}, onInner: () => {}, onEnd: () => {} },
    } as never)
  )
}

/** A room in which two participants on `service` speak `turns` times in all. */
export async function room(
  service: Service,
  turns = 4,
  opts: {
    access?: ToolAccess
    tools?: () => Record<string, ReturnType<typeof offers>>
    /** The window of the model, where its provider says it. */
    window?: number
    /** What a call comes back with. */
    result?: string
    /** The most a turn may write. */
    replyTokens?: number
  } = {}
) {
  net.roomTools = () =>
    Object.fromEntries(
      Object.entries(opts.tools?.() ?? { look: offers() }).map(([name, offered]) => [
        name,
        { ...offered, execute: async () => opts.result ?? 'found' },
      ])
    )
  const { provider, model, base_url, over } = service
  const lookup = providerLookup([
    makeProvider(provider, [entryOf(service) as never], {
      base_url,
      api_key: 'k',
      ...over,
    } as never),
  ])
  const p = memoryPersistence()
  await seedRoom(
    p,
    makeRoom({
      participants: ['Alice', 'Bob'].map((name, order) =>
        participant(`p-${order}`, name, provider, model, {
          order,
          toolAccess: opts.access ?? 'read',
        } as never)
      ),
      limits: {
        ...DEFAULT_ROOM_LIMITS,
        maxTurns: turns,
        maxOutputTokensPerTurn: opts.replyTokens ?? DEFAULT_ROOM_LIMITS.maxOutputTokensPerTurn,
      },
    })
  )
  await settled(
    runRoom(
      'room-1',
      engineDeps(p, (input) => streamParticipantReply(input, { lookup }), {
        now: Date.now,
        lookupProvider: lookup,
        contextWindow: opts.window ? () => opts.window! : undefined,
        sleep: undefined,
        random: Math.random,
      }),
      new AbortController().signal
    )
  )
  return messagesOf(p)
    .filter((m) => m.kind === 'speech')
    .map((m) => [m.status, m.text || (m.error?.message ?? '')])
}
