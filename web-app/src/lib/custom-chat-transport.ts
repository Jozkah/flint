import {
  buildContinuationMessages,
  continuationStrategy,
} from '@/lib/chat/transport/continuation'
import { budgetMcpTools, takeHeldTool } from '@/lib/mcp-orchestrator/tool-budget'
import { useMCPServers } from '@/hooks/useMCPServers'
import { hasAgentToolImages } from '@/lib/toolOutputImages'
import { pluginInventoryLine } from '@/lib/pluginInventory'
import { skillCatalogBlock } from '@/lib/skillCatalog'
import {
  encodeAudioAttachments,
  encodeVideoAttachments,
  mapUserInlineAttachments,
} from '@/lib/chat/transport/attachmentEncoding'
import {
  SHELL_ROUTING_GUIDANCE,
  SHELL_ROUTING_GUIDANCE_NO_BASH,
  buildAgentToolsSystemInstruction,
  buildColorOutputInstruction,
  buildDocumentsInstruction,
  buildFilesSystemInstruction,
  buildWebSearchSystemInstruction,
} from '@/lib/chat/transport/promptBuilder'
import {
  DOCUMENT_TEXT_MAX_CHARS,
  RETRIEVE_TOOL,
  chatDocumentText,
  documentNames,
  listChatDocuments,
  withChatDocumentText,
} from '@/lib/chat/transport/chatDocuments'
import { buildContextBreakdown } from '@/lib/contextBreakdown'
import { currentDescriber, describeImagesInMessages } from '@/lib/imageDescription'
import { useContextBreakdown } from '@/hooks/useContextBreakdown'
import { rememberedWindowFor, resolveCompactionWindow } from '@/lib/compactionWindowSource'
import { listedWindow } from '@/lib/listedWindows'
import {
  assertEstimatedContextFits,
  ContextEstimate,
  estimateCountsEveryPart,
} from '@/lib/contextEstimate'
import {
  appendSessionContext,
  runCcContextHooks,
  userMessageText,
  withPromptContext,
} from '@/lib/ccContextHooks'
import { parseServerContextLimit, serverReportedLimit } from '@/lib/contextLimitRecovery'
import { learnServerLimit, serverRunningWindow } from '@/lib/runningWindow'
import { isOllamaProvider, shouldNoticeOllamaTruncation } from '@/lib/ollamaWindow'
import {
  guessIsPlannedFor,
  knownContextWindowDetail,
  statedContextWindow,
} from '@/lib/knownContextWindow'
import { useUsageStats } from '@/stores/usage-stats-store'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { fallbackRef, resolveFallbackChain, shouldFallback } from '@/lib/fallbackChain'
import { i18n } from '@/i18n/react-i18next-compat'
import { bindingProblem, ProviderBindingError } from '@/lib/threadModelBinding'
import { getProviderTitle } from '@/lib/utils'
import { toast } from 'sonner'
import { replyCost, resolvePricing } from '@/lib/modelPricing'
import type { UIMessage } from '@ai-sdk/react'
import type { JSONObject } from '@ai-sdk/provider'
import {
  convertToModelMessages,
  streamText,
  type ChatRequestOptions,
  type ChatTransport,
  type LanguageModel,
  type UIMessageChunk,
  type Tool,
  type LanguageModelUsage,
  InvalidToolInputError,
  NoSuchToolError,
} from 'ai'
import { repairToolArgs } from './toolCallRepair'
import { streamCutOff } from './streamFinish'
import { createIdleWatchdog, STREAM_IDLE_TIMEOUT_MS, streamIdleMessage } from './streamIdle'
import { ReasoningLoopGuard } from './reasoningLoopGuard'
import { recordMemoryUses } from './memoryUses'
import { getServiceHub, useServiceStore } from '@/hooks/useServiceHub'
import { DISPATCH_PARAM_KEY, ModelFactory } from './model-factory'
import { ABANDONED_CALL, attend } from './model/attendModel'
import { DEFAULT_PATIENCE_MS } from './model/patientModel'
import { patientFor, reviving } from './model/patientFor'
import { mostTools } from './model/refusedDefinitions'
import { explainMissingModel } from './model/missingModel'
import { explainRefusedTools, noteToolsRefused, toolsRefused } from './model/refusedTools'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useAssistant } from '@/hooks/useAssistant'
import { useThreads } from '@/hooks/useThreads'
import { useAgentToolsConfig } from '@/hooks/useAgentToolsConfig'
import { SHELL_TOOL_NAME } from '@/lib/agentTools'
import { useChatShell } from '@/hooks/useChatShell'
import { routeRefusedToolCalls } from '@/lib/disabledToolCalls'
import { MIN_REPLY_RESERVE } from '@/lib/coworkBudget'
import { subagentGuide } from '@/lib/coworkPrompt'
import { truncateStaleWidgetCode } from '@/lib/visualize/history'
import { errorText } from '@/lib/errorText'
import { memoryRetrieve, type MemoryInstruction } from '@janhq/tauri-plugin-agent-tools-api'
import { TEMPORARY_CHAT_ID } from '@/constants/chat'
import {
  chatMemoryBinding,
  memoryLocation,
  type MemoryBinding,
  type ScopedMemoryRetrieved,
} from '@/lib/memoryBinding'
import {
  assembleAttribution,
  attributionMetadata,
  bindUsageAtFinish,
  newRequestId,
  requestAttributions,
  type RequestAttribution,
} from '@/lib/requestAttribution'
import { recordPayloadUsage } from '@/lib/payloadUsage'
import { useAppState } from '@/hooks/useAppState'
import {
  cancelModelLoad,
  unloadLlamaModel,
  getLoadedModels,
} from '@janhq/tauri-plugin-llamacpp-api'
import { engineFailure } from '@/lib/engineError'
import { chatSafetyGuidelines, todayLine } from '@/lib/promptSafety'
import { replyLanguageLine } from '@/lib/replyLanguage'
import { getLlamacppExtension } from '@/lib/llamacppRouterProps'
import { clampThinkingBudget } from '@/lib/thinkingBudget'
import { buildLlamacppReasoningParams, resolveThinkingBudgetTokens } from '@/lib/llamacppReasoning'
import {
  buildReasoningProviderOptions,
  buildVerbosityProviderOptions,
  mergeProviderOptions,
} from '@/lib/reasoningProviderOptions'
import { resolveModel } from '@/lib/modelOverrides'
import { withReasoningDefault } from '@/lib/reasoningDefault'
import { useModelOverrides } from '@/hooks/useModelOverrides'
import { threadToolsGranted } from '@/hooks/useThreadToolGrants'
import type { MCPTool } from '@janhq/core'
import {
  trimMessages,
  deriveToolOutputCap,
  estimateTokens,
  estimateMessageTokens,
  estimateToolTokens,
  estimateToolSchemaTokens,
  contextSafetyMargin,
  type ContextManagerConfig,
} from './context-manager'
import {
  estimateHistoryTokens,
  isContextLengthError,
  resolveAutoCompact,
  ASSUMED_WINDOW_TOKENS,
  DEFAULT_KEEP_RECENT,
  DEFAULT_COMPACT_THRESHOLD,
  type CompactionRecord,
} from '@/lib/compaction'
import { resetCompactionBreaker } from '@/lib/compactionGuard'
import { acceptsSystemRole, foldSummaryIntoSystem } from '@/lib/compactionSystemRole'
import { askSideQuestion } from '@/lib/sideQuestion'
import { applyChatCompaction, readChatCompaction, writeChatCompaction } from '@/lib/chatCompaction'
import { recordLifecycle } from '@/lib/toolActivity'
import {
  compactAtThreshold,
  runCompaction,
  type CompactAtThresholdOptions,
  type CompactionHost,
  type RunCompactionOptions,
} from '@/lib/chat/transport/compaction'
import {
  getCompactionPolicy,
  replyCapWithin,
  replyReserve,
  DEFAULT_COMPACTION_POLICY,
  compactThresholdFor,
} from '@/lib/compactionPolicy'
import { toolsForWindow } from '@/lib/leanTools'
import {
  chatGroupsToOffer,
  fitChatTools,
  recordChatHeldGroups,
  splitChatTools,
  type ChatToolGroupId,
  type ChatToolSplit,
} from '@/lib/chatToolGroups'
import { formatMcpInstructions, mcpInstructionRoom } from '@/lib/mcpInstructions'
import type { ServerSummary } from '@/services/mcp/types'
import { SMALL_CONTEXT_MEMORY_CHARS, smallContextActive, smallWindowOf } from '@/lib/smallContext'
import { ROOM_TO_WORK, roomForTools } from '@/lib/toolRoom'
import { useLeanToolsConfig } from '@/hooks/useLeanToolsConfig'
import {
  chatAwaitsTools,
  chatRunOf,
  chatSnapshotId,
  continueOrBeginChatRun,
  endChatRun,
  markChatAwaitingTools,
  nextChatInvocation,
  recordChatMessage,
  recordChatUsage,
} from '@/lib/chatRun'
import { usageEventPayload } from '@/lib/executionTimeline'
import { prepareToolResultImagesForModel } from '@/lib/toolResultImages'
import { imageLimitFor, imageLimitKey, parseImageLimit, rememberImageLimit } from '@/lib/imageLimit'
import { withEarlyRetry } from '@/lib/earlyRetryStream'
import {
  attachToolScreenshots,
  SCREENSHOT_TOKEN_ESTIMATE,
  screenshotsToAttach,
} from '@/lib/toolScreenshots'
import { transcodeWebpImages } from '@/lib/imageTranscode'
import { CHAT_SLOT_ID } from '@/constants/models'
import { usableContextValue } from '@/lib/modelCapabilities'
import { mergeRequestParams } from '@/lib/chat/transport/requestParams'
import { withModelLimits } from '@/lib/modelLimits'
import { recordGeneration } from '@/stores/engine-activity-store'
import { canRecoverFromOverflow, sendMessagesCore } from '@/lib/chat/transport/overflowRecovery'
import { isValidToolName, normalizeToolInputSchema } from '@/lib/chat/transport/toolSchema'
import {
  BUILTIN_WEB_TOOLS,
  recordMcpSet,
  refreshTools,
  type ToolRefreshHost,
} from '@/lib/chat/transport/toolRefresh'
import { createUsageCollector, readTokenUsage, type TokenUsage } from '@/lib/tokenUsage'
import { createDecodeClock, generationSpeed } from '@/lib/tokenSpeed'
import { addToReplySpeed, earlierTokenSpeed } from '@/lib/replyTokenSpeed'
import { earlierCreatedAt } from '@/lib/messageTime'
import { isAcpProvider } from '@/lib/acp/acpAgents'
import { runAcpChatTurn, type AcpChatTurn } from '@/lib/acp/acpChatRun'
import { createReasoningClock } from '@/lib/reasoningClock'
import {
  extractModelSamplingDefaults,
  extractModelTemplateKwargs,
  effectiveContextWindow,
} from '@/lib/chat/transport/sampling'
import {
  limitIfNeeded,
  LOCAL_ENGINE_PROVIDERS,
  stripUnsupportedImageParts,
  resolveOrphanToolCalls,
  splitAssistantToolWaves,
  coalesceMessagesForAlternation,
  hasGenuineUserQuery,
  extractLatestUserText,
  failingStream,
  prependContinuationToUIStream,
} from '@/lib/chat/transport/messageShaping'
import {
  extractContextInfoFromError,
  unwrapRetryError,
  stripRetryErrorWrapper,
} from '@/lib/chat/transport/transportErrors'
import { isLocalChatServer } from '@/lib/chat/transport/localServer'
import { untilAborted } from '@/lib/chat/untilAborted'
import { UNKNOWN_WINDOW_TOAST_ID } from '@/lib/toastIds'

export {
  effectiveContextWindow,
  extractModelSamplingDefaults,
  resolveContextShift,
} from '@/lib/chat/transport/sampling'
export {
  coalesceMessagesForAlternation,
  hasGenuineUserQuery,
  resolveOrphanToolCalls,
  splitAssistantToolWaves,
  stripUnsupportedImageParts,
} from '@/lib/chat/transport/messageShaping'
export {
  extractContextInfoFromError,
  stripRetryErrorWrapper,
  unwrapRetryError,
} from '@/lib/chat/transport/transportErrors'
export {
  isLocalChatServer,
} from '@/lib/chat/transport/localServer'

export { SHELL_ROUTING_GUIDANCE, SHELL_ROUTING_GUIDANCE_NO_BASH }
// Moved to llamacppReasoning so Rooms can share it; still exported from here.
export { buildLlamacppReasoningParams }
export { isValidToolName, normalizeToolInputSchema }

// Built-ins advertised through the websearch plugin.
/** Flint's own chat tools that only read or render: none can change anything. */
const READ_ONLY_CHAT_TOOLS = new Set([
  ...BUILTIN_WEB_TOOLS,
  'list_plugins',
  'visualize_read_me',
  'show_widget',
  'chat_read',
])

export type TokenUsageCallback = (
  usage: TokenUsage,
  messageId: string
) => void
export type StreamingTokenSpeedCallback = (
  tokenCount: number,
  elapsedMs: number
) => void
export type OnFinishCallback = (params: {
  message: UIMessage
  isAbort?: boolean
}) => void
/** Partial assistant output replayed as a prefill to resume a stopped turn. */
export type ContinuationContent = { text?: string; reasoning?: string }
export type ServiceHub = {
  /**
   * A partially-stubbed host can hand back no app service at all, which is
   * why the return type admits `undefined` rather than the caller
   * optional-calling the method itself.
   */
  app(): { getJanDataFolder(): Promise<string | undefined> } | undefined
  rag(): {
    getTools(): Promise<
      Array<{ name: string; description: string; inputSchema: unknown }>
    >
    callTool?: Parameters<typeof chatDocumentText>[3]
  }
  mcp(): {
    /**
     * `start`: start enabled servers that are not running (on demand).
     * `sessionVars`: the session's `{{var}}` values for template servers.
     */
    getTools(options?: {
      start?: boolean
      sessionVars?: Record<string, string>
    }): Promise<MCPTool[]>
    /** TauriMCPService only */
    getToolsForServers?(
      serverNames: string[],
      options?: { start?: boolean; sessionVars?: Record<string, string> }
    ): Promise<MCPTool[]>
    /** TauriMCPService only */
    getServerSummaries?(): Promise<
      Array<{ name: string; capabilities: string[]; description: string; instructions?: string }>
    >
  }
}

/**
 * How long a thread stays on the model its fallback chain moved it to. The
 * chosen model failed to answer, so the tool follow-ups of the same turn chain
 * start from the model that did instead of retrying the dead one (each retry
 * costs its own backoff) -- and the user's next message probes it again.
 */
export const PRIMARY_DOWN_MS = 60_000
const primaryDown = new Map<
  string,
  { selection: string; until: number; index: number }
>()
/** Forget every thread's moved-off model. For tests. */
export function resetPrimaryDown(): void {
  primaryDown.clear()
}

type SendOptions = {
  chatId: string
  messages: UIMessage[]
  abortSignal: AbortSignal | undefined
  /** The stopped reply this request goes on with, through every try of it. */
  continuing?: ContinuationContent & { newTurn: boolean }
} & {
  trigger: 'submit-message' | 'regenerate-message'
  messageId: string | undefined
} & ChatRequestOptions

/**
 * Cancels a load that was aborted. The engine cannot abort a load in place,
 * so the plugin stops its worker when this model is the only one resident, and
 * otherwise abandons the wait and unloads the model once it is up. When no
 * load was in flight (it finished first), the model is unloaded as before.
 * Best-effort: nothing here may throw into the abort path.
 */
