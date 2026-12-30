import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  MCP_FIND_TOOLS_NAME,
  budgetMcpTools,
  fitMcpTools,
  mcpRankContextFrom,
  mcpToolBudget,
  mcpUnlocked,
  resetMcpDeck,
  runMcpFindTools,
  type McpToolInfo,
} from '../tool-budget'

const info = (name: string, server: string, description = '', tokens = 100): McpToolInfo => ({
  name,
  server,
  description,
  tokens,
})

/** A large reverse-engineering server plus a few small ones, like a real setup. */
function bigSet(): Record<string, { description: string; inputSchema: unknown }> {
  const tools: Record<string, { description: string; inputSchema: unknown }> = {}
  for (let i = 0; i < 140; i++) {
    tools[`rea_tool_${i}`] = {
      description: `Reverse engineering helper number ${i} for binaries. `.repeat(20),
      inputSchema: { type: 'object', properties: { address: { type: 'string' } } },
    }
  }
  tools.decompile_function = {
    description: 'Decompile a function at an address into pseudo code.',
    inputSchema: { type: 'object' },
  }
  tools.read_file = { description: 'Read a file from disk.', inputSchema: { type: 'object' } }
  tools.github_list_issues = {
    description: 'List the issues of a GitHub repository.',
    inputSchema: { type: 'object' },
  }
  return tools
}

const serverOf = (name: string) =>
  name === 'read_file'
    ? undefined // a built-in
    : name.startsWith('github')
      ? 'github'
      : name === 'decompile_function'
        ? 'ida'
        : name.startsWith('rea_')
          ? 'rea'
          : undefined

const userMsg = (text: string) => ({ role: 'user', parts: [{ type: 'text', text }] })

describe('mcpToolBudget', () => {
  it('takes a quarter of a known window and a fixed budget otherwise', () => {
    expect(mcpToolBudget(100_000)).toBe(25_000)
    expect(mcpToolBudget(0)).toBe(24_000)
    expect(mcpToolBudget(4_000)).toBe(2_000)
  })

  // One server brought 100,000 tokens of tools into every request of a run in a
  // window of 400,000. None of them was ever called.
  it('takes no more of a larger window than of one of 128,000', () => {
    expect(mcpToolBudget(128_000)).toBe(32_000)
    expect(mcpToolBudget(200_000)).toBe(32_000)
    expect(mcpToolBudget(1_048_576)).toBe(32_000)
  })

  it('without routing holds nothing back but what would fill half the window', () => {
    expect(mcpToolBudget(200_000, false)).toBe(100_000)
    expect(mcpToolBudget(0, false)).toBe(Infinity)
  })

  // Of 4,096 tokens they got 2,000, and the instructions had taken 2,000 more:
  // nothing was left to say anything in.
  it('leaves room for the conversation beside all else a request holds', () => {
    expect(mcpToolBudget(100_000, true, 20_000)).toBe(25_000)
    expect(mcpToolBudget(4_096, true, 2_000)).toBeLessThan(800)
    expect(mcpToolBudget(4_096, false, 2_000)).toBeLessThan(1_200)
    expect(mcpToolBudget(4_096, true, 5_000)).toBe(0)
  })
})

describe('fitMcpTools', () => {
  it('offers everything when it fits', () => {
    const tools = [info('a', 's1'), info('b', 's2')]
    expect(fitMcpTools(tools, 1_000, { queries: ['anything'] })).toEqual({
      offered: ['a', 'b'],
      held: [],
    })
  })

  it('offers the relevant tools and holds the rest when over budget', () => {
    const tools = [
      info('decompile_function', 'ida', 'Decompile a function', 200),
      info('list_issues', 'github', 'List repository issues', 200),
      info('take_screenshot', 'playwright', 'Screenshot the page', 200),
    ]
    const r = fitMcpTools(tools, 450, { queries: ['decompile the main function'] })
    expect(r.offered).toEqual(['decompile_function'])
    expect(r.held.sort()).toEqual(['list_issues', 'take_screenshot'])
  })

  it('holds everything on a message that points at no tool', () => {
    const tools = [info('a_tool', 's1'), info('b_tool', 's2'), info('c_tool', 's3')]
    const r = fitMcpTools(tools, 250, { queries: ['hi'] })
    expect(r.offered).toEqual([])
    expect(r.held).toHaveLength(3)
  })

  it('keeps servers the conversation used recently', () => {
    const tools = [info('x_one', 'ida', '', 200), info('y_two', 'github', '', 200), info('z_three', 'rea', '', 200)]
    const r = fitMcpTools(tools, 450, { queries: ['continue'], recentServers: ['ida'] })
    expect(r.offered).toEqual(['x_one'])
  })

  it('keeps a server the user names', () => {
    const tools = [
      info('x_one', 'ida-multi-mcp', '', 200),
      info('y_two', 'github', '', 200),
      info('z_three', 'rea', '', 200),
    ]
    const r = fitMcpTools(tools, 450, { queries: ['use ida-multi-mcp for this'] })
    expect(r.offered).toEqual(['x_one'])
  })

  it('never exceeds the budget', () => {
    const tools = Array.from({ length: 50 }, (_, i) => info(`decompile_${i}`, 'ida', 'decompile', 100))
    const r = fitMcpTools(tools, 1_000, { queries: ['decompile'] })
    expect(r.offered.length * 100).toBeLessThanOrEqual(1_000)
    expect(r.offered.length + r.held.length).toBe(50)
  })
})

