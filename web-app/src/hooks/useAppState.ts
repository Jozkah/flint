import { create } from 'zustand'
import { ThreadMessage } from '@janhq/core'
import { MCPTool } from '@/types/completion'
import type { Waiting } from '@/lib/model/patientModel'

export type PromptProgress = {
  cache: number
  processed: number
  time_ms: number
  total: number
}

export type LiveTokenStats = {
  promptTokens: number
  completionTokens: number
  tokensPerSecond: number | null
  promptPerSecond: number | null
  /** The engine's `cache_n`, when it reported one. Never defaulted to 0. */
  cachedPromptTokens?: number
}

export type ModelLoadProgress = {
  modelId: string
  value: number
  stage?: string
  stages?: string[]
}

type AppErrorMessage = {
  message?: string
  title?: string
  subtitle: string
}

type AppState = {
  streamingContent?: ThreadMessage
  loadingModel?: boolean
  tools: MCPTool[]
  ragToolNames: Set<string>
  mcpToolNames: Set<string>
  serverStatus: 'running' | 'stopped' | 'pending'
  abortControllers: Record<string, AbortController>
  showOutOfContextDialog?: boolean
  errorMessage?: AppErrorMessage
  promptProgress?: PromptProgress
  liveTokenStats?: LiveTokenStats
  modelLoadProgress?: ModelLoadProgress
  activeModels: string[]
  /** True once the engine's loaded-model list has been read at least once. */
  activeModelsSynced: boolean
  cancelToolCall?: () => void

  streamingContents: Record<string, ThreadMessage>
  loadingModels: Record<string, boolean>
  /** Threads whose last model load failed, with when; cleared on the next load. */
  modelLoadFailures: Record<string, number>
  promptProgresses: Record<string, PromptProgress>
  /** Conversations, Cowork's too, whose model server is being waited for. */
  connectionWaits: Record<string, Waiting>
  liveTokenStatsByThread: Record<string, LiveTokenStats>
  modelLoadProgressByThread: Record<string, ModelLoadProgress>
  cancelToolCalls: Record<string, () => void>
  errorMessages: Record<string, AppErrorMessage>
  busyThreads: Record<string, boolean>
  embeddingThreads: Record<string, boolean>
  currentStreamThreadId?: string
  oomError?: string
  backendError?: string

  setOomError: (line: string | undefined) => void
  setBackendError: (line: string | undefined) => void

  setServerStatus: (value: 'running' | 'stopped' | 'pending') => void
  updateStreamingContent: (content: ThreadMessage | undefined) => void
  updateLoadingModel: (loading: boolean) => void
  updateTools: (tools: MCPTool[]) => void
  updateRagToolNames: (names: string[]) => void
  updateMcpToolNames: (names: string[]) => void
  setAbortController: (threadId: string, controller: AbortController) => void
  /** Drop a thread's controller, only if it is still `controller`. */
  clearAbortController: (threadId: string, controller: AbortController) => void
  clearAppState: () => void
  setOutOfContextDialog: (show: boolean) => void
  setCancelToolCall: (cancel: (() => void) | undefined) => void
  setErrorMessage: (error: AppErrorMessage | undefined) => void
  updatePromptProgress: (progress: PromptProgress | undefined) => void
  updateLiveTokenStats: (stats: LiveTokenStats | undefined) => void
  updateModelLoadProgress: (progress: ModelLoadProgress | undefined) => void
  setActiveModels: (models: string[]) => void
  markActiveModelsSynced: () => void
  removeActiveModel: (modelId: string) => void

  updateThreadStreamingContent: (
    threadId: string,
    content: ThreadMessage | undefined
  ) => void
  updateThreadLoadingModel: (threadId: string, loading: boolean) => void
  markThreadModelLoadFailed: (threadId: string, failed: boolean) => void
  updateThreadPromptProgress: (
    threadId: string,
    progress: PromptProgress | undefined
  ) => void
  updateThreadConnectionWait: (threadId: string, wait: Waiting | null) => void
  updateThreadLiveTokenStats: (
    threadId: string,
    stats: LiveTokenStats | undefined
  ) => void
  updateThreadModelLoadProgress: (
    threadId: string,
    progress: ModelLoadProgress | undefined
  ) => void
  setThreadCancelToolCall: (
    threadId: string,
    cancel: (() => void) | undefined
  ) => void
  setThreadErrorMessage: (
    threadId: string,
    error: AppErrorMessage | undefined
  ) => void
  clearThreadState: (threadId: string) => void
  setCurrentStreamThreadId: (threadId: string | undefined) => void
  setThreadBusy: (threadId: string, busy: boolean) => void
  setThreadEmbedding: (threadId: string, embedding: boolean) => void
}