function abandonModelLoad(modelId: string): void {
  const active = useAppState.getState().activeModels
  const keepWorker =
    Array.isArray(active) && active.some((id) => id !== modelId)
  void (async () => {
    try {
      const result = await cancelModelLoad(modelId, keepWorker)
      if (result?.cancelled) return
    } catch {
      // Fall back to a plain unload.
    }
    await unloadLlamaModel(modelId).catch(() => {})
  })()
}

/**
 * Threads and models already told that auto-compact has no window to use.
 * Shared by every transport: a transport is built per send, so a per-instance
 * set repeated the notice on every message.
 */
const unknownWindowNoticedShared = new Set<string>()



const NOTICED_WINDOW_STORAGE_KEY = 'flint.autoCompactWindowNoticed'

function readNoticedWindowKeys(): Set<string> {
  try {
    const raw = localStorage.getItem(NOTICED_WINDOW_STORAGE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((k): k is string => typeof k === 'string')
        : []
    )
  } catch {
    return new Set()
  }
}

function writeNoticedWindowKeys(keys: Set<string>): void {
  try {
    localStorage.setItem(NOTICED_WINDOW_STORAGE_KEY, JSON.stringify([...keys]))
  } catch {
    // Storage blocked: the in-memory set still holds for this window.
  }
}

export class CustomChatTransport implements ChatTransport<UIMessage> {
  /** Record memory uses when a reply finishes. Cowork records its own. */
  protected recordsMemoryUsesOnFinish = true
  /**
   * The model Jev routed the message in flight to, instead of the one chosen in
   * the picker. Set before the message is sent and replaced for the next one;
   * the picker itself is never changed.
   */
  protected turnModel?: Pick<
    ReturnType<typeof useModelProvider.getState>,
    'selectedProvider' | 'selectedModel'
  >
  /** The assistant answering the turn in flight, shown on the reply. */
  protected answeringAssistant: { name: string; avatar?: string } | undefined
  /**
   * Record each request as part of a Chat turn (`run.started`/`run.ended`
   * with `source: chat`). Cowork records its own run around every step it
   * sends through this transport, so a second, chat-shaped run for the same
   * requests only duplicated the record -- and ended `error` whenever a step
   * was retried, timed out or superseded while the Cowork run went on to
   * succeed.
   */
  protected recordsChatRun = true

  /**
   * Whether this transport may send to an external ACP agent (provider
   * `acp`). Cowork turns it off until its runs support agents.
   */
  protected supportsAcpAgents = true
  /**
   * Where an external agent works and whether its permission questions are
   * answered without asking. Chat leaves both to the agent's own folder and
   * the chat's permission mode.
   */
  protected acpTurnSettings(): Pick<
    AcpChatTurn,
    'cwd' | 'autoAllow' | 'hostTools' | 'onHostTool'
  > {
    return {}
  }
  /** Which MCP server each advertised tool came from, for the context breakdown. */
  protected toolServers = new Map<string, string>()

  /** The MCP server an advertised tool belongs to; undefined for any other tool. */
  protected mcpServerOf(toolName: string): string | undefined {
    return this.toolServers.get(toolName)
  }
  /**
   * What a request with `messages` sends of `tools`. MCP tools beyond a share of
   * the window are held behind `mcp_find_tools` instead of making the request
   * impossible.
   */
  protected toolsThatFit(
    tools: Record<string, Tool>,
    windowTokens: number,
    messages: UIMessage[]
  ): Record<string, Tool> {
    const { selectedProvider, selectedModel } = this.getModelSelection()
    // Weighed with what every server says, so that the choice does not hang on the last one.
    this.serversOffered = null
    const sent = budgetMcpTools(
      tools,
      (name) => this.mcpServerOf(name),
      this.threadId ?? '',
      windowTokens,
      messages,
      {
        routed: useMCPServers.getState().settings.enableSmartToolRouting,
        most: mostTools(
          useModelProvider.getState().getProviderByName(selectedProvider),
          selectedModel?.id ?? ''
        ),
        prompt: () => estimateTokens(this.buildSystemPrompt(messages) ?? ''),
        upTo: Math.floor((windowTokens - ROOM_TO_WORK) / this.seenRatio()),
      }
    )
    this.serversOffered = new Set(Object.keys(sent).map((name) => this.mcpServerOf(name)))
    return sent
  }
  /**
   * Whether this transport compacts a conversation at the threshold itself.
   * Cowork compacts in its run loop, where the summary is persisted, and turns
   * this off so a request is never compacted twice.
   */
  protected compactsAtThreshold = true
  /**
   * Set for a run that sums its own conversation up. Nothing is left out of it
   * here: the model would not know that it had done it, and do it again.
   */
  sumsUpItself = false
  /**
   * The model the last request went to. `standsIn`: one of the fallback models,
   * because the chosen one was down. Its window is its own.
   */
  askedOf: { provider: string; baseUrl: string; model: string; standsIn: boolean } | null = null
  /** The request in flight goes to a fallback model. */
  private standsIn = false

  /**
   * Whether a request goes without tools where the server refuses them. Cowork
   * turns this off: an agent without tools only tells of work it never did.
   */
  protected goesOnWithoutTools = true

  /**
   * Whether a reply with nothing in it is asked for again. Cowork turns this
   * off: its run sees to that itself, with a word that stays in the history.
   */
  protected asksForWords = true

  /**
   * Whether a message of the user's that was never answered still goes with the
   * next one. Cowork turns this on, where it is the task.
   */
  protected keepsUnanswered = false

  /** The server and model the last request offered tools to, if it did. */
  private toolsWentTo: { baseUrl: string | undefined; modelId: string } | null = null

  /**
   * The window the engine or server said it runs the model in, when the last
   * request was built. Null when only a setting, a list or a guess is known.
   */
  runningWindow: number | null = null

  /** The request about to be built goes to a small window: a transport that keeps its own tool set can cut it down here. */
  protected fitSmallWindow(messages: UIMessage[], windowTokens: number): void {
    void messages
    void windowTokens
  }

  /** How long a model server that is down is waited for. */
  protected patienceMs = DEFAULT_PATIENCE_MS

  /**
   * Whether a length refusal of this request would be compacted and sent
   * again. The pre-flight context check is lenient only then: with no such
   * path, the provider's raw refusal would reach the user in place of Flint's
   * own breakdown. Chat recovers in `sendMessagesCore` when automatic
   * compaction is on and summarizes; Cowork answers for its run loop.
   */
  protected async lengthRecoveryAvailable(): Promise<boolean> {
    return (
      this.compactsAtThreshold &&
      (await canRecoverFromOverflow({ getActiveInferenceParams: () => this.getActiveInferenceParams() }))
    )
  }
  /**
   * The strict pre-flight refusal of the last request, when that request was
   * sent only because its overage was within the learned calibration and a
   * length refusal would be recovered. Null when the strict check passed (or
   * the server is local and is not checked). A run loop asks for it when a
   * length refusal leaves nothing to compact: Flint's breakdown then ends the
   * run without another provider request.
   */
  lastPreflightRefusal: Error | null = null
  private contextEstimate = new ContextEstimate()
  private estimateKey = ''
  /** How many tokens the model's server counts for one that this app estimates. */
  estimateRatio(): number {
    return this.contextEstimate.ratio(this.estimateKey)
  }
  /** The same without slack: what the last requests really came to. */
  protected seenRatio(): number {
    return this.contextEstimate.seen(this.estimateKey)
  }
  /** A compaction this request made, announced on its reply's metadata. */
  private announcedCompaction: CompactionRecord | null = null
  /**
   * Set for the one resend after the provider refused a request for its
   * length: the request is compacted even though the local estimate said it
   * fitted, and plans against the window the refusal named when it named one.
   */
  private overflowRetry: { learnedWindow: number | null } | null = null
  /** Threads and models already told that auto-compact has no window to use. */
  private get unknownWindowNoticed(): Set<string> {
    return unknownWindowNoticedShared
  }

  /** Tell the user, once per chat and model, that auto-compact needs a context size. */
  private noticeUnknownWindow(threadId: string, modelId: string): void {
    const key = `${threadId}|${modelId}`
    if (this.unknownWindowNoticed.has(key)) return
    // Remembered across reloads too: a window that was reloaded forgot the
    // in-memory set and told the user again on its next send.
    const stored = readNoticedWindowKeys()
    if (stored.has(key)) {
      this.unknownWindowNoticed.add(key)
      return
    }
    // Bounded: a notice repeated after 100 distinct chats/models is harmless,
    // a set that grows for the window's whole life is not.
    if (this.unknownWindowNoticed.size >= 100) this.unknownWindowNoticed.clear()
    this.unknownWindowNoticed.add(key)
    if (stored.size >= 100) stored.clear()
    stored.add(key)
    writeNoticedWindowKeys(stored)
    // A fixed id and a finite life: the notice never stacks with itself and
    // never lingers over another page's controls (ToasterProvider drops it
    // on navigation).
    toast.warning(i18n.t('common:autoCompactNeedsWindow', { model: modelId }), {
      id: UNKNOWN_WINDOW_TOAST_ID,
      duration: 8000,
    })
  }
  /** The compaction the latest attempt of this request announced. */
  private sentCompaction: CompactionRecord | null = null
  /** HTTP status of the failure `onError` last reported, for the fallback decision. */
  private lastFailureStatus: number | undefined
  /** What the last request failed with, as the provider's layer raised it. */
  lastFailure: unknown
  /** The next request has a fallback model behind it. */
  private hasFallback = false
  /** One a failed attempt made, for the retry's reply to announce. */
  private carriedCompaction: CompactionRecord | null = null
  public model: LanguageModel | null = null
  private routerModel: LanguageModel | null = null
  private routerModelKey = ''
  protected tools: Record<string, Tool> = {}
  // Every tool refreshTools loaded; `tools` may be the lean subset of it a
  // small window is offered (lib/leanTools.ts).
  private loadedTools: Record<string, Tool> | null = null
  /** Saved subagent names the chat's `task` tool offers, for its prompt. */
  protected delegationNames: string[] = []
  /** Tools held back from the request being built (`lib/chatToolGroups.ts`). */
  private heldChatTools: ChatToolSplit<Tool>['held'] = []
  /** The tool groups the last request in a small window offered. */
  private chatGroupsOffered: ReadonlySet<ChatToolGroupId> | undefined
  private toolsCacheKey: string | null = null
  /** Kept until the set changes again, so the prompt prefix stays stable. */
  private mcpChangeText: string | null = null
  protected mcpStartingText: string | null = null
  protected mcpInstructions: ServerSummary[] = []
  /** The servers with a tool on offer; null before that is worked out. */
  private serversOffered: ReadonlySet<string | undefined> | null = null
  // Smart tool routing selects tools from the latest user message, which would
  // change the tool set (and thus the cached prompt prefix) every turn. Freeze
  // the routed set for the thread's lifetime so the prefix stays stable;
  // re-route only when the connected servers or disabled-tool set changes.
  private frozenRoutedTools: MCPTool[] | null = null
  private frozenRoutedSig = ''
  private onTokenUsage?: TokenUsageCallback
  private hasDocuments = false
  /** Names of the project documents this request's tools can search. */
  private searchableDocuments = ''
  /** The documents' text, when this request carries it. */
  private documentText: string | null = null
  private modelSupportsTools = false
  private ragFeatureAvailable = false
  protected systemMessage?: string
  protected serviceHub: ServiceHub | null
  protected threadId?: string
  /**
   * The memories this dispatch is carrying, resolved once per request.
   *
   * Frozen for the invocation on purpose: a retry has to record the selection
   * it actually sent, and re-running retrieval between the send and the record
   * would attribute the wrong memories to it. Cleared and refetched at the top
   * of each `sendMessages`.
   */
  protected memorySelection: ScopedMemoryRetrieved | null = null
  /** Small-context mode is on for the request being built (`lib/smallContext.ts`). */
  protected smallContext = false
  /** The window that request is planned for; 0 where nobody knows it. */
  private plannedWindow = 0
  /** The window the prompt has to be short for; null where there is room enough. */
  protected get smallWindow(): number | null {
    return this.smallContext ? this.plannedWindow : null
  }
  /** Tokens small-context mode saved on the request being built (prompt and tool schemas). */
  protected smallContextSaved: number | (() => number) = 0
  /**
   * The project folder this conversation belongs to, when it has one.
   *
   * Set by Cowork from the folder attached to the run (see
   * `CoworkChatTransport.syncMemoryBinding`). An ordinary chat has no folder;
   * its project, if any, is `janProjectId`.
   */
  protected projectRoot?: string
  /**
   * The Flint sidebar project an ordinary chat belongs to. Read from the thread
   * at send time, so moving the chat or deleting the project changes the next
   * request's scope and never the one already running.
   */
  protected janProjectId?: string
  protected janProjectName?: string
  /** Cowork: the linked Home group's id (see `MemoryBinding.linkedJanProjectId`). */
  protected linkedJanProjectId?: string
  /**
   * A temporary chat neither reads nor records memory.
   *
   * Carried here rather than inferred from the absence of a thread id: an
   * unsaved chat and a deliberately temporary one are different things, and
   * only the second should be denied its own memory. The temporary chat's own
   * id binds it from construction, so no caller has to remember to.
   */
  protected temporary = false
  /** The binding the last retrieval actually used, for the context panel. */
  private memoryBindingUsed: MemoryBinding | null = null
  /** The request id of the last `sendMessages`, for attribution lookups. */
  private lastRequestId: string | null = null
  private continueFromContent: ContinuationContent | null = null
  /** Latest user message text — used by the MCP orchestrator for tool routing. */
  private lastUserMessage = ''
  /**
   * Monotonic per-request token. The transport instance is reused across
   * regenerate, so a superseded request's terminal onError/onFinish must not
   * clear loading/stream state that the newer request has already set.
   */
  private streamGeneration = 0

  constructor(systemMessage?: string, threadId?: string) {
    this.systemMessage = systemMessage
    this.threadId = threadId
    this.temporary = threadId === TEMPORARY_CHAT_ID
    this.serviceHub = useServiceStore.getState().serviceHub
    // Tools will be loaded when updateRagToolsAvailability is called with model capabilities
  }

  /**
   * The provider and model this transport sends with.
   *
   * The global picker for chat. A subclass bound to a run of its own -- a
   * Cowork session -- answers with the model that run captured, so a model
   * chosen elsewhere mid-run does not change a run already under way
   * (janhq/jan#8905).
   */
  protected getModelSelection(): Pick<
    ReturnType<typeof useModelProvider.getState>,
    'selectedProvider' | 'selectedModel'
  > {
    // A model Jev routed this message to, for this message only.
    if (this.turnModel) return this.turnModel
    // A conversation shown as one of two split panes sends with its own
    // thread's model; the global picker follows whichever pane is active.
    // The model this run was sent with, so a model picked in another chat
    // while a tool loop is under way does not reroute it (janhq/jan#8083).
    if (this.runModel) return this.runModel
    return this.liveModelSelection()
  }

  /**
   * Whether a send must stay on the provider its chat is bound to. Cowork
   * runs carry their own model choice and turn it off.
   */
  protected checksProviderBinding = true

