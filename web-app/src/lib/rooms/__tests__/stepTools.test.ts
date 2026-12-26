import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Tool } from 'ai'

vi.mock('../roomTools', () => ({
  roomMcpServerOf: (name: string) => (name.startsWith('issue') ? 'tracker' : undefined),
}))

import { useLeanToolsConfig } from '@/hooks/useLeanToolsConfig'
import { ENABLE_TOOLS_NAME } from '@/lib/chatToolGroups'
import { MCP_FIND_TOOLS_NAME } from '@/lib/mcp-orchestrator/tool-budget'
import { planStepTools } from '../stepTools'

const sized = (tokens: number) =>
  ({
    description: 'x'.repeat(tokens * 3.5),
    inputSchema: { type: 'object' },
    execute: vi.fn(async () => 'done'),
  }) as unknown as Tool

/** About what the app's own tools take. */
const own = () => ({
  read: sized(480),
  ls: sized(200),
  find: sized(230),
  grep: sized(440),
  write: sized(260),
  edit: sized(440),
  bash: sized(1_460),
  web_search: sized(150),
  web_fetch: sized(150),
  computer: sized(900),
  git: sized(1_700),
  show_widget: sized(290),
})
const FILES = ['read', 'ls', 'find', 'grep']

const plan = (tools: Record<string, Tool>, window: number, over: object = {}) =>
  planStepTools(tools, {
    window,
    system: 's'.repeat(900 * 3.5),
    messages: [{ role: 'user', content: 'What do you think?' }],
    maxOutputTokens: 1_024,
    most: 128,
    ...over,
  })
const run = (tool: Tool | undefined, input: unknown) =>
  tool!.execute!(input as never, {} as never) as Promise<string>

describe('the tools of a step', () => {
  beforeEach(() => useLeanToolsConfig.setState({ smallContextMode: 'auto' }))

  it('are all of them where there is room', () => {
    for (const window of [0, 32_768, 200_000]) {
      const tools = own()
      const { tools: sent, active } = plan(tools, window)!
      expect(sent).toBe(tools)
      expect(active()).toBeUndefined()
    }
  })

  it('are those that matter most where there is less', () => {
    const offers = (window: number) => plan(own(), window)?.active()
    expect(offers(4_096)).toBeUndefined()
    expect(offers(8_192)).toEqual([...FILES, 'write', 'edit', ENABLE_TOOLS_NAME])
    expect(offers(12_288)).toEqual([...FILES, 'write', 'edit', 'bash', ENABLE_TOOLS_NAME])
  })

  it('are all of them where the user wants it so', () => {
    useLeanToolsConfig.setState({ smallContextMode: 'never' })
    expect(plan(own(), 8_192)!.active()).toBeUndefined()
  })

  it('leave a longer reply its room', () => {
    expect(plan(own(), 8_192, { maxOutputTokens: 2_000 })!.active()).toEqual([
      ...FILES,
      ENABLE_TOOLS_NAME,
    ])
  })

  it('include a subject the discussion is about', () => {
    const messages = [{ role: 'user', content: 'Take a screenshot of my desktop with computer use.' }]
    expect(plan(own(), 12_288)!.active()).not.toContain('computer')
    expect(plan(own(), 12_288, { messages })!.active()).toContain('computer')
  })

  it('are few for a provider that takes few', () => {
    expect(plan({ ...own(), issue_1: sized(100) }, 12_288, { most: 6 })!.active()).toEqual([
      ...FILES,
      ENABLE_TOOLS_NAME,
      MCP_FIND_TOOLS_NAME,
    ])
  })

  // No folder, so nothing that reads files: what searches the web is all it has.
  it('do not wait where they are all a participant has', () => {
    const { web_search, web_fetch, show_widget } = own()
    expect(plan({ web_search, web_fetch, show_widget }, 8_192)!.active()).toBeUndefined()
    expect(plan({ web_search, web_fetch, show_widget }, 4_300)!.active()).toEqual([
      'web_search',
      'web_fetch',
    ])
  })

  it('change with what the model asks for', async () => {
    const tools = own()
    const { tools: sent, active, done } = plan(tools, 8_192)!
    expect(await run(sent[ENABLE_TOOLS_NAME], { groups: ['shell'] })).toContain('Loaded: shell')
    expect(active()).toEqual(['bash', ENABLE_TOOLS_NAME])
    expect(await run(sent[ENABLE_TOOLS_NAME], { groups: ['shell'] })).toContain('ERROR')
    done()
    expect(await run(sent[ENABLE_TOOLS_NAME], { groups: ['computer'] })).toContain('ERROR')
  })

  it('stay while the model works with them', async () => {
    const { tools, active } = plan(own(), 8_192)!
    await run(tools.read, { path: 'a.txt' })
    await run(tools[ENABLE_TOOLS_NAME], { groups: ['web'] })
    expect(active()).toEqual([...FILES, 'web_search', 'web_fetch', ENABLE_TOOLS_NAME])
    // The latest above all.
    await run(tools.write, { path: 'a.txt', content: 'x' })
    expect(active()).toEqual(['write', 'edit', 'web_search', 'web_fetch', ENABLE_TOOLS_NAME])
  })

  describe('beside those of a server', () => {
    const issues = (count: number, tokens: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, n) => [`issue_${n}`, sized(tokens)]))
    const messages = [{ role: 'user', content: 'What is the issue here?' }]

    it('keep what reads the files', () => {
      const active = plan({ ...own(), ...issues(20, 200) }, 8_192, { messages })!.active()!
      expect(active).toEqual(expect.arrayContaining([...FILES, 'issue_0', MCP_FIND_TOOLS_NAME]))
      expect(active).not.toContain('edit')
    })

    it('give way to one the model asked for', async () => {
      const { tools, active } = plan({ ...own(), ...issues(20, 200), issue_list: sized(700) }, 8_192)!
      expect(active()).not.toContain('issue_list')
      expect(await run(tools[MCP_FIND_TOOLS_NAME], { query: 'issue_list' })).toContain('issue_list')
      expect(active()).toEqual(expect.arrayContaining([...FILES, 'issue_list']))
    })

    it('are none where only the way to them would fit', () => {
      expect(plan(issues(3, 1_000), 4_096)).toBeUndefined()
      // One of these fits, once it is asked for.
      expect(plan(issues(3, 1_500), 8_192)!.active()).toEqual([MCP_FIND_TOOLS_NAME])
    })
  })
})