export const useAppState = create<AppState>()((set) => ({
  streamingContent: undefined,
  loadingModel: false,
  tools: [],
  ragToolNames: new Set<string>(),
  mcpToolNames: new Set<string>(),
  serverStatus: 'stopped',
  abortControllers: {},
  promptProgress: undefined,
  cancelToolCall: undefined,
  activeModels: [],
  activeModelsSynced: false,
  streamingContents: {},
  loadingModels: {},
  modelLoadFailures: {},
  promptProgresses: {},
  connectionWaits: {},
  liveTokenStatsByThread: {},
  modelLoadProgressByThread: {},
  cancelToolCalls: {},
  errorMessages: {},
  busyThreads: {},
  embeddingThreads: {},
  currentStreamThreadId: undefined,
  setCurrentStreamThreadId: (threadId) => set({ currentStreamThreadId: threadId }),
  setOomError: (line) => set({ oomError: line }),
  setBackendError: (line) => set({ backendError: line }),
  setThreadBusy: (threadId, busy) =>
    set((state) => {
      const next = { ...state.busyThreads }
      if (busy) next[threadId] = true
      else delete next[threadId]
      return { busyThreads: next }
    }),
  setThreadEmbedding: (threadId, embedding) =>
    set((state) => {
      const next = { ...state.embeddingThreads }
      if (embedding) next[threadId] = true
      else delete next[threadId]
      return { embeddingThreads: next }
    }),
  updateStreamingContent: (content: ThreadMessage | undefined) => {
    set(() => ({
      streamingContent: content
        ? {
            ...content,
            created_at: content.created_at || Date.now(),
          }
        : undefined,
    }))
  },
  updateLoadingModel: (loading) => {
    set({ loadingModel: loading })
  },
  updateTools: (tools) => {
    set({ tools })
  },
  updateRagToolNames: (names) => {
    set({ ragToolNames: new Set(names) })
  },
  updateMcpToolNames: (names) => {
    set({ mcpToolNames: new Set(names) })
  },
  setServerStatus: (value) => set({ serverStatus: value }),
  setAbortController: (threadId, controller) => {
    set((state) => ({
      abortControllers: {
        ...state.abortControllers,
        [threadId]: controller,
      },
    }))
  },
  clearAbortController: (threadId, controller) => {
    set((state) => {
      if (state.abortControllers[threadId] !== controller) return state
      const next = { ...state.abortControllers }
      delete next[threadId]
      return { abortControllers: next }
    })
  },
  clearAppState: () =>
    set({
      streamingContent: undefined,
      abortControllers: {},
      cancelToolCall: undefined,
      errorMessage: undefined,
      showOutOfContextDialog: false,
    }),
  setOutOfContextDialog: (show) => {
    set(() => ({
      showOutOfContextDialog: show,
    }))
  },
  setCancelToolCall: (cancel) => {
    set(() => ({
      cancelToolCall: cancel,
    }))
  },
  setErrorMessage: (error) => {
    set(() => ({
      errorMessage: error,
    }))
  },
  updatePromptProgress: (progress) => {
    set(() => ({
      promptProgress: progress,
    }))
  },
  updateLiveTokenStats: (stats) => {
    set(() => ({
      liveTokenStats: stats,
    }))
  },
  updateModelLoadProgress: (progress) => {
    set(() => ({
      modelLoadProgress: progress,
    }))
  },
  setActiveModels: (models: string[]) => {
    set(() => ({
      activeModels: models,
    }))
  },
  markActiveModelsSynced: () => {
    set(() => ({ activeModelsSynced: true }))
  },
  removeActiveModel: (modelId: string) => {
    set((state) => ({
      activeModels: state.activeModels.filter((id) => id !== modelId),
    }))
  },

  updateThreadStreamingContent: (threadId, content) =>
    set((state) => {
      const next = { ...state.streamingContents }
      if (content) {
        next[threadId] = {
          ...content,
          created_at: content.created_at || Date.now(),
        }
      } else {
        delete next[threadId]
      }
      return { streamingContents: next }
    }),
  updateThreadLoadingModel: (threadId, loading) =>
    set((state) => {
      const next = { ...state.loadingModels }
      if (loading) next[threadId] = true
      else delete next[threadId]
      if (loading && threadId in state.modelLoadFailures) {
        const failures = { ...state.modelLoadFailures }
        delete failures[threadId]
        return { loadingModels: next, modelLoadFailures: failures }
      }
      return { loadingModels: next }
    }),
  markThreadModelLoadFailed: (threadId, failed) =>
    set((state) => {
      const next = { ...state.modelLoadFailures }
      if (failed) next[threadId] = Date.now()
      else delete next[threadId]
      return { modelLoadFailures: next }
    }),
  updateThreadConnectionWait: (threadId, wait) =>
    set((state) => {
      if (!wait && !(threadId in state.connectionWaits)) return state
      const next = { ...state.connectionWaits }
      if (wait) next[threadId] = wait
      else delete next[threadId]
      return { connectionWaits: next }
    }),
  updateThreadPromptProgress: (threadId, progress) =>
    set((state) => {
      const next = { ...state.promptProgresses }
      if (progress) next[threadId] = progress
      else delete next[threadId]
      return { promptProgresses: next }
    }),
  updateThreadLiveTokenStats: (threadId, stats) =>
    set((state) => {
      const next = { ...state.liveTokenStatsByThread }
      if (stats) next[threadId] = stats
      else delete next[threadId]
      return { liveTokenStatsByThread: next }
    }),
  updateThreadModelLoadProgress: (threadId, progress) =>
    set((state) => {
      const next = { ...state.modelLoadProgressByThread }
      if (progress) next[threadId] = progress
      else delete next[threadId]
      return { modelLoadProgressByThread: next }
    }),
  setThreadCancelToolCall: (threadId, cancel) =>
    set((state) => {
      const next = { ...state.cancelToolCalls }
      if (cancel) next[threadId] = cancel
      else delete next[threadId]
      return { cancelToolCalls: next }
    }),
  setThreadErrorMessage: (threadId, error) =>
    set((state) => {
      const next = { ...state.errorMessages }
      if (error) next[threadId] = error
      else delete next[threadId]
      return { errorMessages: next }
    }),
  clearThreadState: (threadId) =>
    set((state) => {
      const streamingContents = { ...state.streamingContents }
      const loadingModels = { ...state.loadingModels }
      const promptProgresses = { ...state.promptProgresses }
      const connectionWaits = { ...state.connectionWaits }
      const liveTokenStatsByThread = { ...state.liveTokenStatsByThread }
      const modelLoadProgressByThread = { ...state.modelLoadProgressByThread }
      const cancelToolCalls = { ...state.cancelToolCalls }
      const errorMessages = { ...state.errorMessages }
      const busyThreads = { ...state.busyThreads }
      const embeddingThreads = { ...state.embeddingThreads }
      const modelLoadFailures = { ...state.modelLoadFailures }
      delete modelLoadFailures[threadId]
      const abortControllers = { ...state.abortControllers }
      delete abortControllers[threadId]
      delete streamingContents[threadId]
      delete loadingModels[threadId]
      delete promptProgresses[threadId]
      delete connectionWaits[threadId]
      delete liveTokenStatsByThread[threadId]
      delete modelLoadProgressByThread[threadId]
      delete cancelToolCalls[threadId]
      delete errorMessages[threadId]
      delete busyThreads[threadId]
      delete embeddingThreads[threadId]
      return {
        streamingContents,
        loadingModels,
        promptProgresses,
        connectionWaits,
        liveTokenStatsByThread,
        modelLoadProgressByThread,
        cancelToolCalls,
        errorMessages,
        busyThreads,
        embeddingThreads,
        modelLoadFailures,
        abortControllers,
      }
    }),
}))

export const useIsThreadActive = (threadId: string | undefined) =>
  useAppState((state) =>
    threadId
      ? threadId in state.streamingContents ||
        threadId in state.loadingModels ||
        threadId in state.cancelToolCalls ||
        threadId in state.busyThreads
      : false
  )