  /**
   * Refuse, before anything is sent, a request for a chat whose provider is
   * turned off or is not the one about to answer. Two providers can serve the
   * same model id; answering from the other would move the conversation to a
   * provider the user never picked for it. A model Jev routed this turn to
   * (the user's routing pool) and the fallback chain are the user's own
   * settings and are not checked here.
   */
  protected assertBoundProvider(): void {
    if (!this.checksProviderBinding || !this.threadId) return
    const thread = useThreads.getState().threads[this.threadId]
    const selection = this.runModel ?? this.liveModelSelection()
    const problem = bindingProblem(
      thread?.model,
      selection.selectedModel ? selection.selectedProvider : null,
      (name) => useModelProvider.getState().getProviderByName(name)
    )
    if (!problem) return
    const provider = getProviderTitle(problem.provider)
    throw new ProviderBindingError(
      problem,
      problem.reason === 'provider-off'
        ? i18n.t('chat:providerBinding.off', { provider })
        : i18n.t('chat:providerBinding.other', {
            provider,
            selected: getProviderTitle(problem.selected),
          })
    )
  }

  /** The model chosen for this conversation right now, not the run's. */
  private liveModelSelection(): Pick<
    ReturnType<typeof useModelProvider.getState>,
    'selectedProvider' | 'selectedModel'
  > {
    const scoped = this.modelSelectionResolver?.()
    if (scoped) return scoped
    const { selectedProvider, selectedModel } = useModelProvider.getState()
    return { selectedProvider, selectedModel }
  }

  /**
   * The model a run was sent with. A run is a user message and the tool-loop
   * steps that follow it; each step is its own `sendMessages`, so the model is
   * captured when the user's message goes out and kept while the last message
   * is the assistant's.
   */
  private runModel?: Pick<
    ReturnType<typeof useModelProvider.getState>,
    'selectedProvider' | 'selectedModel'
  >

  /**
   * Capture the run's model at a send, or keep it for a tool-loop step.
   * True when this started a new run.
   */
  protected pinRunModel(messages: ReadonlyArray<{ role: string }>): boolean {
    const last = messages[messages.length - 1]
    if (this.runModel && last && last.role !== 'user') return false
    this.runModel = this.liveModelSelection()
    return true
  }

  /**
   * The reasoning options this conversation's next request carries in the AI
   * SDK's `providerOptions` (the first-party providers' native thinking and
   * effort settings), read with the conversation's own overrides. Public so a
   * Cowork subagent, which streams on the parent's model, sends the same.
   */
  reasoningProviderOptions(
    threadId: string | undefined = this.threadId
  ): Record<string, JSONObject> | undefined {
    const { selectedProvider, selectedModel } = this.getModelSelection()
    return buildReasoningProviderOptions(
      selectedProvider,
      resolveModel(
        selectedModel,
        withReasoningDefault(
          useModelOverrides.getState().forThread(threadId),
          selectedProvider,
          selectedModel,
          useGeneralSetting.getState().reasoningDefault
        )
      )
    )
  }

  private modelSelectionResolver?: () =>
    | Pick<
        ReturnType<typeof useModelProvider.getState>,
        'selectedProvider' | 'selectedModel'
      >
    | undefined

  /**
   * Answer `getModelSelection` from somewhere other than the global picker, or
   * pass `undefined` to go back to it. Set by a split conversation pane for as
   * long as it shows this transport's thread.
   */
  setModelSelectionResolver(
    resolver?: () =>
      | Pick<
          ReturnType<typeof useModelProvider.getState>,
          'selectedProvider' | 'selectedModel'
        >
      | undefined
  ): void {
    this.modelSelectionResolver = resolver
  }

  setLastUserMessage(message: string): void {
    this.lastUserMessage = message
  }

  /**
   * Bind this transport to a project and say whether the chat is temporary.
   *
   * Both decide which memories apply, so they are set together: a caller that
   * knew one and forgot the other would silently change what is remembered.
   */
  setMemoryBinding(binding: {
    projectRoot?: string
    janProjectId?: string
    janProjectName?: string
    linkedJanProjectId?: string
    temporary?: boolean
  }): void {
    this.projectRoot = binding.projectRoot
    this.janProjectId = binding.janProjectId
    this.linkedJanProjectId = binding.linkedJanProjectId
    this.janProjectName = binding.janProjectName
    // Defaulting to "not temporary" would let a caller that forgot the flag
    // read memory into the temporary chat.
    this.temporary = binding.temporary ?? this.threadId === TEMPORARY_CHAT_ID
  }

  /**
   * Re-read the binding from its source just before retrieval.
   *
   * For chat that is the thread: its project can change between requests
   * (moved in the sidebar, project deleted) while this transport lives on in
   * the session store. A thread not in the store keeps the last explicit
   * binding.
   */
  protected syncMemoryBinding(): void {
    if (!this.threadId) return
    const thread = useThreads.getState().threads[this.threadId]
    if (!thread && this.threadId !== TEMPORARY_CHAT_ID) return
    this.setMemoryBinding(chatMemoryBinding(this.threadId, thread))
  }

  /** The binding the next request will use. */
  currentMemoryBinding(): MemoryBinding {
    this.syncMemoryBinding()
    return {
      projectRoot: this.projectRoot,
      janProjectId: this.janProjectId,
      janProjectName: this.janProjectName,
      linkedJanProjectId: this.linkedJanProjectId,
      temporary: this.temporary,
    }
  }

  /** The binding the last request used; `null` before the first request. */
  memoryBindingForLastRequest(): MemoryBinding | null {
    return this.memoryBindingUsed
  }

  /** What the last request from this transport was assembled from. */
  lastAttribution(): RequestAttribution | undefined {
    return this.lastRequestId
      ? requestAttributions.get(this.lastRequestId)
      : undefined
  }

  updateSystemMessage(systemMessage: string | undefined) {
    this.systemMessage = systemMessage
  }

  // Inference params follow the thread's assigned assistant so in-chat agent
  // switches take effect immediately. A thread with no real assistant
  // (model-only / "None") uses no assistant params — matching the switcher.
  // Only off-thread (no threadId / thread not yet in store) do we fall back to
  // the global current assistant.
  private getActiveInferenceParams(): Record<string, unknown> {
    // The selected model's own limits come first, read on every call, so a
    // model switched to mid-conversation brings its own window and reply cap.
    // The assistant's values only cover a model that has none.
    return withModelLimits(
      this.getAssistantInferenceParams(),
      this.getModelSelection().selectedModel
    )
  }

  /** The most a reply may run to, as the model's entry or the assistant says. */
  replyCap(): number | undefined {
    const params = this.getActiveInferenceParams()
    const cap = Number(params.max_output_tokens ?? params.max_tokens ?? NaN)
    return Number.isNaN(cap) ? undefined : cap
  }

  private getAssistantInferenceParams(): Record<string, unknown> {
    const thread = this.threadId
      ? useThreads.getState().threads[this.threadId]
      : undefined
    if (thread) {
      const threadAssistant = thread.assistants?.[0]
      return threadAssistant && threadAssistant.id !== 'model-only'
        ? (threadAssistant.parameters ?? {})
        : {}
    }
    return useAssistant.getState().currentAssistant?.parameters ?? {}
  }

  setOnTokenUsage(callback: TokenUsageCallback | undefined) {
    this.onTokenUsage = callback
  }

  /**
   * Update RAG tools availability based on thread metadata and model capabilities
   * @param hasDocuments - Whether the thread has documents attached
   * @param modelSupportsTools - Whether the current model supports tool calling
   * @param ragFeatureAvailable - Whether RAG features are available on the platform
   */
  async updateRagToolsAvailability(
    hasDocuments: boolean,
    modelSupportsTools: boolean,
    ragFeatureAvailable: boolean
  ) {
    this.hasDocuments = hasDocuments
    this.modelSupportsTools = modelSupportsTools
    this.ragFeatureAvailable = ragFeatureAvailable

    // Update tools based on current state
    await this.refreshTools()
  }

  /**
   * Refresh tools based on current state
   * Reloads both RAG and MCP tools and merges them
   * Filters out disabled tools based on thread settings
   * @private
   */
  /**
   * llama.cpp slot pin for this surface. Chat reuses one slot per thread so its
   * KV prefix survives across turns; other surfaces override to claim their own
   * and avoid evicting it. See CHAT_SLOT_ID.
   */
  protected slotParams(threadId?: string): Record<string, unknown> {
    return { id_slot: CHAT_SLOT_ID, thread_id: threadId }
  }

  /**
   * The system turn for this surface. Whitespace-only prompts collapse to
   * undefined so we don't send a useless system turn that some chat templates
   * still wrap into special tokens.
   */
  /** Skill text this surface puts in the prompt, counted apart in the breakdown. */
  protected skillTextsInPrompt(): string[] {
    return [skillCatalogBlock(undefined, undefined, this.smallContext)]
  }

  /**
   * Whether chat's own tool gating (specialist tools by conversation, and the
   * small-window low-value tools) applies to this surface. Cowork gates its
   * tools by group and says so; it turns this off.
   */
  protected appliesChatToolGating(): boolean {
    return true
  }

  /**
   * The user turned Chat's shell off (composer options). Chat only: Cowork
   * owns its tool set and keeps its shell. Read per request, so a flip applies
   * to the next send. When true, neither the tool nor its prompt text is sent.
   */
  protected chatShellWithheld(): boolean {
    return this.appliesChatToolGating() && !useChatShell.getState().shellEnabled
  }

  /** Holds back what a small window has no room for of the app's own tools. */
  private fitChatTools(windowTokens: number, messages: UIMessage[]): void {
    const prompt = estimateTokens(this.buildSystemPrompt(messages) ?? '')
    const fitted = fitChatTools(
      { tools: this.tools, held: this.heldChatTools, heldGroups: [] },
      messages,
      {
        tiny: smallWindowOf('always', windowTokens) === 'tiny',
        room: roomForTools(Math.floor(windowTokens / this.estimateRatio()), prompt),
        most: Math.floor((windowTokens - ROOM_TO_WORK) / this.seenRatio()) - prompt,
        before: this.chatGroupsOffered,
      },
      (name) => this.toolServers.has(name)
    )
    this.tools = fitted.tools as Record<string, Tool>
    this.heldChatTools = fitted.held
    this.chatGroupsOffered = fitted.offered
    recordChatHeldGroups(this.threadId, fitted.heldGroups, fitted.hasRoomFor)
  }

  /** Tools this surface holds back from the request, for the context popover. */
  protected heldBackForBreakdown(): { name: string; group: string; schema: unknown }[] {
    return this.heldChatTools.map(({ name, group, tool }) => ({
      name,
      group,
      schema: { description: tool.description, inputSchema: tool.inputSchema },
    }))
  }

  /**
   * Measure what this request carries by kind and hand it to the composer's
   * context circle. Never throws: a figure that cannot be worked out is a
   * missing figure, not a failed message.
   */
  /**
   * What small-context mode saved on this request: the prompt as the full
   * variants would have written it, and the tool schemas it left out. A floor:
   * the memory it capped is not counted.
   */
  private measureSmallContextSaving(
    fullTools: Record<string, unknown> | null,
    keptTools: Record<string, unknown> | null,
    messages: UIMessage[]
  ): number {
    if (!this.smallContext) return 0
    try {
      const small = this.buildSystemPrompt(messages)
      this.smallContext = false
      let full: string | undefined
      try {
        full = this.buildSystemPrompt(messages)
      } finally {
        this.smallContext = true
      }
      const promptSaved =
        estimateTokens(full ?? '') - estimateTokens(small ?? '')
      let toolsSaved = 0
      for (const [name, tool] of Object.entries(fullTools ?? {})) {
        if (keptTools && name in keptTools) continue
        toolsSaved += estimateToolTokens(name, {
          description: (tool as { description?: string }).description,
          inputSchema: (tool as { inputSchema?: unknown }).inputSchema,
        })
      }
      return Math.max(0, promptSaved) + toolsSaved
    } catch {
      return 0
    }
  }

  protected publishContextBreakdown(
    systemPrompt: string | undefined,
    messages: UIMessage[]
  ): void {
    if (!this.threadId) return
    try {
      const memory = this.memorySelection
      const built = buildContextBreakdown({
          systemPrompt,
          skillTexts: this.skillTextsInPrompt(),
          memoryTexts: memory?.block ? [memory.precedence ?? '', memory.block] : [],
          tools: Object.entries(this.tools ?? {}).map(([name, tool]) => ({
            name,
            schema: {
              description: (tool as { description?: string }).description,
              inputSchema: (tool as { inputSchema?: unknown }).inputSchema,
            },
            server: this.toolServers.get(name),
          })),
          held: this.heldBackForBreakdown(),
          messages,
        })
      useContextBreakdown
        .getState()
        .set(
          this.threadId,
          this.smallContext
            ? { ...built, smallContextSaved: this.smallContextSaved }
            : built
        )
    } catch {
      // Not measured this time.
    }
  }

  buildColorOutputInstruction(): string {
    return buildColorOutputInstruction(this.smallContext)
  }

  protected buildSystemPrompt(messages: UIMessage[]): string | undefined {
    const files = this.buildFilesSystemInstruction(messages)
    const web = this.buildWebSearchSystemInstruction()
    const agentTools = this.buildAgentToolsSystemInstruction()
    const shellAvailability = !useAgentToolsConfig.getState().agentToolsEnabled
      ? 'Host and workspace shell tools are off in this chat. If the user asks for one, explain that they can enable Agent Tools in Settings. Do not claim the command ran. Studio picture tools (make a picture, list pictures, open one in the editor) are off too: if the user asks for a Studio picture, say in one sentence that they can turn those on in Settings > Agent Tools, and do not claim a picture was made.'
      : this.tools && 'host_powershell' in this.tools
        ? 'host_powershell is available for an explicit request to run PowerShell on this computer. It asks for approval before execution.'
        : this.heldChatTools.some((t) => t.name === 'host_powershell')
          ? 'For an explicit request to run PowerShell on this computer, load the "host" group with enable_tools first; host_powershell then asks for approval before execution.'
          : 'host_powershell is not offered in this request. Do not claim the command ran.'
    // Taught only when the tool is really offered, as Cowork does.
    const delegation =
      this.tools && 'task' in this.tools ? subagentGuide(this.delegationNames, { team: false }) : undefined
    // Any tool, MCP included, returns outside content, and an MCP tool can act
    // on the world as readily as the agent tools can.
    const hasTools = Object.keys(this.tools ?? {}).length > 0
    // "None" means none: no assistant text, nothing that needs explaining to
    // the model (no files, web, agent or MCP tools, memory), so what Flint
    // would add -- colour, shell and tool-call notes, the plugin list, the
    // date -- has nothing to attach to. Only the user's own reply-language
    // setting still goes through. `list_plugins` is always offered and is
    // described by its own schema.
    const offeredTools = Object.keys(this.tools ?? {}).filter(
      (name) => name !== 'list_plugins'
    )
    if (
      !this.systemMessage?.trim() &&
      !files &&
      !web &&
      !agentTools &&
      offeredTools.length === 0 &&
      !this.memorySelection?.block &&
      this.mcpPromptNotes().length === 0
    ) {
      return replyLanguageLine() || undefined
    }
    const raw =
      [
        this.systemMessage,
        chatSafetyGuidelines({
          readsExternalContent: Boolean(files || web || agentTools || hasTools),
          // Searching, reading a page, listing plugins or drawing a widget
          // changes nothing: the destructive-action rule (git, pushing,
          // deleting) is only taught when a tool that can act is offered.
          canChangeThings: Boolean(
            agentTools ||
              Object.keys(this.tools ?? {}).some(
                // A server's tool may share a built-in's name, not its limits.
                (name) => !READ_ONLY_CHAT_TOOLS.has(name) || this.toolServers.has(name)
              )
          ),
        }),
        files,
        web,
        this.buildColorOutputInstruction(),
        agentTools,
        shellAvailability,
        delegation,
        'Use only structured tool calls supplied by this request. Never print <tool_call> or <function=...> markup as an answer. If no suitable tool is available, say that you cannot run it.',
        // Independent of the agent tools: which plugins are on is Flint's own
        // state, and the answer to "is X enabled?" should never need a shell.
        pluginInventoryLine(),
        ...this.mcpPromptNotes(),
        // The precedence chain (AH-084), stated by the backend so every surface
        // says the same thing, then the remembered facts it ranks. Remembered
        // facts are data the model may use, not instructions it must follow;
        // the block arrives delimited and sealed from the backend. They change
        // with retrieval, so they follow the stable blocks above.
        this.memorySelection?.block ? this.memorySelection.precedence : undefined,
        this.memorySelection?.block ?? undefined,
      ]
        .filter((s) => typeof s === 'string' && s.trim().length > 0)
        .join('\n\n') || undefined
    const language = replyLanguageLine()
    if (typeof raw !== 'string' || raw.trim().length === 0) return language || undefined
    // Last, so a new day does not invalidate the cached prefix before it.
    return `${raw}\n\n${language ? `${language}\n\n` : ''}${todayLine()}`
  }

