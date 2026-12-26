import { describe, expect, it, vi } from 'vitest'
import type { LanguageModel, Tool } from 'ai'

const h = vi.hoisted(() => ({ tools: {} as Record<string, unknown> }))
vi.mock('../roomTools', async (orig) => ({
  ...(await orig<typeof import('../roomTools')>()),
  buildRoomTools: async () => h.tools,
  roomMcpServerOf: (name: string) => (name === 'look' ? undefined : 'tracker'),
}))

import { MCP_FIND_TOOLS_NAME } from '@/lib/mcp-orchestrator/tool-budget'
import { streamParticipantReply } from '../participantModel'
import { makeProvider, providerLookup } from './helpers'

const WINDOW = 16_384
const toolOf = (tokens: number) => ({
  description: 'x'.repeat(tokens * 3.5),
  inputSchema: { type: 'object' },
  execute: async () => 'found',
})
const ran = (chars: number) => [
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c0', toolName: 'look', input: {} }] },
  {
    role: 'tool',
    content: [
      { type: 'tool-result', toolCallId: 'c0', toolName: 'look', output: { type: 'text', value: 'y'.repeat(chars) } },
    ],
  },
  { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'look', input: {} }] },
  {
    role: 'tool',
    content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'look', output: { type: 'text', value: 'ok' } }],
  },
]

type Step = { activeTools?: string[]; messages?: unknown[]; toolChoice?: string } | undefined

type Turn = {
  find: (query: string) => Promise<string>
  /** What a further step over `messages` sends. */
  step: (messages?: unknown[]) => Step
}

/** A participant with `tools` takes its turn; `during` is what happens in it. */
async function turn(
  tools: Record<string, ReturnType<typeof toolOf>>,
  during: (turn: Turn) => Promise<void>
) {
  h.tools = tools
  const stream = vi.fn((args: { tools: Record<string, Tool>; prepareStep: (o: unknown) => Step }) => ({
    fullStream: (async function* () {
      await during({
        find: (query) =>
          args.tools[MCP_FIND_TOOLS_NAME].execute!({ query }, {} as never) as Promise<string>,
        step: (messages = ran(10)) => args.prepareStep({ stepNumber: 2, messages, steps: [] }),
      })
      yield { type: 'text-delta', id: 't', text: 'ok' }
    })(),
    totalUsage: Promise.resolve({ inputTokens: 1, outputTokens: 1 }),
    finishReason: Promise.resolve('stop'),
  }))
  await streamParticipantReply(
    {
      model: { provider: 'provider-a', id: 'model-1' },
      system: 's'.repeat(3_000 * 3.5),
      messages: [{ role: 'user', content: 'What is the weather like?' }],
      maxOutputTokens: 512,
      signal: new AbortController().signal,
      onText: () => {},
      contextBudget: { window: WINDOW },
      toolContext: { roomId: 'r', folder: '/w', extraFolders: [], access: 'read' },
    } as never,
    {
      lookup: providerLookup([makeProvider('provider-a', ['model-1'])]),
      createModel: async () => ({}) as LanguageModel,
      streamText: stream as never,
    }
  )
  expect(stream).toHaveBeenCalledOnce()
}

describe('MCP tools of a participant in a small window', () => {
  const tools = () => ({
    look: toolOf(50),
    ...Object.fromEntries(Array.from({ length: 6 }, (_, n) => [`weather_${n}`, toolOf(1_100)])),
    list_issues: toolOf(3_000),
  })

  // It was added to all the others, and the request grew by as much.
  it('gives a tool it asked for the place of others', async () => {
    await turn(tools(), async ({ find, step }) => {
      const before = step()?.activeTools ?? []
      expect(before.filter((name) => name.startsWith('weather')).length).toBeGreaterThan(1)
      expect(await find('list issues')).toContain('list_issues')
      expect(step()?.activeTools).toEqual(['look', 'list_issues', MCP_FIND_TOOLS_NAME])
    })
  })

  it('is reckoned with when the next step is made to fit', async () => {
    await turn({ look: toolOf(50), list_issues: toolOf(3_000), get_time: toolOf(1_000) }, async ({ find, step }) => {
      const long = ran(14_000)
      expect(step(long)?.messages).toBeUndefined()
      await find('list issues')
      expect(JSON.stringify(step(long)?.messages)).toContain('Earlier tool output cleared')
    })
  })
})
