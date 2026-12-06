import { create } from 'zustand'
import { getServiceHub } from '@/hooks/useServiceHub'

// Define the structure of an MCP server configuration
export type MCPServerConfig = {
  command: string
  args: string[]
  env: Record<string, string>
  active?: boolean
  type?: 'stdio' | 'http' | 'sse'
  url?: string
  headers?: Record<string, string>
  timeout?: number
  official?: boolean
  // Capability tags used by the orchestrator to route requests (e.g. ["web", "filesystem"])
  capabilities?: string[]
  // Short description of what the server provides, used by the intent classifier
  description?: string
  /**
   * Start this server when Flint starts instead of the first time it is
   * needed. Off (absent) by default: servers start on demand.
   */
  startWithFlint?: boolean
  /**
   * This server's own tool call timeout in seconds. Absent: the global
   * `toolCallTimeoutSeconds` setting applies.
   */
  toolCallTimeoutSeconds?: number
  /**
   * Working directory of a local (stdio) server. Absent: the server starts
   * from Flint's own directory.
   */
  cwd?: string
}

// Define the structure of all MCP servers
export type MCPServers = {
  [key: string]: MCPServerConfig
}

export type MCPSettings = {
  toolCallTimeoutSeconds: number
  baseRestartDelayMs: number
  maxRestartDelayMs: number
  backoffMultiplier: number
  enableSmartToolRouting: boolean
  /** When smart routing is on, use a dedicated (e.g. smaller) model for routing instead of the chat model. */
  useLightweightRouterModel: boolean
  routerModelProvider: string
  routerModelId: string
  /**
   * Per-tool-result character cap applied before the result enters conversation
   * history, so one oversized result cannot exhaust the model's context. `0`
   * disables the cap.
   */
  maxToolOutputChars: number
  /**
   * Minutes without tool calls before an on-demand server is stopped again;
   * `0` never stops it. Absent means the backend default (15).
   */
  idleShutdownMinutes?: number
}

export const DEFAULT_MCP_SETTINGS: MCPSettings = {
  toolCallTimeoutSeconds: 30,
  baseRestartDelayMs: 1000,
  maxRestartDelayMs: 30000,
  backoffMultiplier: 2,
  enableSmartToolRouting: true,
  useLightweightRouterModel: false,
  routerModelProvider: '',
  routerModelId: '',
  maxToolOutputChars: 40000,
}

type MCPServerStoreState = {
  open: boolean
  mcpServers: MCPServers
  /**
   * The server list as this window last loaded or saved it: sent with each
   * save as the merge base, so a server added elsewhere since (the phone, the
   * `flint` CLI) is kept instead of being read as one this window deleted.
   */
  savedServers: MCPServers | null
  settings: MCPSettings
  loading: boolean
  getServerConfig: (key: string) => MCPServerConfig | undefined
  setLeftPanel: (value: boolean) => void
  addServer: (key: string, config: MCPServerConfig) => void
  editServer: (key: string, config: MCPServerConfig) => void
  renameServer: (
    oldKey: string,
    newKey: string,
    config: MCPServerConfig
  ) => void
  deleteServer: (key: string) => void
  setServers: (servers: MCPServers) => void
  setSettings: (settings: MCPSettings) => void
  updateSettings: (partial: Partial<MCPSettings>) => void
  syncServers: () => Promise<void>
  syncServersAndRestart: () => Promise<void>
}

/**
 * The save request: the list to save plus the list it was edited from. The
 * base moves on as the request is made, not when it returns, so two saves in
 * a row each carry the list the one before them sent.
 */
function savePayload(
  get: () => MCPServerStoreState,
  set: (partial: Partial<MCPServerStoreState>) => void
): string {
  const { mcpServers, settings, savedServers } = get()
  set({ savedServers: { ...mcpServers } })
  return JSON.stringify({
    mcpServers,
    mcpSettings: settings,
    // Absent before the first load: the backend then uses its own view.
    ...(savedServers ? { mcpBase: savedServers } : {}),
  })
}

export const useMCPServers = create<MCPServerStoreState>()((set, get) => ({
  open: true,
  mcpServers: {}, // Start with empty object
  savedServers: null,
  settings: { ...DEFAULT_MCP_SETTINGS },
  loading: false,
  setLeftPanel: (value) => set({ open: value }),
  getServerConfig: (key) => {
    const mcpServers = get().mcpServers
    // Return the server configuration if it exists, otherwise return undefined
    return mcpServers[key] ? mcpServers[key] : undefined
  },
  // Add a new MCP server or update if the key already exists
  addServer: (key, config) =>
    set((state) => {
      // Remove the key first if it exists to maintain insertion order
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { [key]: _, ...restServers } = state.mcpServers
      const mcpServers = { [key]: config, ...restServers }
      return { mcpServers }
    }),

  // Edit an existing MCP server configuration
  editServer: (key, config) =>
    set((state) => {
      // Only proceed if the server exists
      if (!state.mcpServers[key]) return state

      const mcpServers = { ...state.mcpServers, [key]: config }
      return { mcpServers }
    }),

  // Rename a server while preserving its position
  renameServer: (oldKey, newKey, config) =>
    set((state) => {
      // Only proceed if the server exists
      if (!state.mcpServers[oldKey]) return state

      const entries = Object.entries(state.mcpServers)
      const mcpServers: MCPServers = {}

      // Rebuild the object with the same order, replacing the old key with the new key
      entries.forEach(([key, serverConfig]) => {
        if (key === oldKey) {
          mcpServers[newKey] = config
        } else {
          mcpServers[key] = serverConfig
        }
      })

      return { mcpServers }
    }),
  // Replaces the whole record: a server the loaded config no longer lists
  // must leave the store too.
  setServers: (servers) =>
    set({ mcpServers: { ...servers }, savedServers: { ...servers } }),
  setSettings: (settings) =>
    set(() => ({
      settings: {
        ...DEFAULT_MCP_SETTINGS,
        ...settings,
      },
    })),
  updateSettings: (partial) =>
    set((state) => ({
      settings: {
        ...state.settings,
        ...partial,
      },
    })),
  // Delete an MCP server by key
  deleteServer: (key) =>
    set((state) => {
      // Create a copy of the current state
      const updatedServers = { ...state.mcpServers }

      // Delete the server if it exists
      if (updatedServers[key]) {
        delete updatedServers[key]
      }
      return {
        mcpServers: updatedServers,
      }
    }),
  syncServers: async () => {
    await getServiceHub().mcp().updateMCPConfig(savePayload(get, set))
  },
  syncServersAndRestart: async () => {
    await getServiceHub()
      .mcp()
      .updateMCPConfig(savePayload(get, set))
      .then(() => getServiceHub().mcp().restartMCPServers())
  },
}))