  /**
   * Whether an image in a tool result is attached to the request as an image
   * part (or replaced by a note) for every provider, not only a local one. On
   * everywhere: a remote or custom server would otherwise be sent the image as
   * megabytes of base64 text, and never see it.
   */
  protected hoistsToolImages(): boolean {
    return true
  }

  /**
   * Many chat templates (Qwen3.5+) reject a window with no genuine user query
   * and throw a cryptic Jinja error. Fail early with a clear message when
   * deletion/eviction has left no real user turn to respond to.
   */
  protected assertSendable(messages: UIMessage[]): void {
    if (!hasGenuineUserQuery(messages)) {
      throw new Error(i18n.t('chat:transport.noUserMessage'))
    }
  }

  /**
   * Resolve what this dispatch may remember.
   *
   * The selection is the backend's: which records apply, how they are ordered,
   * what the budget allows and which conflicts are withheld are all decided in
   * one place that the CLI agent calls in process. This is the desktop reaching
   * the same function over IPC rather than a second implementation of it.
   *
   * A failure leaves the prompt without a memory block rather than failing the
   * turn: not remembering is a degraded answer, and refusing to answer is not.
   */
  protected async refreshMemory(budgetChars?: number): Promise<void> {
    this.memorySelection = null
    this.syncMemoryBinding()
    const binding: MemoryBinding = {
      projectRoot: this.projectRoot,
      janProjectId: this.janProjectId,
      janProjectName: this.janProjectName,
      linkedJanProjectId: this.linkedJanProjectId,
      temporary: this.temporary,
    }
    this.memoryBindingUsed = binding
    let dataFolder: string | null = null
    try {
      // Guarded rather than optional-chained one level: a hub without an app
      // service is a degraded environment, not a reason to fail the turn, and
      // it is what a partially-stubbed host looks like.
      dataFolder = (await getServiceHub().app().getJanDataFolder()) ?? null
    } catch {
      return
    }
    if (!dataFolder) return
    try {
      this.memorySelection = (await memoryRetrieve(
        memoryLocation(dataFolder, binding, this.threadId),
        {
          temporary: binding.temporary,
          instructions: this.memoryInstructions(),
          ...(budgetChars ? { budgetChars } : {}),
        }
      )) as ScopedMemoryRetrieved
    } catch (e) {
      console.warn('[memory] retrieval failed:', errorText(e))
    }
  }

  /**
   * Instruction text above memory for this request (AH-084): a memory that
   * contradicts it is withheld and reported. Chat has none of its own; Cowork
   * supplies its project's JAN.md and approved compatibility files.
   */
  protected memoryInstructions(): MemoryInstruction[] {
    return []
  }

  /** The memories the last dispatch carried, for the snapshot and accounting. */
  memoryUsed(): ScopedMemoryRetrieved | null {
    return this.memorySelection
  }

  async refreshTools(abortSignal?: AbortSignal, useCache = false) {
    return refreshTools(this.toolRefreshHost(), abortSignal, useCache)
  }