describe('budgetMcpTools + mcp_find_tools', () => {
  it('cuts a 300-tool request to the budget and offers held tools on request', () => {
    const key = 'test-thread'
    resetMcpDeck(key)
    const tools = bigSet()
    const sent = budgetMcpTools(tools, serverOf, key, 20_000, [userMsg('decompile the function at 0x1000')])
    // The built-in is never touched; the relevant tool is offered.
    expect(sent.read_file).toBeDefined()
    expect(sent.decompile_function).toBeDefined()
    expect(sent[MCP_FIND_TOOLS_NAME]).toBeDefined()
    expect(sent.github_list_issues).toBeUndefined()
    expect(Object.keys(sent).length).toBeLessThan(Object.keys(tools).length)

    const found = runMcpFindTools(key, { query: 'github issues' })
    expect(found.isError).toBeFalsy()
    expect(found.output).toContain('github_list_issues')
    expect(mcpUnlocked(key).has('github_list_issues')).toBe(true)

    // The next request offers it.
    const next = budgetMcpTools(tools, serverOf, key, 20_000, [userMsg('decompile the function at 0x1000')])
    expect(next.github_list_issues).toBeDefined()
    resetMcpDeck(key)
  })

  it('offers what was just found even when earlier finds already fill the budget', () => {
    const key = 'many-finds'
    resetMcpDeck(key)
    // Two kinds of tools, each kind alone about the size of the budget.
    const tools: Record<string, { description: string; inputSchema: unknown }> = {}
    for (const kind of ['alpha', 'zulu'])
      for (let i = 0; i < 8; i++)
        tools[`${kind}_${i}`] = {
          description: `${kind} helper. `.repeat(75),
          inputSchema: { type: 'object' },
        }
    const send = () => budgetMcpTools(tools, () => 'rea', key, 8_000, [userMsg('go')])
    send()
    runMcpFindTools(key, { query: 'alpha' })
    send()
    runMcpFindTools(key, { query: 'zulu' })
    expect(Object.keys(send()).some((name) => name.startsWith('zulu'))).toBe(true)
    resetMcpDeck(key)
  })

  describe('in a small window', () => {
    const key = 'small'
    const toolOf = (tokens: number, about = '') => ({
      description: `${about} ${'x'.repeat(tokens * 3.5)}`.trim(),
      inputSchema: { type: 'object' },
    })
    /** What goes out to a model with 8,192 tokens, `prompt` of them instructions. */
    const send = (tools: Record<string, unknown>, prompt = 5_000) =>
      budgetMcpTools(tools, () => 'tracker', key, 8_192, [userMsg('hello')], {
        prompt: () => prompt,
        upTo: 6_600,
      })
    beforeEach(() => resetMcpDeck(key))
    afterEach(() => resetMcpDeck(key))

    it('does not take a tool away again because the instructions grew by a little', () => {
      const tools = { hello_world: toolOf(700), list_issues: toolOf(3_000) }
      const names = (prompt: number) => Object.keys(send(tools, prompt))
      expect(names(5_100)).toEqual(['hello_world', MCP_FIND_TOOLS_NAME])
      expect(names(5_300)).toEqual(['hello_world', MCP_FIND_TOOLS_NAME])
      expect(names(6_300)).toEqual([MCP_FIND_TOOLS_NAME])
      // And not given in the first place where there was no room for it.
      expect(names(5_300)).toEqual([MCP_FIND_TOOLS_NAME])
    })

    it('gives a tool the model asked for more than one that only seems of use', () => {
      const tools = { hello_world: toolOf(1_000), list_issues: toolOf(1_000) }
      expect(Object.keys(send(tools))).toEqual([MCP_FIND_TOOLS_NAME])
      expect(runMcpFindTools(key, { query: 'list issues' }).isError).toBeFalsy()
      expect(Object.keys(send(tools))).toEqual(['list_issues', MCP_FIND_TOOLS_NAME])
    })

    // It was promised for the next step and not there, so the model asked again.
    it('says so when there is no room for the tool at all', () => {
      const tools = { list_issues: toolOf(4_000), get_time: toolOf(100) }
      send(tools)
      const found = runMcpFindTools(key, { query: 'list issues' })
      expect(found.isError).toBe(true)
      expect(found.output).toContain('list_issues')
      expect(found.output).toMatch(/no room/)
      expect(Object.keys(send(tools))).not.toContain('list_issues')
    })

    it('promises only what the next request holds, the best match among it', () => {
      const tools = Object.fromEntries([
        ['list_issues', toolOf(350, 'List the issues.')],
        ...Array.from({ length: 6 }, (_, n) => [`issue_helper_${n}`, toolOf(350)]),
      ])
      send(tools)
      const { output } = runMcpFindTools(key, { query: 'list issues' })
      const next = Object.keys(send(tools)).filter((name) => name !== MCP_FIND_TOOLS_NAME)
      expect(next).toContain('list_issues')
      const promised = output.split('\n').filter((line) => line.startsWith('- '))
      expect(promised.map((line) => line.slice(2).split(' ')[0]).sort()).toEqual(next.sort())
      // With less room at the next request, the best match is the one that stays.
      const fewer = Object.keys(send(tools, 5_700))
      expect(fewer.length).toBeLessThan(next.length + 1)
      expect(fewer).toContain('list_issues')
    })
  })

  it('gives a tool the model asked for the room a large window has', () => {
    const key = 'large-window'
    resetMcpDeck(key)
    const tools = {
      compare_captures: { description: 'Compare two captures. '.repeat(7_000), inputSchema: {} },
      list_captures: { description: 'List the captures.', inputSchema: {} },
    }
    const send = () =>
      Object.keys(
        budgetMcpTools(tools, () => 'rea', key, 400_000, [userMsg('compare the captures')], {
          prompt: () => 3_000,
          upTo: 390_000,
        })
      )
    // 44,000 tokens, which nobody asked for: it waits.
    expect(send()).toEqual(['list_captures', MCP_FIND_TOOLS_NAME])
    expect(runMcpFindTools(key, { query: 'compare captures' }).isError).toBeFalsy()
    expect(send()).toContain('compare_captures')
    resetMcpDeck(key)
  })

  it('sends no meta-tool when everything fits', () => {
    const key = 'fits'
    const sent = budgetMcpTools(
      { github_list_issues: { description: 'x', inputSchema: {} } },
      serverOf,
      key,
      200_000,
      []
    )
    expect(sent[MCP_FIND_TOOLS_NAME]).toBeUndefined()
    expect(runMcpFindTools(key, { query: 'x' }).output).toMatch(/No MCP tools are held/)
    resetMcpDeck(key)
  })

  it('says which servers exist when nothing matches', () => {
    const key = 'nomatch'
    budgetMcpTools(bigSet(), serverOf, key, 4_000, [userMsg('hello')])
    const r = runMcpFindTools(key, { query: 'zzzqqq' })
    expect(r.isError).toBe(true)
    expect(r.output).toContain('github')
    resetMcpDeck(key)
  })
})

describe('mcpRankContextFrom', () => {
  it('reads UI and model messages, newest user text last', () => {
    const ctx = mcpRankContextFrom(
      [
        { role: 'user', content: 'first question' },
        { role: 'assistant', content: [{ type: 'tool-call', toolName: 'decompile_function' }] },
        userMsg('second question'),
      ],
      serverOf
    )
    expect(ctx.queries).toEqual(['first question', 'second question'])
    expect(ctx.recentServers).toEqual(['ida'])
  })
})
