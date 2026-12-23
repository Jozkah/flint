/**
 * MCP Service Types
 */

import { MCPTool, MCPToolCallResult } from '@janhq/core'
import type { MCPServerConfig, MCPServers, MCPSettings } from '@/hooks/useMCPServers'

/** Options for listing tools. */
export interface ListToolsOptions {
  /**
   * Start enabled servers that are not running (servers start on demand).
   * Without it a stopped server contributes its last known tools only.
   */
  start?: boolean
  /**
   * The asking session's `{{var}}` values. A template server is listed (and
   * started) through this session's instance of it.
   */
  sessionVars?: Record<string, string>
}

/** Lifecycle status of one enabled server, from `get_mcp_server_statuses`. */
export type MCPServerStatus =
  | { state: 'stopped' }
  | { state: 'starting' }
  | { state: 'running' }
  | { state: 'failed'; error: string }

export interface MCPConfig {
  mcpServers?: MCPServers
  mcpSettings?: MCPSettings
}

export interface ToolCallWithCancellationResult {
  promise: Promise<MCPToolCallResult>
  cancel: () => Promise<void>
  token: string
}

/** Lightweight server metadata used by the orchestrator for tool routing. */
export interface ServerSummary {
  name: string
  capabilities: string[]
  description: string
  /** What the server said at `initialize` about using it; its own words. */
  instructions?: string
}

/**
 * OAuth state of one remote MCP server, as reported by `get_mcp_auth_status`.
 * Derived entirely on the Rust side so the UI never re-implements the rules
 * (a hand-written `Authorization` header, for instance, means OAuth is neither
 * offered nor reported as missing).
 */
export interface MCPAuthStatus {
  state:
    | 'notApplicable'
    | 'staticHeader'
    | 'authenticated'
    | 'expired'
    | 'staleResource'
    | 'scopeMismatch'
    | 'invalidScopes'
    | 'unauthenticated'
  /** Whether an interactive sign-in is possible and would mean something. */
  canAuthenticate: boolean
  /** Whether there are stored tokens to forget. */
  hasCredentials: boolean
  /**
   * Whether a stored refresh token can renew this without the browser. Only
   * meaningful for `expired`; false everywhere else.
   */
  renewable: boolean
  /** Unix seconds the access token expires at, when known. */
  expiresAt: number | null
  /** What the server's configuration declares: what a sign-in asks for (AH-135). */
  declaredScopes: string[]
  /** What the stored token was asked for under. */
  requestedScopes: string[]
  /** What the provider granted the stored token; never wider than requested. */
  grantedScopes: string[]
  /** Why the state is what it is, when that is not obvious from the state. */
  detail: string | null
}

/** Why a server's grants are being forgotten. */
export type MCPForgetReason = 'deleted' | 'renamed'

/** One backend trust grant, as reported by `mcp_trust_report`. */
export interface MCPTrustEntry {
  name: string
  /** The definition the user approved. */
  fingerprint: string
  grantedAt: string
  /** The definition configured now; `null` when the server is gone. */
  currentFingerprint: string | null
}

/** A backend approval that no longer applies. */
export interface MCPInvalidatedEntry {
  name: string
  /** `schema-v1` (approved before fingerprints existed) or `configuration-changed`. */
  reason: string
  at: string
  fingerprint: string | null
}

export interface MCPTrustReport {
  trusted: MCPTrustEntry[]
  invalidated: MCPInvalidatedEntry[]
}

/** One server's session spend against its declared session budget. */
export interface MCPBudgetEntry {
  name: string
  spentChars: number
  limitChars: number
}

/** One argument an MCP prompt declares. */
export interface MCPPromptArgument {
  name: string
  title?: string | null
  description?: string | null
  required: boolean
}

/** A prompt a running MCP server offers (prompts/list). */
export interface MCPPromptInfo {
  server: string
  name: string
  title?: string | null
  description?: string | null
  arguments: MCPPromptArgument[]
}

/** One message of a filled-in prompt: its text or its image. */
export interface MCPPromptMessage {
  role: 'user' | 'assistant'
  text?: string
  image?: { data: string; mimeType: string }
}

/** A filled-in prompt (prompts/get), for the composer. */
export interface MCPPromptContent {
  description?: string | null
  messages: MCPPromptMessage[]
  /** Parts the composer cannot hold (audio, binary resources), left out. */
  omitted: number
}