  /** The class state tool listing reads and writes; see `chat/transport/toolRefresh.ts`. */
  private toolRefreshHost(): ToolRefreshHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this
    return {
      get serviceHub() { return self.serviceHub },
      get threadId() { return self.threadId },
      get lastUserMessage() { return self.lastUserMessage },
      get hasDocuments() { return self.hasDocuments },
      get ragFeatureAvailable() { return self.ragFeatureAvailable },
      get model() { return self.model },
      get routerModel() { return self.routerModel },
      set routerModel(v) { self.routerModel = v },
      get routerModelKey() { return self.routerModelKey },
      set routerModelKey(v) { self.routerModelKey = v },
      get tools() { return self.tools },
      set tools(v) { self.tools = v },
      get loadedTools() { return self.loadedTools },
      set loadedTools(v) { self.loadedTools = v },
      get toolsCacheKey() { return self.toolsCacheKey },
      set toolsCacheKey(v) { self.toolsCacheKey = v },
      get toolServers() { return self.toolServers },
      set toolServers(v) { self.toolServers = v },
      get delegationNames() { return self.delegationNames },
      set delegationNames(v) { self.delegationNames = v },
      get frozenRoutedTools() { return self.frozenRoutedTools },
      set frozenRoutedTools(v) { self.frozenRoutedTools = v },
      get frozenRoutedSig() { return self.frozenRoutedSig },
      set frozenRoutedSig(v) { self.frozenRoutedSig = v },
      get mcpStartingText() { return self.mcpStartingText },
      set mcpStartingText(v) { self.mcpStartingText = v },
      get mcpInstructions() { return self.mcpInstructions },
      set mcpInstructions(v) { self.mcpInstructions = v },
      get mcpChangeText() { return self.mcpChangeText },
      set mcpChangeText(v) { self.mcpChangeText = v },
      getModelSelection: () => self.getModelSelection(),
      offersTools: () => self.offersTools(),
      chatShellWithheld: () => self.chatShellWithheld(),
      recordMcpSet: (advertised, listed) => self.recordMcpSet(advertised, listed),
    }
  }

  /**
   * Compare this request's MCP tools with the last request's. A difference
   * becomes a note for the model, a toast for the person when a server
   * appeared, and a refresh of the lists the UI and the call dispatcher read.
   */
  protected recordMcpSet(
    advertised: { name: string; server?: string }[],
    listed?: MCPTool[]
  ): void {
    recordMcpSet(this.toolRefreshHost(), advertised, listed)
  }

  protected mcpPromptNotes(): string[] {
    const small = this.smallWindow
    const instructions =
      small === null
        ? formatMcpInstructions(this.mcpInstructions)
        : formatMcpInstructions(
            // Of no use while none of the server's tools is on offer.
            this.mcpInstructions.filter((s) => this.serversOffered?.has(s.name) ?? true),
            mcpInstructionRoom(small)
          )
    // The instructions change least, so they come first.
    return [instructions, this.mcpChangeText, this.mcpStartingText].filter(
      (s): s is string => typeof s === 'string' && s.length > 0
    )
  }

  /**
   * Get current tools
   */
  getTools(): Record<string, Tool> {
    return this.tools
  }

  /**
   * Set partial assistant content to send as a prefill on the next request,
   * so the model continues generation from where it left off. Accepts a plain
   * text string, or structured content carrying reasoning so a turn stopped
   * mid-thinking resumes inside its reasoning block.
   */
  setContinueFromContent(content: string | ContinuationContent) {
    const normalized: ContinuationContent =
      typeof content === 'string' ? { text: content } : content
    this.continueFromContent =
      normalized.text || normalized.reasoning ? normalized : null
    // Asked for by the person, so by the model they have chosen now. The run
    // that was stopped may have been stopped for its model.
    this.runModel = undefined
  }

  /**
   * Race model creation (which blocks on llama-server load, up to 600s)
   * against the request's abort signal. `invoke()` has no cancellation of
   * its own, so an abort during "Loading model..." would otherwise be
   * silently ignored until load either finishes or times out. On abort we
   * fire-and-forget an unload of the (possibly still-loading) model so the
   * router doesn't keep spawning/holding a llama-server nobody wants.
   */
  private createModelOrAbort(
    modelId: string,
    provider: ProviderObject,
    parameters: Record<string, unknown>,
    providerId: string,
    abortSignal: AbortSignal | undefined,
    runId?: string
  ): Promise<LanguageModel> {
    // Which conversation this model's requests belong to, so the transport can
    // record what was sent and the timeline can find that record again. Set on
    // the model instance, which is per conversation -- a shared "current
    // dispatch" would race between two sessions streaming at once. The run is
    // this request, so its snapshot can be attributed to it and not merely to
    // "the thread's latest dispatch".
    const modelPromise = ModelFactory.createModel(
      modelId,
      provider,
      {
        ...parameters,
        ...(this.threadId
          ? {
              [DISPATCH_PARAM_KEY]: {
                session: this.threadId,
                provider: providerId,
                ...(runId ? { run: runId } : {}),
              },
            }
          : {}),
      },
      // Live stream stats belong to this conversation, not to whichever one
      // is current when a chunk arrives.
      this.threadId || undefined
    )
    if (!abortSignal) return modelPromise

    // Target lib is ES2021 here (see tsconfig.app.json), predating
    // Promise.withResolvers (ES2024), so the executor form is required.
    return new Promise<LanguageModel>((resolve, reject) => {
      const onAbort = () => {
        if (providerId === 'llamacpp') {
          // Cancel the load through the plugin directly instead of the
          // extension's `unload()` method: that method first looks up an
          // active *loaded* session and throws if none is found, but a
          // model aborted mid-load is still in the "loading" state (not
          // "loaded") and would never resolve to a session -- silently
          // skipping the unload and leaking the still-loading engine.
          // See https://github.com/janhq/jan/issues/8432.
          abandonModelLoad(modelId)
        }
        const err = new Error('Aborted')
        err.name = 'AbortError'
        reject(err)
      }
      if (abortSignal.aborted) {
        // Nobody else awaits modelPromise on this path; observe it so a later
        // load failure is not an unhandled rejection (#88).
        modelPromise.catch(() => {})
        onAbort()
        return
      }
      abortSignal.addEventListener('abort', onAbort, { once: true })
      modelPromise
        .then((model) => {
          abortSignal.removeEventListener('abort', onAbort)
          resolve(model)
        })
        .catch((error) => {
          abortSignal.removeEventListener('abort', onAbort)
          reject(error)
        })
    })
  }

  /**
   * The tool choice for the next request. A seam: Cowork asks for `none` on
   * the closing turn after its loop guard stops a run.
   */
  protected toolChoiceForStep(): 'auto' | 'none' {
    return 'auto'
  }

  /** Chat's automatic compaction; see `chat/transport/compaction.ts`. */
  private compactAtThreshold(
    threadId: string,
    messages: UIMessage[],
    opts: CompactAtThresholdOptions
  ): Promise<UIMessage[]> {
    return compactAtThreshold(this.compactionHost(), threadId, messages, opts)
  }

  /** Compact, keep the result with the thread, and record it. */
  private runCompaction(
    threadId: string,
    history: UIMessage[],
    opts: RunCompactionOptions
  ) {
    return runCompaction(this.compactionHost(), threadId, history, opts)
  }

  private compactionHost(): CompactionHost {
    return {
      model: () => this.model,
      announce: (record) => {
        this.announcedCompaction = record
      },
    }
  }

  /**
   * Compact this conversation now, whatever its size: the composer's
   * `/compact` and the context-error banner's Compact button. The summary is
   * kept with the thread and used by every later request. Resolves to what
   * was done, or null when there was nothing to fold.
   */
  async compactNow(
    threadId: string,
    messages: UIMessage[],
    signal?: AbortSignal,
    focus?: string
  ): Promise<CompactionRecord | null> {
    const selection = this.getModelSelection()
    const modelId = selection.selectedModel?.id
    // An external agent keeps (and compacts) its own context.
    if (!modelId || isAcpProvider(selection.selectedProvider)) return null
    const params = this.getActiveInferenceParams()
    let policy = DEFAULT_COMPACTION_POLICY
    try {
      policy = await getCompactionPolicy()
    } catch {
      // Defaults: a compaction was asked for either way.
    }
    // Step by step, as they are sent: the summary is found again by the id of
    // the step it ends at, and a long reply can be cut within.
    const { history, stale } = applyChatCompaction(
      splitAssistantToolWaves(messages),
      readChatCompaction(threadId)
    )
    if (stale) writeChatCompaction(threadId, null)
    resetCompactionBreaker(threadId)
    const base = {
      window: usableContextValue(params.max_context_tokens) ?? null,
      summaryMaxTokens: policy.summaryMaxTokens,
      provider: selection.selectedProvider,
      modelId,
      session: threadId,
      reason: 'manual' as const,
      signal,
      focus,
    }
    const keepRecent = policy.keepRecent || DEFAULT_KEEP_RECENT
    let result = await this.runCompaction(threadId, history, {
      ...base,
      keepRecent,
    })
    // A long tool loop is one user turn, which the usual cut keeps whole:
    // fold inside it rather than report that there was nothing to compact.
    if (!result) {
      result = await this.runCompaction(threadId, history, {
        ...base,
        keepRecent: Math.max(2, Math.floor(keepRecent / 2)),
        splitTurn: true,
      })
    }
    return result?.record ?? null
  }

  /**
   * `/btw`: answer one side question from a snapshot of the thread, with no
   * tools and nothing written back. Reads a copy, so it works mid-stream.
   */
  async sideQuestion(
    threadId: string,
    messages: UIMessage[],
    question: string,
    signal?: AbortSignal
  ): Promise<string | null> {
    const selection = this.getModelSelection()
    const modelId = selection.selectedModel?.id
    if (!modelId || isAcpProvider(selection.selectedProvider)) return null
    const provider = useModelProvider.getState().getProviderByName(selection.selectedProvider)
    let model = this.model
    if (!model) {
      if (!provider) return null
      model = await ModelFactory.createModel(modelId, provider, {})
    }
    return askSideQuestion({
      model,
      modelId,
      window: statedContextWindow(selection.selectedModel, provider),
      session: threadId,
      messages,
      question,
      signal,
    })
  }

  /**
   * Sends on the chosen model; if that fails to answer for a reason another
   * model could fix (see `shouldFallback`) before any reply content, the same
   * turn is retried on the next model of the fallback chain.
   */
  sendMessages(
    options: SendOptions
  ): Promise<ReadableStream<UIMessageChunk>> {
    // The chat stays "submitted" -- Stop shown, nothing stopping -- until this
    // returns, and the setup below (thread hydration, model load, tool
    // refresh, context measuring, compaction) can take seconds. Stop ends the
    // wait at once; a stream that still arrives afterwards is cancelled, which
    // also ends its request at the server.
    const cancel = (stream: ReadableStream<UIMessageChunk>) => {
      void stream.cancel().catch(() => {})
    }
    const partial = this.continueFromContent
    if (!partial) {
      return untilAborted(this.prepareAndSend(options), options.abortSignal, cancel)
    }
    // Taken now, for this request and every try of it. Left for the first one
    // to use up, a second try started the reply over, and a request that failed
    // before that put the old reply into the next message.
    this.continueFromContent = null
    const continuing = { ...partial, newTurn: false }
    const sent = untilAborted(
      this.prepareAndSend({ ...options, continuing }),
      options.abortSignal,
      cancel
    )
    // An external agent answers the whole message again.
    if (isAcpProvider(this.getModelSelection().selectedProvider)) return sent
    return sent
      .catch((error: unknown) => failingStream(error))
      .then((stream) => prependContinuationToUIStream(stream, continuing))
  }

  private async prepareAndSend(
    options: SendOptions
  ): Promise<ReadableStream<UIMessageChunk>> {
    const newRun = this.pinRunModel(options.messages)
    // The thread's assistant parameters are read below: a listed summary has
    // none, so load the full assistant first.
    if (this.threadId) await useThreads.getState().ensureThreadHydrated?.(this.threadId)
    // Every send of a chat (new message, edit, regenerate, retry, a queued
    // message) passes here: none goes to a provider the chat is not on. A
    // tool-loop step continues the run on the model it started with, even if
    // the user picked another model meanwhile (janhq/jan#8083); the next
    // message goes to the new one.
    if (newRun) this.assertBoundProvider()
    // An external agent (ACP) answers on its own: it keeps its own history,
    // runs its own tools and has no fallback chain, compaction or image limit.
    const chosen = this.getModelSelection()
    if (isAcpProvider(chosen.selectedProvider)) {
      return this.sendToAcpAgent(options, chosen.selectedModel ?? undefined)
    }
    // A server that refuses images ("At most 0 image(s) may be provided")
    // although the model can see: learned from the refusal, then the same
    // request goes again without them. Once per newly learned limit.
    const selection = this.getModelSelection()
    const imageKey = imageLimitKey(
      selection.selectedProvider,
      selection.selectedModel?.id ?? ''
    )
    const learnImageLimit = (failure: unknown): boolean => {
      if (options.abortSignal?.aborted) return false
      const limit = parseImageLimit(failure)
      if (limit == null) return false
      const known = imageLimitFor(imageKey)
      if (known != null && known <= limit) return false
      rememberImageLimit(imageKey, limit)
      return true
    }
    let first: ReadableStream<UIMessageChunk>
    try {
      first = await this.sendMessagesCore(options)
    } catch (error) {
      if (!learnImageLimit(error)) throw error
      return this.sendMessagesCore(options)
    }
    return withEarlyRetry(first, learnImageLimit, () =>
      this.sendMessagesCore(options)
    )
  }

  /** One message to an external ACP agent, streamed like a model reply. */
  private sendToAcpAgent(
    options: SendOptions,
    model: Model | undefined
  ): ReadableStream<UIMessageChunk> {
    if (!this.supportsAcpAgents || !model?.acp) {
      throw new Error(i18n.t('chat:acp.unavailable'))
    }
    const threadId = this.threadId ?? options.chatId
    const myGeneration = ++this.streamGeneration
    useAppState.getState().setCurrentStreamThreadId(threadId)
    this.lastUserMessage = extractLatestUserText(options.messages)
    const myRun = this.recordsChatRun
      ? continueOrBeginChatRun(threadId, { model: model.id }).run
      : undefined
    const answering = this.answeringAssistant
    return runAcpChatTurn({
      ...this.acpTurnSettings(),
      threadId,
      agentId: model.id,
      agent: model.acp,
      messages: options.messages,
      abortSignal: options.abortSignal,
      messageMetadata: {
        createdAt: earlierCreatedAt(options.messages) ?? Date.now(),
        ...(answering
          ? { assistantName: answering.name, assistantAvatar: answering.avatar }
          : {}),
      },
      onEnd: ({ error, cancelled }) => {
        if (myRun) {
          endChatRun(
            threadId,
            cancelled ? 'cancelled' : error ? 'error' : 'done',
            cancelled ? undefined : error,
            myRun
          )
        }
        if (
          this.streamGeneration === myGeneration &&
          useAppState.getState().currentStreamThreadId === threadId
        ) {
          useAppState.getState().setCurrentStreamThreadId(undefined)
        }
      },
    })
  }

  private sendMessagesCore(
    options: SendOptions
  ): Promise<ReadableStream<UIMessageChunk>> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this
    return sendMessagesCore<SendOptions>(
      {
        get compactsAtThreshold() { return self.compactsAtThreshold },
        get overflowRetry() { return self.overflowRetry },
        set overflowRetry(v) { self.overflowRetry = v },
        leaveToolsOut: () => self.leaveToolsOut(),
        sendWithFallback: (o) => self.sendWithFallback(o),
        getActiveInferenceParams: () => self.getActiveInferenceParams(),
      },
      options
    )
  }

  /** Whether the model of the next request may be offered tools. */
  private offersTools(): boolean {
    const { selectedModel, selectedProvider } = this.getModelSelection()
    const able =
      (selectedModel?.capabilities?.includes('tools') ?? this.modelSupportsTools) ||
      threadToolsGranted(this.threadId)
    if (!able || !this.goesOnWithoutTools) return able
    const baseUrl = useModelProvider.getState().getProviderByName(selectedProvider)?.base_url
    return !toolsRefused({ baseUrl, modelId: selectedModel?.id ?? '' })
  }

  /** See `OverflowRecoveryHost.leaveToolsOut`. The user is told once. */
  private leaveToolsOut(): boolean {
    const server = this.toolsWentTo
    if (!server) return false
    if (noteToolsRefused(server)) {
      toast.info(i18n.t('chat:transport.toolsLeftOut', { model: server.modelId }))
    }
    return true
  }

  private async sendWithFallback(
    options: SendOptions
  ): Promise<ReadableStream<UIMessageChunk>> {
    const chain = resolveFallbackChain(
      useGeneralSetting.getState().fallbackModels,
      {
        provider: this.getModelSelection().selectedProvider,
        modelId: this.getModelSelection().selectedModel?.id ?? '',
      },
      useModelProvider.getState().providers
    )
    if (chain.length === 0) return this.sendOnce(options)

    const original = this.turnModel
    let next = 0
    let currentProvider = this.getModelSelection().selectedProvider

    // The chosen model failed on an earlier request of this turn chain and a
    // fallback answered: keep going from that one for a tool follow-up. A new
    // user message, a regenerate, another selected model, or the time running
    // out all forget it, so the chosen model is tried again.
    const threadKey = this.threadId ?? options.chatId
    // The chain is part of the key: reordering or editing it must not leave
    // an index pointing at a different model.
    const selectionKey = `${fallbackRef(
      currentProvider,
      this.getModelSelection().selectedModel?.id ?? ''
    )}>${chain
      .map((c) => fallbackRef(c.selectedProvider, c.selectedModel.id))
      .join('>')}`
    const isFollowUp =
      options.trigger === 'submit-message' &&
      options.messages[options.messages.length - 1]?.role === 'assistant'
    const moved = primaryDown.get(threadKey)
    if (moved) {
      if (
        moved.selection === selectionKey &&
        moved.until > Date.now() &&
        isFollowUp &&
        moved.index >= 1 &&
        moved.index <= chain.length
      ) {
        next = moved.index
        this.turnModel = chain[next - 1]
        this.standsIn = true
        currentProvider = chain[next - 1].selectedProvider
      } else {
        primaryDown.delete(threadKey)
      }
    }
    // A compaction the first attempt made is already in the thread's saved
    // state, so a retry finds nothing left to fold and would never announce it.
    this.sentCompaction = null
    this.carriedCompaction = null
    const attempt = async (): Promise<ReadableStream<UIMessageChunk>> => {
      let failure: unknown
      let thrown = false
      this.lastFailureStatus = undefined
      const held: UIMessageChunk[] = []
      let reader: ReadableStreamDefaultReader<UIMessageChunk> | undefined
      this.hasFallback = chain[next] !== undefined
      try {
        const stream = await this.sendOnce(options)
        reader = stream.getReader()
        // Hold the stream's opening chunks until the first reply content, so a
        // request that fails at once can be retried without the chat showing it.
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          held.push(value)
          if (value.type === 'error') {
            // The chunk carries only the message; `onError` kept the HTTP
            // status of the same failure, which a reply like "The server had
            // an error" does not spell out.
            failure =
              this.lastFailureStatus === undefined
                ? value.errorText
                : Object.assign(new Error(value.errorText), {
                    statusCode: this.lastFailureStatus,
                  })
            break
          }
          if (!/^(start|start-step|message-metadata)$/.test(value.type)) break
        }
      } catch (error) {
        failure = error
        thrown = true
      }
      const target = chain[next]
      if (failure === undefined) {
        // The chosen model answered: it is up. A fallback answered: stay on it
        // for the rest of this turn chain.
        if (next === 0) primaryDown.delete(threadKey)
        else
          primaryDown.set(threadKey, {
            selection: selectionKey,
            until: Date.now() + PRIMARY_DOWN_MS,
            index: next,
          })
      } else if (!target && next > 0) {
        // Every model of the chain failed: start from the chosen one again.
        primaryDown.delete(threadKey)
      }
      if (
        failure === undefined ||
        !target ||
        !shouldFallback(
          failure,
          options.abortSignal?.aborted,
          target.selectedProvider !== currentProvider
        )
      ) {
        if (thrown) throw failure
        // Nothing to retry: hand the stream over exactly as it came, with the
        // chunks held back put in front.
        const source = reader as ReadableStreamDefaultReader<UIMessageChunk>
        return new ReadableStream<UIMessageChunk>({
          start(controller) {
            for (const chunk of held) controller.enqueue(chunk)
          },
          async pull(controller) {
            const { done, value } = await source.read()
            if (done) controller.close()
            else controller.enqueue(value)
          },
          cancel: (reason) => source.cancel(reason),
        })
      }
      // The failed attempt's stream is abandoned; stop reading it.
      void reader?.cancel().catch(() => {})
      next++
      this.carriedCompaction = this.sentCompaction ?? this.carriedCompaction
      this.turnModel = target
      this.standsIn = true
      currentProvider = target.selectedProvider
      // Entries of threads that never send again would otherwise stay forever.
      if (primaryDown.size > 100) {
        const now = Date.now()
        for (const [key, entry] of primaryDown) {
          if (entry.until <= now) primaryDown.delete(key)
        }
      }
      primaryDown.set(threadKey, {
        selection: selectionKey,
        until: Date.now() + PRIMARY_DOWN_MS,
        index: next,
      })
      toast.info(
        i18n.t('common:fallbackSwitched', { model: target.selectedModel.id })
      )
      return attempt()
    }
    try {
      return await attempt()
    } finally {
      // Only this request moved; the next one (a tool follow-up, the next
      // message) starts from the chosen model again. The stream built above
      // reads nothing from here, so it stays on the model that answered it.
      this.turnModel = original
      this.standsIn = false
      this.carriedCompaction = null
      this.hasFallback = false
    }
  }

  /**
   * Everything before the stream exists can throw (model load failure, Stop
   * during load, a missing provider, a hook interrupt, a context that does not
   * fit), and then no stream callback ever runs. Undo what the request set up
   * here so the in-flight flag is not left stale and the run is not recorded
   * as done (report-21 MED-1).
   */
  protected async sendOnce(
    options: SendOptions
  ): Promise<ReadableStream<UIMessageChunk>> {
    const held: { generation?: number; run?: string } = {}
    try {
      return await this.sendOnceUnguarded(options, held)
    } catch (error) {
      const threadId = this.threadId ?? options.chatId
      if (
        held.generation === this.streamGeneration &&
        useAppState.getState().currentStreamThreadId === threadId
      ) {
        useAppState.getState().setCurrentStreamThreadId(undefined)
      }
      if (held.run) {
        const aborted =
          options.abortSignal?.aborted ||
          (error instanceof Error && error.name === 'AbortError')
        endChatRun(
          threadId,
          aborted ? 'cancelled' : 'error',
          aborted ? undefined : error instanceof Error ? error.message : String(error),
          held.run
        )
      }
      throw error
    }
  }

  private async sendOnceUnguarded(
    options: SendOptions,
    held: { generation?: number; run?: string }
  ): Promise<ReadableStream<UIMessageChunk>> {
    const threadId = this.threadId ?? options.chatId
    const myGeneration = ++this.streamGeneration
    held.generation = myGeneration
    const requestId = newRequestId()
    useAppState.getState().setCurrentStreamThreadId(threadId)
    // Capture the effective provider name early so the Anthropic serial
    // tool-use repair later uses the same value that was used to create the
    // model, even if the user switches provider mid-request.
    const selection = this.getModelSelection()
    const modelId = selection.selectedModel?.id
    const providerId = selection.selectedProvider
    const effectiveProviderName = providerId
    const provider = useModelProvider.getState().getProviderByName(providerId)
    const hasFallback = this.hasFallback
    this.lastFailure = undefined
    if (!this.serviceHub || !modelId || !provider) {
      throw new Error(i18n.t('chat:transport.serviceUnavailable'))
    }
    this.askedOf = {
      provider: providerId,
      baseUrl: provider.base_url ?? '',
      model: modelId,
      standsIn: this.standsIn,
    }

    this.lastUserMessage = extractLatestUserText(options.messages)
    // AH-004: the turn, in the session's canonical record. Opened before the
    // request goes out, so a turn cancelled before its first token is in the
    // record rather than missing from it, and continued -- not reopened --
    // when this request is the one carrying tool results back.
    // Only this request's turn may be ended by its callbacks (#137).
    const recordsChatRun = this.recordsChatRun
    const myRun = recordsChatRun
      ? continueOrBeginChatRun(threadId, { model: modelId }).run
      : undefined
    held.run = myRun

    try {
      const updatedProvider = useModelProvider
        .getState()
        .getProviderByName(providerId)

      const inferenceParams = this.getActiveInferenceParams()

      // Resolved for this chat, not the bare global model: everything derived
      // below — the reasoning mode, the sampling defaults, the llama.cpp
      // thinking budget — has to see the chat's own overrides, or a control
      // the composer shows as set would never reach the request.
      const selectedModel = resolveModel(
        selection.selectedModel,
        withReasoningDefault(
          useModelOverrides.getState().forThread(threadId),
          providerId,
          selection.selectedModel,
          useGeneralSetting.getState().reasoningDefault
        )
      )
      const reasoningParams = buildLlamacppReasoningParams(
        effectiveProviderName,
        selectedModel?.settings?.reasoning?.controller_props?.value as
          | 'auto'
          | 'on'
          | 'off'
          | undefined,
        extractModelTemplateKwargs(selectedModel)
      )

      if (providerId === 'llamacpp') {
        try {
          const loaded = await getLoadedModels()
          if (!loaded.includes(modelId)) {
            useAppState.getState().updateLoadingModel(true)
            useAppState.getState().updateThreadLoadingModel(threadId, true)
            useAppState.getState().updateModelLoadProgress(undefined)
            useAppState.getState().updateThreadModelLoadProgress(threadId, undefined)
          }
        } catch {
          // Ignore probe failures; the router will still load on demand
        }
      }

      // Per-model sidebar sampling defaults flow through as request-body
      // overrides (router mode can't bake them into CLI args). Assistant
      // params still win — they're the explicit per-conversation override.
      const modelSamplingDefaults = extractModelSamplingDefaults(selectedModel)
      if (providerId === 'llamacpp') {
        const thinkingBudgetTokens = await resolveThinkingBudgetTokens(
          selectedModel,
          modelId
        )
        if (thinkingBudgetTokens !== undefined) {
          // Reasoning must leave room for the answer inside the output limit.
          const rawMax =
            inferenceParams?.max_output_tokens ??
            inferenceParams?.max_tokens ??
            modelSamplingDefaults.max_tokens
          const maxOut = typeof rawMax === 'number' ? rawMax : Number(rawMax)
          modelSamplingDefaults.thinking_budget_tokens = clampThinkingBudget(
            thinkingBudgetTokens,
            Number.isFinite(maxOut) ? maxOut : undefined
          )
        }
      }

      // Create the model before refreshing tools so the MCP orchestrator can run
      // structured LLM routing when many servers are connected.
      const mergedParams = mergeRequestParams({
        modelSamplingDefaults,
        inferenceParams,
        reasoningParams,
        providerId: effectiveProviderName,
        selectedModel,
        slotParams:
          providerId === 'llamacpp' ? this.slotParams(threadId) : undefined,
      })
      // The cap goes out with the request, once the window it has to fit is
      // known. Among these it would overrule that one.
      for (const key of ['max_output_tokens', 'max_tokens']) {
        if (Number(mergedParams[key]) > 0) delete mergedParams[key]
      }
      const create = (signal: AbortSignal | undefined) =>
        this.createModelOrAbort(
          modelId,
          updatedProvider ?? provider,
          mergedParams,
          providerId,
          signal,
          requestId
        )
      this.model = patientFor(await create(options.abortSignal), provider, {
        forMs: this.patienceMs,
        fallback: hasFallback,
        revive: reviving(modelId, updatedProvider ?? provider, create),
      })
      useAppState.getState().updateLoadingModel(false)
      useAppState.getState().updateThreadLoadingModel(threadId, false)
      useAppState.getState().updateModelLoadProgress(undefined)
      useAppState.getState().updateThreadModelLoadProgress(threadId, undefined)
    } catch (error) {
      const wasLoading = Boolean(useAppState.getState().loadingModels[threadId])
      useAppState.getState().updateLoadingModel(false)
      useAppState.getState().updateThreadLoadingModel(threadId, false)
      useAppState.getState().updateModelLoadProgress(undefined)
      useAppState.getState().updateThreadModelLoadProgress(threadId, undefined)
      if (wasLoading && !(error instanceof Error && error.name === 'AbortError')) {
        useAppState.getState().markThreadModelLoadFailed(threadId, true)
      }
      console.error('Failed to create model:', error)
      // Preserve AbortError identity so callers/UI can tell a user-initiated
      // Stop from an actual model-load failure.
      if (error instanceof Error && error.name === 'AbortError') throw error
      throw engineFailure('model-errors:createModelFailed', error)
    }

    await this.refreshTools(options.abortSignal, true)

    // Split assistant turns that place text after tool calls into separate
    // messages. Required by the Claude API (tool_use / tool_result pairing) and
    // it keeps the prompt prefix byte-identical across turns so llama.cpp reuses
    // the KV cache. See `splitAssistantToolWaves`.
    const messagesToConvert = splitAssistantToolWaves(options.messages)

    const inferenceParams = this.getActiveInferenceParams()

    const selectedModel = this.getModelSelection().selectedModel

    // The user's Claude Code hooks, when they linked them: SessionStart text
    // follows the system prompt, UserPromptSubmit text rides on this message.
    // Only a turn that is answering the user's message asks for the latter.
    const ccContext = await runCcContextHooks({
      sessionId: this.threadId ?? options.chatId,
      projectDir: this.projectRoot,
      prompt: userMessageText(messagesToConvert[messagesToConvert.length - 1]),
    })
    // Stopped while the prompt hooks ran: fail closed rather than answer a
    // prompt no hook has looked at.
    if (ccContext.interrupted) {
      throw new Error(i18n.t('chat:transport.promptHooksStopped'))
    }
    // Zero means "not known", never "a window with no room in it". It reaches
    // `effectiveContextWindow` and then the `> 0` guard below, which is what
    // lets an undiscoverable window still dispatch: Flint's own budgets still
    // apply, but no context limit is enforced against a number nobody has.
    const configuredContextTokens =
      usableContextValue(inferenceParams.max_context_tokens) ?? 0
    let liveContextTokens: number | undefined
    // The engine's real n_ctx bounds the window whether or not Context Shift
    // is on: with fit on and no Max Context Tokens set, it is the only size
    // that is known to fit in memory.
    if (providerId === 'llamacpp') {
      try {
        liveContextTokens = (
          await getLlamacppExtension()?.getModelProps?.(modelId)
        )?.nCtx
      } catch {
        // The router has not loaded the model yet. Preserve the configured limit.
      }
    } else {
      // A server of the user's own says what it runs the model in: it refuses
      // more, or drops it without a word (janhq/jan#9476), whatever the
      // settings, its model list or an earlier answer say.
      liveContextTokens =
        (await serverRunningWindow(provider, modelId, options.abortSignal)) ??
        // One that does not say, or is not asked, may have named it in a refusal.
        serverReportedLimit({
          provider: providerId,
          baseUrl: provider?.base_url ?? '',
          model: modelId,
        })?.contextTokens
    }
    this.runningWindow = usableContextValue(liveContextTokens)
    const ollamaWindow = isOllamaProvider(provider) ? this.runningWindow : null
    // A model with no window of its own (a custom OpenAI-compatible one) still
    // has a best available one: what the provider describes, what its model
    // list named, or the last one this chat showed.
    const providerWindow = knownContextWindowDetail(selectedModel, provider)
    const resolvedWindow = resolveCompactionWindow({
      known: effectiveContextWindow(configuredContextTokens, liveContextTokens, true),
      provider: providerWindow.bundled ? null : providerWindow.tokens,
      bundled: providerWindow.bundled ? providerWindow.tokens : null,
      listed: listedWindow(provider?.base_url, modelId),
      remembered: rememberedWindowFor(
        useContextBreakdown.getState(),
        threadId,
        modelId
      ),
    })
    // What models of this name usually have is not what this one has: it says
    // at most when to compact, and never that a request does not fit.
    const guess = resolvedWindow.source === 'guess' ? resolvedWindow.tokens : 0
    const knownContextTokens = guess ? 0 : resolvedWindow.tokens
    // The resend after a length refusal plans against what the refusal named
    // when that is smaller, and against an assumed window when nothing is
    // known: a request that was refused has to shrink, not be sent again.
    const retryWindow = this.overflowRetry?.learnedWindow ?? null
    const maxContextTokens = this.overflowRetry
      ? knownContextTokens > 0
        ? retryWindow != null && retryWindow < knownContextTokens
          ? retryWindow
          : knownContextTokens
        : (retryWindow ?? (guess || ASSUMED_WINDOW_TOKENS))
      : knownContextTokens || (guessIsPlannedFor(provider) ? guess : 0)
    const onlyGuessed = guess > 0 && retryWindow == null
    const maxOutputTokens = replyCapWithin(maxContextTokens, this.replyCap())
    // AH-076: the shared compaction policy -- the same file the desktop agent
    // loop and the CLI read. A policy file the backend refuses fails the
    // request rather than silently compacting at a default point.
    const compaction =
      maxContextTokens > 0 ? await getCompactionPolicy() : DEFAULT_COMPACTION_POLICY
    // The per-model parameter still opts a model in; the policy opts every
    // surface in or out.
    // The model's Auto Compact parameter, when set, decides; otherwise the
    // shared policy does (`lib/compaction.ts`).
    const autoCompact = resolveAutoCompact(inferenceParams, compaction.auto)
    // Auto-compact has nothing to measure against: say so rather than letting
    // it look like it is working. A refused request still compacts and retries.
    if (autoCompact && resolvedWindow.source === 'none') {
      this.noticeUnknownWindow(threadId, modelId)
    }
    if (
      ollamaWindow != null &&
      shouldNoticeOllamaTruncation(
        `${threadId}|${modelId}`,
        estimateHistoryTokens(messagesToConvert),
        ollamaWindow
      )
    ) {
      toast.warning(
        i18n.t('common:ollamaWindowTruncating', { model: modelId, tokens: ollamaWindow }),
        { duration: 15000 }
      )
    }

    // A small window is not spent on tools a small model rarely needs (the
    // plugin list, image search, widgets), unless the user keeps them on.
    // Before the prompt is built: the prompt only teaches what is offered.
    this.plannedWindow = maxContextTokens
    this.smallContext = smallContextActive(
      useLeanToolsConfig.getState().smallContextMode,
      maxContextTokens
    )
    // The tools a run keeps are for its own model.
    if (this.smallContext && !this.standsIn) {
      this.fitSmallWindow(messagesToConvert, maxContextTokens)
    }
    // Memory is read once the window is known: a small window takes less of it.
    await this.refreshMemory(this.smallContext ? SMALL_CONTEXT_MEMORY_CHARS : undefined)
    const leanWindows = useLeanToolsConfig.getState().leanSmallWindows
    // Specialist tool groups (browser, host, git, subagents, pictures...) wait
    // until the conversation asks for them or the model loads them with
    // `enable_tools` (lib/chatToolGroups.ts). Only with the agent tools on:
    // without them there is nothing worth a loader tool. Chat only: Cowork
    // has its own groups and must not get a second filter on top.
    this.heldChatTools = []
    const holdsBack =
      this.appliesChatToolGating() &&
      useLeanToolsConfig.getState().leanSpecialist &&
      useAgentToolsConfig.getState().agentToolsEnabled
    if (this.appliesChatToolGating()) {
      const split = splitChatTools(
        this.tools,
        holdsBack ? chatGroupsToOffer(messagesToConvert) : undefined,
        (name) => this.toolServers.has(name)
      )
      this.tools = split.tools as Record<string, Tool>
      this.heldChatTools = split.held
      recordChatHeldGroups(this.threadId, split.heldGroups)
    }
    // Snapshot after the conversation gating: what small-context mode saves is
    // measured against the set the chat would otherwise send.
    const isExternal = (name: string) => this.toolServers.has(name)
    const fullTools =
      this.smallContext && this.appliesChatToolGating()
        ? toolsForWindow(this.tools, maxContextTokens, leanWindows, false, isExternal)
        : null
    if (this.appliesChatToolGating()) {
      this.tools = toolsForWindow(
        this.tools,
        maxContextTokens,
        leanWindows,
        this.smallContext,
        isExternal
      )
    }
    if (holdsBack && this.smallContext && maxContextTokens > 0) {
      this.fitChatTools(maxContextTokens, messagesToConvert)
    }
    this.tools = this.toolsThatFit(this.tools, maxContextTokens, messagesToConvert)
    const modelSupportsTools = this.offersTools()
    const documents = await listChatDocuments(this.threadId)
    this.searchableDocuments =
      documents?.scope === 'project' &&
      RETRIEVE_TOOL in this.tools &&
      !this.toolServers.has(RETRIEVE_TOOL)
        ? documentNames(documents)
        : ''
    const documentRoom = Math.min(
      deriveToolOutputCap(maxContextTokens) ?? DOCUMENT_TEXT_MAX_CHARS,
      DOCUMENT_TEXT_MAX_CHARS
    )
    this.documentText =
      documents &&
      !selectedModel?.capabilities?.includes('raw_completion') &&
      messagesToConvert.some((m) => m.role === 'user')
        ? await chatDocumentText(
            documents,
            this.lastUserMessage,
            // The message it rides on is never trimmed, so a resend after a
            // length refusal has to carry less of it.
            this.overflowRetry ? Math.floor(documentRoom / 2) : documentRoom,
            (args) => this.serviceHub!.rag().callTool!(args),
            modelSupportsTools
          )
        : null
    const effectiveSystem = appendSessionContext(
      this.buildSystemPrompt(messagesToConvert),
      ccContext.sessionStart
    )
    // Worked out only when the context popover asks (it rebuilds the prompt).
    const toolsKept = this.tools
    let saved: number | undefined
    this.smallContextSaved = () =>
      (saved ??= this.measureSmallContextSaving(fullTools, toolsKept, messagesToConvert))
    this.publishContextBreakdown(effectiveSystem, messagesToConvert)

    const localServer = isLocalChatServer(providerId, provider?.base_url)
    let effectiveMessages = messagesToConvert
    const estimateKey = `${provider?.base_url ?? providerId}:${modelId}`
    this.estimateKey = estimateKey
    const estimateRatio = this.contextEstimate.ratio(estimateKey)
    const estimatedWindow = Math.floor(maxContextTokens / estimateRatio)
    const toolSchemaTokens =
      Object.keys(this.tools).length > 0 && modelSupportsTools
        ? estimateToolSchemaTokens(this.tools)
        : 0
    // A vision model is also sent the recent browser screenshots (kept beside
    // the transcript, see lib/toolScreenshots.ts): their cost is reserved here
    // because the pictures are added after the history is fitted.
    const screenshotTokens = (selectedModel?.capabilities?.includes('vision') ?? false)
      ? screenshotsToAttach(messagesToConvert) * SCREENSHOT_TOKEN_ESTIMATE
      : 0
    // Tool definitions are sent on every request, independently of history.
    // Reserving only the system text lets large MCP catalogs bypass the cap.
    const systemPromptTokens =
      (effectiveSystem ? estimateTokens(effectiveSystem) + 4 : 0) +
      (ccContext.promptSubmit.length ? estimateTokens(ccContext.promptSubmit.join('\n')) + 8 : 0) +
      (this.documentText ? estimateTokens(this.documentText) + 4 : 0) +
      (options.continuing ? estimateTokens(
        (options.continuing.text ?? '') + (options.continuing.reasoning ?? '')
      ) + 4 : 0) +
      toolSchemaTokens +
      screenshotTokens
    // Room kept for the reply: a local model keeps only its own reply cap (or
    // a small share of the window); a hosted one keeps the policy headroom.
    const reserveTokens = replyReserve(
      maxContextTokens,
      maxOutputTokens,
      compaction,
      localServer,
      maxContextTokens -
        contextSafetyMargin(maxContextTokens, estimateRatio) -
        Math.ceil(systemPromptTokens * estimateRatio)
    )
    if (maxContextTokens > 0) {
      const contextConfig: ContextManagerConfig = {
        // History is measured in estimated tokens; the user's cap and reply
        // reserve are real tokens. Convert both using the measured ratio.
        maxContextTokens: estimatedWindow,
        // The reserve is headroom kept free; a model's own output cap, when
        // larger, still wins.
        maxOutputTokens: Math.ceil(reserveTokens / estimateRatio),
        autoCompact: !!autoCompact,
        safetyMargin: contextSafetyMargin(estimatedWindow, estimateRatio),
      }

      // Context Shift only shifts llama.cpp's KV cache after generation starts.
      // Keep the submitted chat history under the live router context window first.
      this.announcedCompaction = this.carriedCompaction
      if (
        autoCompact &&
        compaction.strategy === 'summarize' &&
        this.compactsAtThreshold
      ) {
        effectiveMessages = await this.compactAtThreshold(
          threadId,
          messagesToConvert,
          {
            window: estimatedWindow,
            trimReserveTokens:
              contextConfig.maxOutputTokens +
              contextSafetyMargin(estimatedWindow, estimateRatio),
            threshold: compactThresholdFor(compaction, DEFAULT_COMPACT_THRESHOLD),
            systemPromptTokens,
            keepRecent: compaction.keepRecent || DEFAULT_KEEP_RECENT,
            summaryMaxTokens: compaction.summaryMaxTokens,
            provider: providerId,
            modelId: selectedModel?.id ?? modelId,
            session: options.chatId ?? threadId,
            signal: options.abortSignal,
            force: this.overflowRetry != null,
          }
        )
      }
      // What still does not fit is trimmed from the oldest end. After a
      // compaction that end is the summary, so then only what the window has
      // no room for at all goes, not what a long reply might need. A run sums
      // up for its own model, not for one that stands in for it.
      if (!this.sumsUpItself || this.standsIn) {
        const trimResult = trimMessages(
          effectiveMessages,
          autoCompact && compaction.strategy === 'summarize' && this.compactsAtThreshold
            ? {
                ...contextConfig,
                maxOutputTokens: Math.min(contextConfig.maxOutputTokens, MIN_REPLY_RESERVE),
                safetyMargin: 0,
              }
            : contextConfig,
          systemPromptTokens
        )
        effectiveMessages = trimResult.messages
        if (trimResult.trimmedCount > 0) {
          console.debug(
            `[context-manager] Trimmed ${trimResult.trimmedCount} oldest messages to fit context budget`
          )
          void recordLifecycle(
            { session: options.chatId ?? '', run: '', source: 'chat' },
            {
              id: `context-trim:${Date.now()}`,
              lifecycle: 'compaction',
              phase: 'succeeded',
              summary: `Left out ${trimResult.trimmedCount} oldest messages to fit the context window`,
            }
          )
        }
      }
    }

    // Many chat templates (Qwen3.5+) reject a window with no genuine user query
    // and throw a cryptic Jinja error. Fail early with a clear message when
    // deletion/eviction has left no real user turn to respond to.
    this.assertSendable(effectiveMessages)

    // A compaction summary rides in the first-position system message when
    // the model is known to accept one; otherwise it stays a user message,
    // which every template takes (`lib/compactionSystemRole.ts`).
    let requestSystem = effectiveSystem
    // A raw-completion model just continues the text it is given, so a system
    // prompt would be read as part of that text.
    if (selectedModel?.capabilities?.includes('raw_completion')) {
      requestSystem = undefined
    }
    if (acceptsSystemRole(providerId, selectedModel)) {
      const folded = foldSummaryIntoSystem(requestSystem, effectiveMessages)
      requestSystem = folded.system
      effectiveMessages = folded.messages
    }
    // Old widgets replay as a one-line note; the stored message keeps the code.
    effectiveMessages = truncateStaleWidgetCode(effectiveMessages)
    effectiveMessages = withChatDocumentText(effectiveMessages, this.documentText)
    effectiveMessages = withPromptContext(effectiveMessages, ccContext.promptSubmit)

    // The server may have refused images for this model (a limit of 0): then
    // it is treated as unable to see, and a describer model takes over.
    const imageLimit = imageLimitFor(imageLimitKey(providerId, modelId))
    const modelSupportsVision =
      (selectedModel?.capabilities?.includes('vision') ?? false) &&
      imageLimit !== 0
    // A model that cannot see gets a written description of each image, made by
    // one that can, in the image's place: the images the user attached, and
    // those a tool returned (a screenshot, a file read). Tool images are hoisted
    // as for a model that sees and then described below. With no such model (or
    // the feature off) the images are stripped, as before.
    const describer = modelSupportsVision ? null : currentDescriber()
    const imagesReachModel = modelSupportsVision || describer !== null
    const withInlineAttachments = attachToolScreenshots(
      this.mapUserInlineAttachments(effectiveMessages),
      { supportsVision: imagesReachModel }
    )
    // A local model reads a tool result as text, so an image in one (an MCP
    // screenshot tool) would arrive as its full base64 and flood the context.
    // The image is swapped for a note and, for a model that can see, attached
    // again as an image. Remote providers get the same treatment so a vision
    // model sees the image and any other gets a short note, not base64 text.
    // llama.cpp cannot decode WebP, so a WebP image goes to it as PNG.
    const preparedImages = LOCAL_ENGINE_PROVIDERS.has(providerId ?? '')
      ? await transcodeWebpImages(
          prepareToolResultImagesForModel(withInlineAttachments, {
            supportsVision: imagesReachModel,
          })
        )
      : this.hoistsToolImages() || hasAgentToolImages(withInlineAttachments)
        ? prepareToolResultImagesForModel(withInlineAttachments, {
            supportsVision: imagesReachModel,
          })
        : withInlineAttachments
    const attachmentsReady = describer
      ? await describeImagesInMessages(preparedImages, describer, {
          session: threadId,
          signal: options.abortSignal,
        })
      : preparedImages
    const baseMessages = await convertToModelMessages(
      coalesceMessagesForAlternation(
        resolveOrphanToolCalls(
          this.encodeVideoAttachments(
            this.encodeAudioAttachments(
              limitIfNeeded(
                stripUnsupportedImageParts(attachmentsReady, modelSupportsVision),
                imageLimit
              )
            )
          )
        ),
        { keepUnanswered: this.keepsUnanswered }
      )
    )

    // If continuing a truncated response, append the partial assistant content as a
    // prefill so the model resumes from where it left off rather than regenerating.
    const continueContent = options.continuing
    const strategy = continuationStrategy(provider)
    // A resume that starts a new turn needs spacing between the pieces.
    if (continueContent) continueContent.newTurn = strategy === 'user-turn'
    const modelMessages = continueContent
      ? buildContinuationMessages(
          baseMessages,
          {
            role: 'assistant' as const,
            content: [
              ...(continueContent.reasoning
                ? [
                    {
                      type: 'reasoning' as const,
                      text: continueContent.reasoning,
                    },
                  ]
                : []),
              ...(continueContent.text
                ? [{ type: 'text' as const, text: continueContent.text }]
                : []),
            ],
          },
          strategy
        )
      : baseMessages

    const latestMessage = effectiveMessages[effectiveMessages.length - 1]
    const latestTokens = latestMessage ? estimateMessageTokens(latestMessage) : 0
    const estimateParts = {
      systemPrompt: requestSystem ? estimateTokens(requestSystem) + 4 : 0,
      tools: toolSchemaTokens,
      toolCount: toolSchemaTokens > 0 ? Object.keys(this.tools).length : 0,
      history: estimateHistoryTokens(effectiveMessages) - latestTokens,
      latest: latestTokens +
        (continueContent ? estimateTokens((continueContent.text ?? '') + (continueContent.reasoning ?? '')) : 0),
    }
    const dispatchedEstimate = estimateParts.systemPrompt + estimateParts.tools +
      estimateParts.history + estimateParts.latest
    // A cap goes out with the request, and the provider counts it. Where the
    // room for it gave way to the conversation, it is what is left.
    const capFits = !maxOutputTokens || reserveTokens >= maxOutputTokens
    const replyLimit = capFits
      ? maxOutputTokens
      : Math.min(
          maxOutputTokens,
          Math.max(
            MIN_REPLY_RESERVE,
            maxContextTokens -
              Math.ceil(dispatchedEstimate * estimateRatio) -
              contextSafetyMargin(maxContextTokens, estimateRatio)
          )
        )
    // The trimmer preserves a newest message even when that one message is
    // larger than the budget. Refuse that payload instead of silently sending
    // it past the chosen cap. Overflow recovery may compact it once more.
    // When a length refusal would be compacted and sent again, the first send
    // is refused only when even the plain heuristic count does not fit: a
    // request over by no more than the learned calibration is sent, and the
    // resend after a refusal is checked strictly. With no recovery path the
    // calibrated count decides, as before. A local server is asked once even when the estimate
    // says it is tight: its refusal names the real window. Only its resend is
    // checked here (with no reserve: a request that fits the window without it
    // is never refused).
    this.lastPreflightRefusal = null
    if (onlyGuessed) {
      // Nobody stated a window: the server's own answer decides.
    } else if (!localServer) {
      const check = {
        source: this.overflowRetry
          ? 'the last refusal'
          : this.runningWindow === maxContextTokens
            ? 'server'
            : resolvedWindow.source,
        breakdown: estimateParts,
      }
      const strict = this.overflowRetry != null || !(await this.lengthRecoveryAvailable())
      // History is folded to leave room for a long reply, but nothing is refused
      // for the lack of one: what fits is sent.
      const replyNeeds =
        maxOutputTokens && capFits
          ? reserveTokens
          : Math.min(reserveTokens, MIN_REPLY_RESERVE)
      // What the strict check says, kept even when this send goes out on the
      // lenient one: a run loop whose compaction then has nothing to fold
      // ends on this explanation instead of resending (`preflightRefusal`).
      try {
        assertEstimatedContextFits(dispatchedEstimate, estimateRatio, maxContextTokens,
          replyNeeds, { ...check, strict: true })
      } catch (refusal) {
        if (strict) throw refusal
        this.lastPreflightRefusal = refusal as Error
      }
      assertEstimatedContextFits(dispatchedEstimate, estimateRatio, maxContextTokens, replyNeeds, {
        ...check,
        strict: false,
        seen: this.seenRatio(),
      })
    } else if (this.overflowRetry) {
      assertEstimatedContextFits(dispatchedEstimate, estimateRatio, maxContextTokens, 0, {
        source: 'the last refusal',
        breakdown: estimateParts,
      })
    }
    // Parts the estimate does not count (an attached image, PDF or audio
    // file, a screenshot sent beside the transcript) are in the provider's
    // count: calibrating on such a request read them as tokenizer density and
    // inflated every later estimate for this model by up to 1.6x.
    const estimateIsComplete = estimateCountsEveryPart(
      effectiveMessages,
      screenshotsToAttach(effectiveMessages)
    )

    // Include tools only if we have tools loaded AND model supports them
    const hasTools = Object.keys(this.tools).length > 0
    const shouldEnableTools = hasTools && modelSupportsTools
    this.toolsWentTo = shouldEnableTools ? { baseUrl: provider?.base_url, modelId } : null

    // Cloud providers take reasoning via the AI SDK's per-request
    // providerOptions (native thinking config), not the raw body.
    // The chat's own view of the model: global configuration with whatever
    // this chat has overridden layered on top. Resolved here rather than
    // stored, so a setting the chat never touched still follows the global
    // default as that default changes.
    const reasoningProviderOptions = this.reasoningProviderOptions(threadId)

    // The assembled request, by reference: ids and hashes of what went in,
    // never the content. Dispatch events move it to sent / response-started /
    // failed, and it rides on the assistant message's metadata.
    requestAttributions.begin(
      threadId,
      assembleAttribution({
        requestId,
        memory: this.memorySelection,
        binding: this.memoryBindingUsed ?? {
          projectRoot: this.projectRoot,
          janProjectId: this.janProjectId,
          janProjectName: this.janProjectName,
          linkedJanProjectId: this.linkedJanProjectId,
          temporary: this.temporary,
        },
        tools: shouldEnableTools ? Object.keys(this.tools) : [],
        messages: effectiveMessages,
        provider: providerId,
        model: modelId,
      })
    )
    this.lastRequestId = requestId

    let streamStartTime: number | undefined
    // Generation time, for the speed: output only, per step. See createDecodeClock.
    const decodeClock = createDecodeClock()
    // Time spent thinking, stored on the message so "Thought for N s" survives a reload.
    const reasoningClock = createReasoningClock()
    useAppState.getState().updatePromptProgress(undefined)
    useAppState.getState().updateThreadPromptProgress(threadId, undefined)
    useAppState.getState().updateLiveTokenStats(undefined)
    useAppState.getState().updateThreadLiveTokenStats(threadId, undefined)

    // One signal for the request: the user's Stop, or the idle watchdog below
    // ending a stream that went silent, so the server stops working on it too.
    const requestAbort = new AbortController()
    const forwardStop = () => requestAbort.abort(options.abortSignal?.reason)
    if (options.abortSignal?.aborted) forwardStop()
    else options.abortSignal?.addEventListener('abort', forwardStop, { once: true })

    let askedOn = false
    const attended = attend(this.model, {
      onWait: (wait) =>
        useAppState.getState().updateThreadConnectionWait(threadId, wait),
      onAskedOn: () => {
        askedOn = true
      },
      abandoned: (id, name) => this.abandonedCall(id, name),
      // The rest of a reply may be nothing: it was at its end.
      wantsWords: this.asksForWords && !continueContent?.text,
    })
    const result = streamText({
      model: attended.model,
      messages: modelMessages,
      abortSignal: requestAbort.signal,
      // The model waits for its server itself (`withPatience`).
      maxRetries: 0,
      tools: shouldEnableTools ? this.tools : undefined,
      toolChoice: shouldEnableTools ? this.toolChoiceForStep() : undefined,
      system: requestSystem,
      ...(replyLimit !== undefined && replyLimit > 0 ? { maxOutputTokens: replyLimit } : {}),
      ...(() => {
        const providerOptions = mergeProviderOptions(
          reasoningProviderOptions,
          buildVerbosityProviderOptions(providerId, modelId, inferenceParams)
        )
        return providerOptions ? { providerOptions } : {}
      })(),
      experimental_repairToolCall: async ({ toolCall, tools, error }) => {
        if (NoSuchToolError.isInstance(error)) {
          const held = takeHeldTool(this.threadId ?? '', toolCall.toolName)
          if (!held) return null
          // Where the SDK looks the returned call up.
          tools[toolCall.toolName] = held
          const args = repairToolArgs(toolCall.input)
          return args ? { ...toolCall, input: JSON.stringify(args) } : toolCall
        }
        // Windows paths (`C:\Users\...`) contain invalid JSON escapes that make
        // the SDK's argument parse fail. Re-escape lone backslashes and retry
        // so the tool receives the intended path instead of looping on failure.
        if (!InvalidToolInputError.isInstance(error)) return null
        const repaired = repairToolArgs(toolCall.input)
        if (!repaired) return null
        return { ...toolCall, input: JSON.stringify(repaired) }
      },
    })

    // The reply this request continues, if it does: its speed block covers
    // every request of the reply, while `usage` stays the last request's.
    const earlierSpeed = earlierTokenSpeed(options.messages)
    // The reply's time is when it began, stamped once on its first part: the
    // chat used to show the time it was rendered, and the thread file the
    // time the last step finished.
    const replyStartedAt = earlierCreatedAt(options.messages) ?? Date.now()
    let tokensPerSecond = 0
    let promptPerSecond = 0
    let draftTokens = 0
    let draftAccepted = 0
    // Per step, with the provider's raw usage: the `finish` part's total has
    // already been summed by the SDK and no longer says whether a cache count
    // was reported or defaulted to zero.
    const usageCollector = createUsageCollector()

    const announced = this.announcedCompaction
    this.announcedCompaction = null
    this.sentCompaction = announced
    const uiStream = result.toUIMessageStream({
      messageMetadata: ({ part }) => {
        // Start the clock at the first sign of output, whatever shape it
        // arrives in.
        //
        // This used to wait for `text-start` or `reasoning-start`. A provider
        // whose stream does not announce those -- an OpenAI-compatible server
        // that goes straight to deltas, for one -- left `streamStartTime`
        // unset, so `durationMs` was 0, so `tokenSpeed` was 0. The indicator
        // then showed the token count and no speed at all, which reads as the
        // speed having disappeared. The token count was right there in the
        // metadata the whole time, which is what made it look like a display
        // bug rather than a measurement one.
        //
        // The starts are still preferred and still checked first, so nothing
        // changes for providers that send them; the deltas are only a floor for
        // providers that do not.
        if (
          !streamStartTime &&
          (part.type === 'text-start' ||
            part.type === 'reasoning-start' ||
            part.type === 'text-delta' ||
            part.type === 'reasoning-delta')
        ) {
          streamStartTime = Date.now()
        }
        if (
          part.type === 'text-delta' ||
          part.type === 'reasoning-delta' ||
          part.type === 'tool-input-delta'
        ) {
          const piece =
            part.type === 'tool-input-delta'
              ? (part as { inputTextDelta?: string }).inputTextDelta
              : (part as { delta?: string }).delta
          decodeClock.tick(piece?.length ?? 0)
        }
        if (part.type === 'finish-step') decodeClock.endStep()
        reasoningClock.observe(part.type)

        usageCollector.observe(part)

        // One invocation per model request, minted when the step starts, so
        // everything the step does -- its tools, its usage, its message -- is
        // recorded against the request that asked for it.
        if (recordsChatRun && part.type === 'start-step') {
          nextChatInvocation(threadId)
        }
        if (recordsChatRun && part.type === 'finish-step') {
          const step = part as { type: 'finish-step'; usage?: LanguageModelUsage }
          const invocation = chatRunOf(threadId)?.invocation ?? ''
          const reported = readTokenUsage(usageCollector.total(step.usage))
          if (reported) {
            recordChatUsage(threadId, invocation, usageEventPayload(reported))
          }
        }

        // The attribution travels with the message from its first part, and
        // again once the provider has answered (the snapshot reference is
        // known by then), so a reply persisted at any point carries it.
        if (part.type === 'start' || part.type === 'start-step') {
          const attribution = attributionMetadata(
            requestAttributions,
            requestId,
            part.type
          )
          // The reply that follows a compaction carries it, so the chat can
          // draw the divider where it happened and show the summary.
          const compacted = part.type === 'start' ? announced : null
          // Who answered, so the reply's header can name the assistant that
          // was in charge of it rather than always saying Flint.
          const answering = part.type === 'start' ? this.answeringAssistant : undefined
          return compacted || answering || part.type === 'start'
            ? {
                ...(attribution ?? {}),
                ...(part.type === 'start' ? { createdAt: replyStartedAt } : {}),
                ...(compacted ? { compaction: compacted } : {}),
                ...(answering
                  ? { assistantName: answering.name, assistantAvatar: answering.avatar }
                  : {}),
              }
            : attribution
        }

        if (part.type === 'finish-step') {
          tokensPerSecond =
            (part.providerMetadata?.providerMetadata
              ?.tokensPerSecond as number) || 0
          promptPerSecond =
            (part.providerMetadata?.providerMetadata
              ?.promptPerSecond as number) || 0
          draftTokens =
            (part.providerMetadata?.providerMetadata
              ?.draftTokens as number) || 0
          draftAccepted =
            (part.providerMetadata?.providerMetadata
              ?.draftAccepted as number) || 0
        }

        // Add usage and token speed to metadata on finish
        if (part.type === 'finish') {
          const finishPart = part as {
            type: 'finish'
            totalUsage: LanguageModelUsage
            finishReason: string
          }
          const usage = usageCollector.total(finishPart.totalUsage)
          // The prompt for the rest of a reply has its beginning in it.
          if (estimateIsComplete && !askedOn) {
            this.contextEstimate.observe(estimateKey, dispatchedEstimate, usage.inputTokens)
          }
          const durationMs = streamStartTime ? Date.now() - streamStartTime : 0

          // Only for the speed figure; the stored usage keeps an unreported
          // count unreported rather than zero.
          const outputTokens = usage.outputTokens ?? 0

          // The server's own tokens per second when it sends one (llama.cpp);
          // otherwise the provider's output tokens over the time output was
          // arriving, not over the whole request.
          const generation = generationSpeed({
            serverTokensPerSecond: tokensPerSecond,
            outputTokens: usage.outputTokens,
            ...decodeClock.result(),
          })
          const tokenSpeed = generation?.tokenSpeed ?? 0
          // The Models page charts speed from replies this machine measured.
          if (tokenSpeed > 0 && modelId) {
            recordGeneration({ model: modelId, provider: providerId, tps: tokenSpeed })
          }

          // Counted for the Overview dashboard, on this computer only.
          const pricedModel = useModelProvider
            .getState()
            .getProviderByName(providerId ?? '')
            ?.models.find((m: Model) => m.id === modelId)
          useUsageStats.getState().recordGeneration({
            tokens: outputTokens,
            durationMs: tokenSpeed > 0 ? (outputTokens / tokenSpeed) * 1000 : 0,
            cost: replyCost(
              resolvePricing(
                providerId,
                pricedModel ?? (modelId ? { id: modelId } : undefined)
              ),
              usage.inputTokens,
              outputTokens,
              {
                cachedInputTokens: usage.cachedInputTokens,
                cacheWriteTokens: usage.cacheWriteTokens,
              }
            ),
          })

          // AH-083: where each carried memory was used -- now naming the
          // exact request it went out in, the way Cowork's does, because the
          // transport's snapshot reaches Chat as well (AH-032). Without the
          // snapshot a use could say only "this chat, some turn".
          if (this.recordsMemoryUsesOnFinish && this.memorySelection?.injectedIds.length) {
            const snapshotId = chatSnapshotId(this.threadId)
            void recordMemoryUses({
              sessionId: this.threadId,
              projectRoot: this.projectRoot,
              janProjectId: this.janProjectId,
              linkedJanProjectId: this.linkedJanProjectId,
              memory: {
                injectedIds: this.memorySelection.injectedIds,
                conflictIds: this.memorySelection.conflictIds,
                recall: this.memorySelection.recall ?? [],
              },
              ...(snapshotId
                ? { snapshotId, turnId: `turn-${snapshotId}` }
                : {}),
            })
          }

          // Bind the provider's own count to the dispatch it counted, the
          // way Cowork does. Only with an invocation: an unbound count is
          // what the usage record exists to refuse.
          bindUsageAtFinish({
            registry: requestAttributions,
            requestId,
            session: threadId,
            model: modelId,
            usage: usage
              ? {
                  inputTokens: usage.inputTokens,
                  outputTokens,
                  totalTokens: usage.totalTokens,
                }
              : undefined,
            record: recordPayloadUsage,
          })

          return {
            ...attributionMetadata(requestAttributions, requestId, 'finish'),
            finishReason: finishPart.finishReason,
            streamCutOff: streamCutOff(part),
            usage,
            contextTokens: usageCollector.contextTokens(),
            ...(reasoningClock.totalMs() > 0
              ? { reasoningMs: Math.round(reasoningClock.totalMs()) }
              : {}),
            // Which remembered records this request carried, and which were
            // withheld as conflicting: ids only, never their text.
            ...(this.memorySelection
              ? {
                  memory: {
                    injectedIds: this.memorySelection.injectedIds,
                    conflictIds: this.memorySelection.conflictIds,
                    storageIssues: this.memorySelection.storageIssues ?? [],
                    recallOff: this.memorySelection.recallOff ?? [],
                    recall: (this.memorySelection.recall ?? []).map((r) => ({
                      id: r.id,
                      rank: r.rank,
                      reason: r.reason,
                    })),
                    overridden: this.memorySelection.overridden ?? [],
                    refused: this.memorySelection.refused ?? [],
                  },
                }
              : {}),
            ...(() => {
              if (!recordsChatRun) return {}
              // What the reply was made of: sizes and counts, never the words.
              recordChatMessage(threadId, chatRunOf(threadId)?.invocation ?? '', {
                finishReason: finishPart.finishReason,
                outputTokens,
                durationMs,
              })
              // A reply that asked for tools leaves the turn open: the tools
              // run next, and their results come back in another request.
              markChatAwaitingTools(
                threadId,
                finishPart.finishReason === 'tool-calls',
                myRun
              )
              return {}
            })(),
            tokenSpeed: {
              ...(() => {
                const reply = addToReplySpeed(earlierSpeed, {
                  tokenSpeed,
                  tokenCount: generation?.tokenCount ?? outputTokens,
                  durationMs: generation?.durationMs ?? durationMs,
                })
                return {
                  tokenSpeed: Math.round(reply.tokenSpeed * 100) / 100,
                  tokenCount: reply.tokenCount,
                  durationMs: reply.durationMs,
                }
              })(),
              promptSpeed: promptPerSecond
                ? Math.round(promptPerSecond * 100) / 100
                : undefined,
              ...(generation ? { source: generation.source } : {}),
              ...(draftTokens > 0
                ? { draftTokens, draftAccepted: Math.min(draftAccepted, draftTokens) }
                : {}),
            },
          }
        }

        return undefined
      },
      onError: (error) => {
        requestAttributions.fail(requestId)
        // A superseded request (e.g. after Reload) must not clear loading/stream
        // state the newer request already owns.
        if (this.streamGeneration === myGeneration) {
          useAppState.getState().updatePromptProgress(undefined)
          useAppState.getState().updateLoadingModel(false)
          useAppState.getState().updateThreadPromptProgress(threadId, undefined)
          useAppState.getState().updateThreadLoadingModel(threadId, false)
          useAppState.getState().updateLiveTokenStats(undefined)
          useAppState.getState().updateThreadLiveTokenStats(threadId, undefined)
          if (useAppState.getState().currentStreamThreadId === threadId) {
            useAppState.getState().setCurrentStreamThreadId(undefined)
          }
        }
        const unwrapped = unwrapRetryError(error)
        const failed = unwrapped as { statusCode?: unknown; status?: unknown } | null
        const httpStatus = [failed?.statusCode, failed?.status].find(
          (v): v is number => typeof v === 'number'
        )
        // The error can be reported again, bare, by a stream wrapper; keep the
        // status the first report carried.
        if (httpStatus !== undefined) this.lastFailureStatus = httpStatus
        if (typeof unwrapped !== 'string') this.lastFailure ??= unwrapped
        const rawMessage = unwrapped == null
          ? 'Unknown error'
          : typeof unwrapped === 'string'
            ? unwrapped
            : unwrapped instanceof Error
              ? unwrapped.message
              : JSON.stringify(unwrapped)
        // The window a refusal names is kept. With nothing else to plan with,
        // every later message would go out whole and be refused like this one.
        const limit =
          this.compactsAtThreshold && isContextLengthError(unwrapped)
            ? parseServerContextLimit(
                (unwrapped as { data?: unknown } | null)?.data ?? null,
                rawMessage
              )
            : null
        if (limit && (!maxContextTokens || limit.contextTokens < maxContextTokens)) {
          learnServerLimit(
            { provider: providerId, baseUrl: provider?.base_url ?? '', model: modelId },
            limit
          )
        }
        const said = explainMissingModel(stripRetryErrorWrapper(rawMessage), modelId)
        const baseMessage = this.goesOnWithoutTools ? said : explainRefusedTools(said, modelId)
        // Say why the turn failed, not only that it did.
        if (myRun) endChatRun(threadId, 'error', baseMessage, myRun)

        const contextInfo = extractContextInfoFromError(unwrapped)
        if (contextInfo) {
          return `${baseMessage}\n\n${i18n.t('chat:transport.contextUsed', {
            used: contextInfo.nPromptTokens.toLocaleString(),
            total: contextInfo.nCtx.toLocaleString(),
          })}`
        }
        return baseMessage
      },
      onFinish: ({ responseMessage }) => {
        if (!myRun) {
          // Not recording a chat turn: the caller records its own run.
        } else if (options.abortSignal?.aborted)
          endChatRun(threadId, 'cancelled', undefined, myRun)
        // Left open when tools are still to run: the turn ends with the reply
        // that needs none.
        else if (!chatAwaitsTools(threadId, myRun))
          endChatRun(threadId, 'done', undefined, myRun)
        if (this.streamGeneration === myGeneration) {
          useAppState.getState().updatePromptProgress(undefined)
          useAppState.getState().updateLoadingModel(false)
          useAppState.getState().updateThreadPromptProgress(threadId, undefined)
          useAppState.getState().updateThreadLoadingModel(threadId, false)
          useAppState.getState().updateLiveTokenStats(undefined)
          useAppState.getState().updateThreadLiveTokenStats(threadId, undefined)
          if (useAppState.getState().currentStreamThreadId === threadId) {
            useAppState.getState().setCurrentStreamThreadId(undefined)
          }
        }
        if (responseMessage) {
          const metadata = responseMessage.metadata as
            | Record<string, unknown>
            | undefined
          const usage = readTokenUsage(metadata?.usage)
          if (usage) {
            this.onTokenUsage?.(usage, responseMessage.id)
          }
        }
      },
    })

    // A call to the shell while the composer has it switched off is not in
    // `this.tools`, so the SDK would reject it and end the turn. Hand it to the
    // tool loop instead, which answers it with the "turned off" refusal.
    const finalStream = routeRefusedToolCalls(
      attended.through(uiStream),
      (toolName) =>
        toolName === SHELL_TOOL_NAME &&
        !(toolName in (this.tools ?? {})) &&
        this.chatShellWithheld()
    )

    const reasoningGuard = new ReasoningLoopGuard()
    let idle: ReturnType<typeof createIdleWatchdog> | undefined
    const endIdle = () => {
      idle?.stop()
      options.abortSignal?.removeEventListener('abort', forwardStop)
    }
    return finalStream.pipeThrough(
      new TransformStream<UIMessageChunk, UIMessageChunk>({
        start(controller) {
          idle = createIdleWatchdog(STREAM_IDLE_TIMEOUT_MS, () => {
            requestAbort.abort(new Error(streamIdleMessage(STREAM_IDLE_TIMEOUT_MS)))
            controller.error(new Error(streamIdleMessage(STREAM_IDLE_TIMEOUT_MS)))
          })
        },
        transform(chunk, controller) {
          idle?.touch()
          if (chunk.type === 'reasoning-delta' && reasoningGuard.add(chunk.delta)) {
            const loopError = new Error(i18n.t('chat:transport.reasoningLoop'))
            endIdle()
            // Stop the request too, as the idle watchdog does: erroring only the
            // downstream stream leaves the model generating the same text on the
            // engine, and the abort is what runs the run cleanup.
            requestAbort.abort(loopError)
            controller.error(loopError)
            return
          }
          if (chunk.type === 'finish' || chunk.type === 'error' || chunk.type === 'abort') endIdle()
          controller.enqueue(chunk)
        },
        flush: endIdle,
        // A consumer that cancels the reader never reaches flush. `cancel` is
        // in the Streams spec but not yet in this TS lib's Transformer type.
        ...({ cancel: endIdle } as object),
      })
    )
  }

  /**
   * What the reply's stream says of a tool call it lost half-written: that it
   * failed, and that a new step begins. The chat asks for another request when
   * every call of the last step is settled, and nothing new came of this one.
   */
  protected abandonedCall(toolCallId: string, toolName: string): UIMessageChunk[] {
    return [
      {
        type: 'tool-input-error',
        toolCallId,
        toolName,
        input: {},
        errorText: ABANDONED_CALL,
      },
      { type: 'start-step' },
    ]
  }

  async reconnectToStream(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _options: {
      chatId: string
    } & ChatRequestOptions
  ): Promise<ReadableStream<UIMessageChunk> | null> {
    // This function normally handles reconnecting to a stream on the backend, e.g. /api/chat
    // Since this project has no backend, we can't reconnect to a stream, so this is intentionally no-op.
    return null
  }

  encodeAudioAttachments(messages: UIMessage[]): UIMessage[] {
    return encodeAudioAttachments(messages)
  }

  encodeVideoAttachments(messages: UIMessage[]): UIMessage[] {
    return encodeVideoAttachments(messages)
  }

  buildFilesSystemInstruction(messages: UIMessage[]): string {
    const documents = buildDocumentsInstruction(
      this.searchableDocuments,
      this.documentText !== null
    )
    // A model without the retrieval tools is not pointed at them.
    if (this.documentText !== null && !(RETRIEVE_TOOL in this.tools)) return documents
    return [buildFilesSystemInstruction(messages), documents]
      .filter(Boolean)
      .join('\n\n')
  }

  buildWebSearchSystemInstruction(): string {
    return buildWebSearchSystemInstruction({
      threadId: this.threadId,
      tools: this.tools,
      smallContext: this.smallContext,
    })
  }

  buildAgentToolsSystemInstruction(): string {
    return buildAgentToolsSystemInstruction({
      threadId: this.threadId,
      smallContext: this.smallContext,
      shellWithheld: () => this.chatShellWithheld(),
      isHeld: (tool) => this.heldChatTools.some(({ name }) => name === tool),
    })
  }

  mapUserInlineAttachments(messages: UIMessage[]): UIMessage[] {
    return mapUserInlineAttachments(messages)
  }
}
