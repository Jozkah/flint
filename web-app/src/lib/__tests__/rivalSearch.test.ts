import { describe, it, expect, vi, beforeEach } from 'vitest'

const getToolsForServers = vi.fn()
const callTool = vi.fn()

vi.mock('@/hooks/useServiceHub', () => ({
  getServiceHub: () => ({ mcp: () => ({ getToolsForServers, callTool }) }),
}))
vi.mock('@/lib/backendStorage', () => ({
  backendStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
}))
vi.mock('@janhq/tauri-plugin-websearch-api', () => ({
  webSearch: vi.fn(),
  webFetch: vi.fn(),
  imageSearch: vi.fn(),
}))

import {
  findRivalServer,
  isRivalServer,
  mcpWebSearchAvailable,
  parseRivalResults,
  rivalArguments,
} from '@/lib/rivalSearch'
import { searchMixedChain } from '@/lib/webSearchTool'
import { buildSearchChain, pluginChain } from '@/hooks/useWebSearchConfig'
import { useMCPServers } from '@/hooks/useMCPServers'
import { MCP_PRESETS } from '@/lib/mcpPresets'

const hosted = { command: '', args: [], env: {}, type: 'http' as const, url: 'https://RivalSearchMCP.fastmcp.app/mcp' }

describe('finding the Rival server', () => {
  it('recognises both presets and a renamed server by its url or args', () => {
    for (const p of MCP_PRESETS) expect(isRivalServer(p.name, p.config)).toBe(true)
    expect(isRivalServer('search', hosted)).toBe(true)
    expect(isRivalServer('github', { command: 'npx', args: ['gh-mcp'] })).toBe(false)
  })

  it('prefers the picked server, then one that is on', () => {
    const servers = {
      'rival-off': { ...hosted, active: false },
      'rival-on': { ...hosted, active: true },
    }
    expect(findRivalServer(servers)).toBe('rival-on')
    expect(findRivalServer(servers, 'rival-off')).toBe('rival-off')
    expect(findRivalServer(servers, 'gone')).toBe('rival-on')
    expect(findRivalServer({})).toBeUndefined()
  })

  it('counts only an enabled Rival server as web access', () => {
    expect(mcpWebSearchAvailable({ r: { ...hosted, active: false } })).toBe(false)
    expect(mcpWebSearchAvailable({ r: { ...hosted, active: true } })).toBe(true)
  })

  it("counts any server's own web tools as web access", () => {
    expect(mcpWebSearchAvailable({}, ['read', 'web_search'])).toBe(true)
    expect(mcpWebSearchAvailable({}, ['web_fetch'])).toBe(true)
    expect(mcpWebSearchAvailable({}, ['read'])).toBe(false)
  })
})

describe('calling Rival', () => {
  it('fills the query and count keys the tool declares', () => {
    expect(
      rivalArguments({ properties: { query: {}, num_results: {} } }, 'flint', 5)
    ).toEqual({ query: 'flint', num_results: 5 })
    expect(rivalArguments(undefined, 'flint', 5)).toEqual({ query: 'flint' })
  })

  it('reads JSON results and Markdown links', () => {
    expect(
      parseRivalResults([
        JSON.stringify({ results: [{ title: 'A', url: 'https://a.example', snippet: 's' }] }),
      ])
    ).toEqual([{ title: 'A', url: 'https://a.example', snippet: 's', published_at: undefined }])
    const md = parseRivalResults([
      '1. [Alpha](https://a.example) - first one\n2. [Beta](https://b.example) - second',
    ])
    expect(md.map((r) => [r.title, r.url, r.snippet])).toEqual([
      ['Alpha', 'https://a.example', 'first one 2.'],
      ['Beta', 'https://b.example', 'second'],
    ])
  })
})

describe('Rival in the search chain', () => {
  beforeEach(() => {
    getToolsForServers.mockReset().mockResolvedValue([])
    callTool.mockReset()
    useMCPServers.setState({ mcpServers: { RivalSearchMCP: { ...hosted, active: true } } })
  })

  const chain = buildSearchChain({
    searchChain: [
      { provider: 'rival', useKey: false, enabled: true },
      { provider: 'duckduckgo', useKey: false, enabled: true },
    ],
    apiKeys: {},
    endpoints: {},
  })

  it('is kept in the chain and left out of what the plugin runs', () => {
    expect(chain.map((e) => e.provider)).toEqual(['rival', 'duckduckgo'])
    expect(pluginChain(chain).map((e) => e.provider)).toEqual(['duckduckgo'])
    // Rival alone: pages are still read, directly.
    expect(pluginChain([chain[0]]).map((e) => e.provider)).toEqual(['duckduckgo'])
  })

  it('answers from Rival first, on the Rival server', async () => {
    callTool.mockResolvedValue({
      error: '',
      content: [{ text: '[Alpha](https://a.example) first' }],
    })
    const runPlugin = vi.fn()
    const out = await searchMixedChain('q', 3, chain, runPlugin)
    expect(callTool).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'web_search', serverName: 'RivalSearchMCP' })
    )
    expect(runPlugin).not.toHaveBeenCalled()
    expect((out.content as { results: unknown[] }).results).toHaveLength(1)
  })

  it('falls through to the plugin when Rival fails', async () => {
    callTool.mockResolvedValue({ error: 'boom', content: [] })
    const runPlugin = vi
      .fn()
      .mockResolvedValue([{ url: 'https://d.example', title: 'D', snippet: '' }])
    const out = await searchMixedChain('q', 3, chain, runPlugin)
    expect(runPlugin).toHaveBeenCalledWith([{ provider: 'duckduckgo', endpoint: undefined }])
    expect((out.content as { results: { url: string }[] }).results[0].url).toBe('https://d.example')
  })

  it('says how to set Rival up when no server is configured', async () => {
    useMCPServers.setState({ mcpServers: {} })
    await expect(searchMixedChain('q', 3, [chain[0]], vi.fn())).rejects.toThrow(
      /MCP Servers/
    )
  })
})
