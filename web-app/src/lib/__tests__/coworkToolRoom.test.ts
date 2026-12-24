import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UIMessage } from 'ai'

/** Flint's own tools, each with as many tokens of text as the real one has. */
const SIZES = {
  read: 422, ls: 163, find: 182, grep: 361, write: 230, edit: 385, bash: 1253,
  request_access: 554, web_search: 307, web_fetch: 388, open_in_browser: 218, open_path: 197,
  clipboard: 157, screenshot: 243, computer: 601, browser: 1839, ocr: 290,
  image_gen: 299, image_edit: 363, image_view: 90, studio_generate_image: 392,
  studio_list_generations: 187, studio_open_in_editor: 124,
  host_action: 328, host_build: 378, host_package: 265, host_powershell: 289, host_query: 518,
  host_ssh: 243, host_wsl: 261, docker: 184, local_http: 199, windows_events: 320, notify_user: 148,
  git: 884, git_clone: 259, git_inspect: 369,
  memory_list: 86, memory_propose: 193, memory_read: 83, memory_write: 167,
  skill_list: 148, skill_read: 267, skill_write: 142, list_plugins: 124,
  list_sessions: 248, read_messages: 135, send_message: 707, stop_session: 245, wait_for_reply: 147,
}

const h = vi.hoisted(() => ({ mcpTools: [] as unknown[], servers: [] as unknown[] }))
vi.mock('@/hooks/useServiceHub', () => {
  const serviceHub = {
    mcp: () => ({ getTools: async () => h.mcpTools, getServerSummaries: async () => h.servers }),
    rag: () => ({ getTools: async () => [] }),
  }
  return {
    useServiceStore: { getState: () => ({ serviceHub }) },
    getServiceHub: () => serviceHub,
  }
})
vi.mock('@/lib/agentTools', async (orig) => ({
  ...(await orig<typeof import('@/lib/agentTools')>()),
  sandboxEnforces: () => true,
  getAgentToolSchemas: async () =>
    Object.entries(SIZES).map(([name, tokens]) => ({
      type: 'function',
      function: {
        name,
        description: 'x'.repeat(tokens * 4 - 60),
        parameters: { type: 'object', properties: {} },
      },
    })),
}))

import { CoworkChatTransport } from '../coworkTransport'
import { replyReserveFor } from '../coworkBudget'
import { groupsToOffer } from '../coworkToolGroups'
import { ROOM_TO_WORK } from '../toolRoom'
import { MCP_FIND_TOOLS_NAME, resetMcpDeck } from '../mcp-orchestrator/tool-budget'
import { bumpMcpGeneration } from '../mcpLiveTools'

const PLAIN = 'Add a section on error handling to the readme.'
const LONG =
  'Build a small website with a REST API server and a login page. Install the packages you need, ' +
  'write unit tests, add a logo image and a chart on the dashboard, keep notes of what you decide, ' +
  'commit to git as you go, and send me a message when the build is done.'

const user = (text: string): UIMessage => ({ id: 'u1', role: 'user', parts: [{ type: 'text', text }] })

/** What a run that starts with `text` sends to a model with `window` tokens. */
async function start(window: number, text: string, over: object = {}) {
  const transport = new CoworkChatTransport('s1', {
    planMode: false,
    webSearch: true,
    subagentNames: [],
    allowSubagents: true,
    projectRoot: '/proj',
    workspacePath: '/ws/s1',
    readOnlyFolder: '/proj',
    offerGroups: groupsToOffer({ text }),
    ...over,
  })
  await transport.refreshTools()
  transport.fitTools([user(text)], window)
  const measured = transport.measureContext([user(text)], window)
  const tools = transport.toolsFor([user(text)], window)
  const prompt = transport.forkSystemPrompt([user(text)])
  // The run plans with what it is about to send.
  expect(measured).toEqual(transport.measureContext([user(text)], window))
  const sent = prompt + JSON.stringify(tools)
  return { names: Object.keys(tools), prompt, left: window - Math.ceil(sent.length / 4) }
}

describe('what a small window has left for the work itself', () => {
  beforeEach(() => {
    resetMcpDeck('s1')
    bumpMcpGeneration()
    h.mcpTools = []
    h.servers = []
  })

  it.each([8192, 10_500, 12_288])('is enough to go on in at %i tokens', async (window) => {
    for (const text of [PLAIN, LONG]) {
      const { names, left } = await start(window, text)
      expect(names).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'bash', 'ask', 'enable_tools']))
      expect(left).toBeGreaterThan(ROOM_TO_WORK)
    }
  })

  // It named so many subjects that the tools for them took 17,000 tokens.
  it.each([16_384, 24_576, 32_768])('does not go into tools a request only mentions, at %i', async (window) => {
    const { names, left } = await start(window, LONG)
    expect(names).toEqual(expect.arrayContaining(['bash', 'web_search', 'todo', 'enable_tools']))
    expect(left).toBeGreaterThan(replyReserveFor(window) + window / 8)
  })

  // A server's tools got a quarter of the window on top of all that.
  it.each([8192, 12_288, 16_384, 32_768])('is no less with an MCP server connected, at %i', async (window) => {
    h.mcpTools = Array.from({ length: 30 }, (_, n) => ({
      name: `issue_${n}`,
      server: 'tracker',
      description: `Issue helper ${n} for the website and its tests. ${'x'.repeat(1_400)}`,
      inputSchema: { type: 'object', properties: {} },
    }))
    for (const text of [PLAIN, LONG]) {
      const { names, left } = await start(window, text)
      expect(names).toContain(MCP_FIND_TOOLS_NAME)
      expect(left).toBeGreaterThan(Math.max(ROOM_TO_WORK, replyReserveFor(window) + window / 16))
    }
  })

  // 1,200 tokens for each of them, on every request.
  it.each([8192, 16_384])('is no less with servers that have much to say, at %i', async (window) => {
    const names = ['alpha', 'beta', 'gamma']
    h.mcpTools = names.map((server) => ({
      name: `${server}_ping`,
      server,
      description: 'Ping it.',
      inputSchema: { type: 'object', properties: {} },
    }))
    h.servers = names.map((name) => ({ name, capabilities: [], description: '', instructions: name.repeat(800) }))
    const { names: tools, prompt, left } = await start(window, PLAIN)
    expect(tools).toContain('bash')
    expect(left).toBeGreaterThan(window / 4)
    // Only those whose tools are on offer need to say how to use them.
    for (const name of names)
      expect(prompt.includes(`server="${name}"`)).toBe(tools.includes(`${name}_ping`))
  })

  it('has more of them the larger it is', async () => {
    const at = async (window: number) => (await start(window, LONG)).names.length
    expect(await at(8192)).toBeLessThan(await at(16_384))
    expect(await at(16_384)).toBeLessThan(await at(32_768))
    expect(await at(200_000)).toBeGreaterThan(45)
  })

  // 13,000 tokens of tools, whatever the task: none could start in 16K.
  it.each(['task', 'coordinator'] as const)('is enough for the %s of a campaign', async (slim) => {
    const { names, left } = await start(16_384, 'Plan the campaign, or do your task of it.', {
      slim,
      campaignCoordinator: slim === 'coordinator',
      allowSubagents: false,
    })
    expect(left).toBeGreaterThan(4000)
    expect(names.includes('campaign_plan')).toBe(slim === 'coordinator')
    expect(names.includes('bash')).toBe(slim === 'task')
  })
})
