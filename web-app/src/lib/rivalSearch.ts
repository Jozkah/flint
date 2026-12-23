import type { MCPServerConfig, MCPServers } from '@/hooks/useMCPServers'
import { useMCPServers } from '@/hooks/useMCPServers'
import { getServiceHub } from '@/hooks/useServiceHub'

/**
 * RivalSearchMCP as a Web Search provider.
 *
 * Rival is not an HTTP API Flint can call itself: it is an MCP server the user
 * adds (self-hosted or hosted). Picking it in Settings > Web Search makes the
 * native `web_search` tool run Rival's own `web_search` tool on that server, so
 * web search stays "on" and every web search check sees it as web access.
 */

export const RIVAL_PROVIDER_ID = 'rival'

/** Rival's general web search tool, as its server names it. */
export const RIVAL_SEARCH_TOOL = 'web_search'

const RIVAL_RE = /rival\s*search/i

/** Whether a configured MCP server is a RivalSearchMCP server. */
export function isRivalServer(name: string, config?: Partial<MCPServerConfig>): boolean {
  if (RIVAL_RE.test(name)) return true
  if (!config) return false
  return [config.url ?? '', config.command ?? '', ...(config.args ?? [])].some((s) =>
    RIVAL_RE.test(s)
  )
}

/**
 * The MCP server Rival searches run on: the one the user picked when it is
 * still configured, otherwise the first Rival server that is switched on, then
 * any Rival server. `undefined` when none is configured.
 */
export function findRivalServer(
  servers: MCPServers,
  preferred?: string
): string | undefined {
  const name = preferred?.trim()
  if (name && servers[name]) return name
  const rival = Object.entries(servers).filter(([n, c]) => isRivalServer(n, c))
  return (rival.find(([, c]) => c.active !== false) ?? rival[0])?.[0]
}

/**
 * Whether an enabled MCP server already gives the model web access: Rival, or
 * any server whose `offeredTools` include one of the usual names.
 */
export function mcpWebSearchAvailable(
  servers: MCPServers,
  offeredTools: readonly string[] = []
): boolean {
  return (
    offeredTools.some((name) => name === 'web_search' || name === 'web_fetch') ||
    Object.entries(servers).some(
      ([name, config]) => config.active === true && isRivalServer(name, config)
    )
  )
}

export type RivalResult = {
  url: string
  title: string
  snippet: string
  published_at?: string
}

const COUNT_KEYS = ['num_results', 'max_results', 'count', 'limit', 'top_k', 'n']

/** Arguments for Rival's search tool, shaped by the schema it declares. */
export function rivalArguments(
  schema: Record<string, unknown> | undefined,
  query: string,
  count?: number
): Record<string, unknown> {
  const props =
    schema && typeof schema.properties === 'object' && schema.properties
      ? (schema.properties as Record<string, unknown>)
      : {}
  const queryKey = ['query', 'q', 'search_query', 'keywords'].find((k) => k in props) ?? 'query'
  const args: Record<string, unknown> = { [queryKey]: query }
  const countKey = COUNT_KEYS.find((k) => k in props)
  if (countKey && typeof count === 'number' && count > 0) args[countKey] = count
  return args
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

function fromObject(item: unknown): RivalResult | null {
  if (!item || typeof item !== 'object') return null
  const o = item as Record<string, unknown>
  const url = str(o.url) || str(o.link) || str(o.href)
  if (!/^https?:\/\//i.test(url)) return null
  return {
    url,
    title: str(o.title) || str(o.name) || url,
    snippet: str(o.snippet) || str(o.description) || str(o.content) || str(o.text),
    published_at: str(o.published_date) || str(o.date) || undefined,
  }
}

function fromJson(value: unknown): RivalResult[] {
  if (Array.isArray(value)) {
    return value.map(fromObject).filter((r): r is RivalResult => r !== null)
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      const found = fromJson(v)
      if (found.length > 0) return found
    }
  }
  return []
}

const LINK_RE = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g

/**
 * Search results out of whatever Rival returned: JSON with url/title fields,
 * else Markdown links with the text that follows each as its snippet. Empty
 * when neither is there; the caller then hands the model the text itself.
 */
export function parseRivalResults(texts: string[]): RivalResult[] {
  for (const text of texts) {
    try {
      const found = fromJson(JSON.parse(text))
      if (found.length > 0) return found
    } catch {
      // Not JSON: read it as Markdown below.
    }
  }
  const out: RivalResult[] = []
  const seen = new Set<string>()
  for (const text of texts) {
    const matches = [...text.matchAll(LINK_RE)]
    matches.forEach((m, i) => {
      const url = m[2]
      if (seen.has(url)) return
      seen.add(url)
      const start = (m.index ?? 0) + m[0].length
      const end = matches[i + 1]?.index ?? text.length
      const snippet = text
        .slice(start, end)
        .replace(/^[\s\-:|*]+/, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 400)
      out.push({ url, title: m[1].trim(), snippet })
    })
  }
  return out
}

export type RivalSearchOutcome =
  | { kind: 'results'; results: RivalResult[] }
  | { kind: 'text'; text: string }

/**
 * Run one search on the user's Rival MCP server. Throws with a message that
 * says what to fix when no Rival server is configured or the call fails.
 */
export async function rivalSearch(
  query: string,
  count: number | undefined,
  preferredServer?: string
): Promise<RivalSearchOutcome> {
  const server = findRivalServer(useMCPServers.getState().mcpServers, preferredServer)
  if (!server) {
    throw new Error(
      'RivalSearchMCP is selected in Settings > Web Search, but no RivalSearchMCP server is set up. Add it in Settings > MCP Servers.'
    )
  }
  const mcp = getServiceHub().mcp()
  const tools = await mcp
    .getToolsForServers([server], { start: true })
    .catch(() => [] as Awaited<ReturnType<typeof mcp.getToolsForServers>>)
  const tool = tools.find((t) => t.server === server && t.name === RIVAL_SEARCH_TOOL)
  const result = await mcp.callTool({
    toolName: RIVAL_SEARCH_TOOL,
    serverName: server,
    arguments: rivalArguments(tool?.inputSchema, query, count),
  })
  if (result?.error) {
    throw new Error(`RivalSearchMCP (${server}): ${result.error}`)
  }
  const texts = (result?.content ?? [])
    .map((c) => (typeof c?.text === 'string' ? c.text : ''))
    .filter((t) => t.trim())
  const results = parseRivalResults(texts)
  if (results.length > 0) {
    return { kind: 'results', results: count ? results.slice(0, Math.max(count, 1)) : results }
  }
  return { kind: 'text', text: texts.join('\n\n') }
}