export interface MCPService {
  updateMCPConfig(configs: string): Promise<void>
  /**
   * Rename a stored server in one backend step, carrying its secrets over and
   * dropping the old entry. `false` when this backend has no such step.
   */
  renameMCPServer(oldName: string, newName: string): Promise<boolean>
  restartMCPServers(): Promise<void>
  getMCPConfig(): Promise<MCPConfig>
  getTools(options?: ListToolsOptions): Promise<MCPTool[]>
  /** Fetch tools from a specific subset of servers. */
  getToolsForServers(serverNames: string[], options?: ListToolsOptions): Promise<MCPTool[]>
  /** Return name/capabilities/description for all connected servers. */
  getServerSummaries(): Promise<ServerSummary[]>
  /** Prompts the enabled, running servers offer (MCP prompts/list). */
  listPrompts(): Promise<MCPPromptInfo[]>
  /** One prompt filled in with `args` (MCP prompts/get). */
  getPrompt(
    server: string,
    name: string,
    args?: Record<string, string>
  ): Promise<MCPPromptContent>
  /** One server's own stderr log, scrubbed and bounded, newest last (AH-140). */
  getServerLog(serverName: string, lines?: number): Promise<string[]>
  getConnectedServers(): Promise<string[]>
  /**
   * `maxOutputChars` is a per-result character budget derived from the active
   * model's context window; the backend narrows its own configured cap to it so
   * one oversized result cannot exhaust the context.
   */
  callTool(args: {
    toolName: string
    serverName?: string
    arguments: object
    maxOutputChars?: number
    /**
     * A single-use authorization from `allowOnceForServer`, required by the
     * backend for a server the user has not trusted outright. AH-041.
     */
    approvalTicket?: string
    /** Lets `cancelToolCall(token)` end this call, and tells the server. */
    cancellationToken?: string
    /**
     * The calling session's `{{var}}` values. A call to a template server goes
     * to this session's instance of it; the backend refuses while one it
     * needs is unset.
     */
    sessionVars?: Record<string, string>
  }): Promise<MCPToolCallResult>
  /** Servers the user has trusted, as the backend records them. AH-041. */
  trustedServers(): Promise<string[]>
  /**
   * Standing grants with the fingerprint each server has now, and approvals
   * that stopped applying and need renewing.
   */
  trustReport(): Promise<MCPTrustReport>
  /** Session spend of each server that declares a session budget (display only). */
  budgetReport(): Promise<MCPBudgetEntry[]>
  /**
   * The security fingerprint of every configured or running server, by name.
   * Computed by the backend (`mcp_identity`), never in the renderer.
   */
  serverFingerprints(): Promise<Record<string, string>>
  /**
   * Record that the user trusts a server in every conversation. AH-041.
   * `fingerprint` (required) is the definition the user was shown; the
   * backend refuses when the server's configuration no longer matches it.
   */
  trustServer(serverName: string, fingerprint: string): Promise<void>
  /** Withdraw trust from a server. AH-041. */
  revokeServer(serverName: string): Promise<void>
  /**
   * Forget a server that is being deleted or renamed: backend trust (audited
   * with the reason) and stored OAuth tokens.
   */
  forgetServer(serverName: string, reason: MCPForgetReason): Promise<void>
  /**
   * Authorize one call to one tool on one server, returning the ticket the
   * backend will consume. AH-041. Bound to `fingerprint` (required).
   */
  allowOnceForServer(
    serverName: string,
    toolName: string,
    fingerprint: string
  ): Promise<string>
  callToolWithCancellation(args: {
    toolName: string
    serverName?: string
    arguments: object
    cancellationToken?: string
  }): ToolCallWithCancellationResult
  cancelToolCall(cancellationToken: string): Promise<void>

  // MCP Server lifecycle management
  /** `start: false` only enables it; it starts when first needed. */
  activateMCPServer(
    name: string,
    config: MCPServerConfig,
    options?: { start?: boolean }
  ): Promise<void>
  deactivateMCPServer(name: string): Promise<void>
  /** Start an enabled server now (manual Start). */
  startMCPServer(name: string): Promise<void>
  /** Stop a running server, keeping it enabled (manual Stop). */
  stopMCPServer(name: string): Promise<void>
  /** Status of every enabled server, by name. */
  getServerStatuses(): Promise<Record<string, MCPServerStatus>>
  /**
   * The `{{var}}` names each enabled template server uses, by server name.
   * Absent where the backend has no session variables.
   */
  getSessionPlaceholders?(): Promise<Record<string, string[]>>
  checkJanBrowserExtensionConnected(): Promise<boolean>

  // OAuth for remote (http/sse) servers
  /** Local read, no network: safe to call per row. */
  getMCPAuthStatus(name: string): Promise<MCPAuthStatus>
  /**
   * Run the full interactive authorization. Resolves only once the browser
   * redirect has been exchanged for tokens, so expect this to be pending for as
   * long as the user takes (the backend gives up after five minutes).
   */
  authorizeMCPServer(name: string): Promise<void>
  /** Forget stored tokens. `false` when there were none. */
  clearMCPAuth(name: string): Promise<boolean>
}
