import { useEffect, useMemo, useRef, useState } from 'react'
import { ThreadMessage } from '@janhq/core'
import { parseContextOverflow } from '@/utils/error'
import {
  CONTEXT_FIELDS,
  readCapabilityField,
  usableContextValue,
} from '@/lib/modelCapabilities'
import {
  getLocalPropsExtension,
  type LlamacppModelProps,
} from '@/lib/llamacppRouterProps'
import {
  fetchServerWindow,
  resolveServerWindowHeaders,
  serverWindowHeaders,
} from '@/lib/serverWindow'
import { fetchOllamaWindow, isOllamaProvider } from '@/lib/ollamaWindow'
import { listedWindow } from '@/lib/listedWindows'
import { useContextBreakdown } from './useContextBreakdown'
import { useModelProvider } from './useModelProvider'
import { useAppState } from './useAppState'
import { useThreads } from './useThreads'
import { useAssistant } from './useAssistant'
import { modelContextWindow } from '@/lib/modelLimits'
import { cappedContextWindow } from '@/lib/contextEstimate'
import { serverReportedLimit } from '@/lib/contextLimitRecovery'
import { estimateTokens, inlineFilesText } from '@/lib/context-manager'
import { fixedPromptTokens } from '@/lib/contextBreakdown'
import {
  finalizeTokenUsage,
  readContextTokens,
  readTokenUsage,
  type TokenUsage,
} from '@/lib/tokenUsage'

export type ModelProps = LlamacppModelProps

export interface TokenCountData {
  tokenCount: number
  inputTokens?: number
  outputTokens?: number
  /**
   * The breakdown behind the counter's popover: input, the cached and
   * uncached parts of it, cache writes, output and total — each only when the
   * provider reported it.
   */
  usage?: TokenUsage
  maxTokens?: number
  percentage?: number
  isNearLimit: boolean
  loading: boolean
  modelProps?: ModelProps
  modelDisplayName?: string
  fitEnabled: boolean
  configuredCtxLen?: number
  modalities?: { vision: boolean; audio: boolean }
  error?: string
  isOverflow?: boolean
}

/** The usage a message or session carries. See `lib/tokenUsage.ts`. */
export type UsageMeta = TokenUsage

/**
 * Usage for a surface that keeps no `ThreadMessage`s.
 *
 * Cowork stores its transcript as its own turns, so there is nothing to scan
 * for `metadata.usage`. It reports the same two facts directly rather than
 * synthesising thread messages to carry them.
 */
export interface TokenUsageSource {
  threadId?: string
  usage?: UsageMeta
  /** Last failed request, when it never produced usage metadata. */
  contextError?: string
  /** Every request in this session, added up (see `summarizeUsage`). */
  session?: UsageMeta
  /**
   * Whether the model is loading for this surface's own thread.
   *
   * A surface that keeps its load state outside `useAppState` reports it here:
   * Cowork mirrors loads in `useCoworkRun` under the session id, so the
   * thread-keyed slots the hook reads on its own never see them. Without it the
   * launched context window is never refetched for a Cowork session.
   */
  loadingModel?: boolean
  /** Generation speed of the latest reply and the session's average. */
  speed?: { last?: number; average?: number }
  /**
   * The model this surface talks to, when it is not the global picker's: a
   * Cowork session or a chat with its own model. Without it a remote session
   * model was measured against the global (local) model's window (C-006).
   */
  selection?: Pick<
    ReturnType<typeof useModelProvider.getState>,
    'selectedProvider' | 'selectedModel'
  >
}

// The token-usage popup normally reflects the last *successful* turn. When a
// request overflows, that turn is never recorded, so the popup would keep
// showing a comfortable percentage next to an "out of context" error. Parse
// the failing request's counts out of the stamped contextError so the popup
// reflects the request that actually overflowed.
const getActiveContextOverflow = (messages: ThreadMessage[]) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const ctx = (messages[i].metadata as { contextError?: unknown } | undefined)
      ?.contextError
    if (typeof ctx === 'string' && ctx.length > 0) return parseContextOverflow(ctx)
  }
  return null
}

// Read through `readTokenUsage`, so a message saved before cache accounting
// existed comes back with its cache fields absent — "not reported" — rather
// than zero.
const getLatestServerUsage = (messages: ThreadMessage[]): UsageMeta => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const usage = readTokenUsage(
      (messages[i].metadata as { usage?: unknown } | undefined)?.usage
    )
    if (usage && typeof usage.totalTokens === 'number' && usage.totalTokens > 0)
      return usage
  }
  return {}
}

// What the latest measured turn occupies in the window: its last request, not
// the sum of a tool loop's steps (janhq/jan#9468). Older messages fall back to
// their usage total.
const getLatestContextTokens = (messages: ThreadMessage[]): number | undefined => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const ctx = readContextTokens(messages[i].metadata)
    if (ctx !== undefined && ctx > 0) return ctx
  }
  return undefined
}

/**
 * Tokens in the messages after the last one the provider measured: a message
 * sent and then stopped (or refused before it was sent) never gets a usage
 * record, and the card kept showing the figure from before it. Counted with
 * the pre-flight check's own estimator, inline attachments included; with
 * nothing measured at all, `fixedTokens` (the system prompt and tool schemas
 * the last request carried) is added, as that request also counted them.
 */
export const estimateUnmeasuredTokens = (
  messages: ThreadMessage[],
  fixedTokens = 0
): number => {
  let last = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const usage = readTokenUsage(
      (messages[i].metadata as { usage?: unknown } | undefined)?.usage
    )
    if (usage && typeof usage.totalTokens === 'number' && usage.totalTokens > 0) {
      last = i
      break
    }
  }
  const texts: string[] = []
  for (let i = last + 1; i < messages.length; i++) {
    for (const part of messages[i].content ?? []) {
      if (part?.text?.value) texts.push(part.text.value)
    }
    const inline = inlineFilesText(messages[i].metadata)
    if (inline) texts.push(inline)
  }
  const unmeasured = estimateTokens(texts.join('\n'))
  return last === -1 && unmeasured > 0 ? unmeasured + Math.max(0, fixedTokens) : unmeasured
}


/**
 * The configured context size, or `undefined` when there is not one.
 *
 * Goes through the same gate as every other context number
 * ([`usableContextValue`]), so a stored `0` reads as "not configured" rather
 * than as a model that can hold nothing. Showing `Configured ctx_len: 0` was
 * the visible half of that bug.
 */
const readSettingNumber = (v: unknown): number | undefined =>
  usableContextValue(v) ?? undefined

// No model runs in a handful of tokens: a window that small is a misread field
// and would show "163K / 2 (100%)". Treated as unknown rather than believed.
const plausibleWindow = (n: number | undefined): number | undefined =>
  n != null && n >= 128 ? n : undefined

export const useTokensCount = (
  messages: ThreadMessage[] = [],
  source?: TokenUsageSource
) => {
  const getProviderByName = useModelProvider((s) => s.getProviderByName)
  const globalSelectedModel = useModelProvider((s) => s.selectedModel)
  const globalSelectedProvider = useModelProvider((s) => s.selectedProvider)
  // The provider list itself: a key or URL edit has to re-render the remote
  // window probe below, which reads it through getProviderByName.
  useModelProvider((s) => s.providers)
  const selectedModel = source?.selection
    ? source.selection.selectedModel
    : globalSelectedModel
  const selectedProvider = source?.selection
    ? source.selection.selectedProvider
    : globalSelectedProvider
  const [modelProps, setModelProps] = useState<ModelProps | undefined>(
    undefined
  )
  const [loading, setLoading] = useState(false)
  const reqId = useRef(0)

  const isLocalProvider =
    selectedProvider === 'llamacpp' || selectedProvider === 'mlx'
  const modelId = isLocalProvider ? selectedModel?.id : undefined

  const threadId = source?.threadId ?? messages[0]?.thread_id
  const thread = useThreads((s) => threadId ? s.threads[threadId] : undefined)
  const assistantCap = useAssistant((s) => s.currentAssistant?.parameters?.max_context_tokens)
  // Match the transport: an existing thread uses its assigned assistant;
  // surfaces with their own session IDs use the selected assistant instead.
  const threadAssistant = thread?.assistants?.[0]
  // The model's own window comes first (as in the transport); the assistant's
  // cap is the fallback for a model without one.
  const contextCap =
    modelContextWindow(selectedModel) ??
    usableContextValue(
      thread
        ? threadAssistant?.id === 'model-only'
          ? undefined
          : threadAssistant?.parameters?.max_context_tokens
        : assistantCap
    )
  // Populated per-chunk while a llama.cpp turn is streaming (timings_per_token);
  // cleared on stream start/finish/error, so its presence means "live now".
  const liveStats = useAppState((s) =>
    threadId ? s.liveTokenStatsByThread[threadId] : undefined
  )
  // getModelProps only succeeds once the router has autoloaded the model, which
  // normally doesn't happen until the first turn is sent. Refetch as soon as that
  // load finishes so the counter can appear mid-turn instead of waiting for the
  // full response (and the resulting messages.length bump) to land.
  //
  // Cowork mirrors its load state onto `useCoworkRun` under the session id, so
  // these thread-keyed slots never see it; such a surface reports its own mirror
  // through `source.loadingModel`.
  const appLoadingModel = useAppState((s) =>
    threadId ? s.loadingModels[threadId] : s.loadingModel
  )
  const loadingModel = source?.loadingModel || appLoadingModel

  // The window the meter divides by is the one the engine actually launched,
  // and it moves without a model switch: "Increase context" recovery, the model
  // settings form, or a re-fit. A local settings write publishes the new value
  // only after the router has reloaded with it (`updateModelSettings` awaits
  // `refreshEnginePreset`), so depending on it here refetches the launched window
  // in the same tick the UI learns of the edit. Chat also refetched on its next
  // message; Cowork has no message-length trigger at all.
  const configuredCtxLen = readSettingNumber(
    selectedModel?.settings?.ctx_len?.controller_props?.value
  )

  useEffect(() => {
    // Every pass supersedes the one before it, including the passes that
    // bail out: an older request must not land after a model switch.
    const id = ++reqId.current
    if (!modelId) {
      setModelProps(undefined)
      setLoading(false)
      return
    }
    const ext = getLocalPropsExtension(selectedProvider)
    if (!ext?.getModelProps) {
      setModelProps(undefined)
      setLoading(false)
      return
    }
    setLoading(true)
    ext
      .getModelProps(modelId)
      .then((props) => {
        if (id !== reqId.current) return
        setModelProps(props)
      })
      .catch(() => {
        if (id !== reqId.current) return
        setModelProps(undefined)
      })
      .finally(() => {
        if (id !== reqId.current) return
        setLoading(false)
      })
  }, [
    modelId,
    selectedProvider,
    messages.length,
    loadingModel,
    configuredCtxLen,
  ])

  // A server of the user's own that is not a bundled engine (a llama-server on
  // another port, say) reports its window at `/props`. Learned once per chat
  // and kept with it, so the context card has a size to divide by, and an
  // old chat shows it before anything is sent.
  const learnedWindow = useContextBreakdown((s) =>
    threadId ? s.windowById[threadId] : undefined
  )
  const learnedWindowModel = useContextBreakdown((s) =>
    threadId ? s.windowModelById[threadId] : undefined
  )
  const lastKnown = useContextBreakdown((s) =>
    threadId ? s.lastById[threadId] : undefined
  )
  const setLearnedWindow = useContextBreakdown((s) => s.setWindow)
  const fixedTokens = fixedPromptTokens(
    useContextBreakdown((s) => (threadId ? s.byId[threadId] : undefined))
  )
  // The last window this chat showed, while it is still the model's: a model
  // change recomputes from the new model rather than inheriting the old size
  // (the used figure is kept: it is what the thread held when last measured).
  const currentModelId = selectedModel?.id
  const sameModel = (m?: string) => !m || !currentModelId || m === currentModelId
  const rememberedWindow =
    (sameModel(learnedWindowModel) ? learnedWindow : undefined) ??
    (lastKnown && sameModel(lastKnown.model) ? lastKnown.window : undefined)
  const remoteProvider = isLocalProvider
    ? undefined
    : getProviderByName(selectedProvider)
  const remoteBaseUrl = remoteProvider?.base_url
  // The key rides along: a gateway that wants it answers an anonymous probe
  // with 401 and the card would have no window to show.
  const remoteHeaders = serverWindowHeaders(remoteProvider)
  const remoteHeadersKey = JSON.stringify(remoteHeaders ?? null)
  useEffect(() => {
    if (!threadId || !remoteBaseUrl) return
    let current = true
    // Ollama runs a model at its loaded `num_ctx`, which `/props` and
    // `/v1/models` do not name (janhq/jan#9476).
    // A secret header not yet in memory is read from the credential store, as
    // the chat request has it: without it the probe is refused with a 401.
    resolveServerWindowHeaders(remoteProvider).then(async (headers) => {
      const loaded = isOllamaProvider(remoteProvider)
        ? await fetchOllamaWindow(remoteBaseUrl, selectedModel?.id, headers)
        : null
      return loaded ?? fetchServerWindow(remoteBaseUrl, selectedModel?.id, headers)
    }).then((tokens) => {
      if (current && tokens) setLearnedWindow(threadId, tokens, selectedModel?.id)
    })
    return () => {
      current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, remoteBaseUrl, remoteHeadersKey, selectedModel?.id, setLearnedWindow])

  // What a loaded local engine says its window is, kept for the day it is not.
  const loadedWindow = usableContextValue(modelProps?.nCtx)
  useEffect(() => {
    if (threadId && modelId && loadedWindow) setLearnedWindow(threadId, loadedWindow, modelId)
  }, [threadId, modelId, loadedWindow, setLearnedWindow])

  const tokenData: TokenCountData = useMemo(() => {
    const sourceOverflow = source?.contextError
      ? parseContextOverflow(source.contextError)
      : null
    if (!isLocalProvider) {
      if (!selectedModel) {
        return {
          tokenCount: 0,
          loading: false,
          isNearLimit: false,
          fitEnabled: false,
        }
      }
      const usage = source?.usage ?? getLatestServerUsage(messages)
      const unmeasured = source?.usage ? 0 : estimateUnmeasuredTokens(messages, fixedTokens)
      const filled = source?.usage
        ? usage.totalTokens
        : (getLatestContextTokens(messages) ?? usage.totalTokens)
      return {
        tokenCount:
          sourceOverflow?.requestTokens ?? (filled ?? 0) + unmeasured,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        usage,
        // What a refused request named, else a window the user set or the
        // provider listed for this model, else the window this chat last showed
        // or its server was found to run with (kept across restarts and a
        // server that does not answer). A model with none of those keeps no
        // window rather than a guessed one.
        maxTokens: plausibleWindow(
          usableContextValue(sourceOverflow?.contextTokens) ??
            // The conversation is shortened to this one from then on.
            usableContextValue(
              serverReportedLimit({
                provider: selectedProvider,
                baseUrl: remoteBaseUrl ?? '',
                model: selectedModel.id,
              })?.contextTokens
            ) ??
            usableContextValue(rememberedWindow) ??
            // What the provider's own model list said when it was fetched: a
            // hosted endpoint is never probed here, so this is the only place
            // a window named by `/models` reaches the card.
            usableContextValue(listedWindow(remoteBaseUrl, selectedModel?.id)) ??
            cappedContextWindow(contextCap,
              readCapabilityField(selectedModel, CONTEXT_FIELDS) ?? undefined)
        ),
        isOverflow: sourceOverflow != null,
        loading: false,
        isNearLimit: false,
        fitEnabled: false,
        modelDisplayName: selectedModel.name || selectedModel.id,
      }
    }
    if (!modelId) {
      return {
        tokenCount: 0,
        loading: false,
        isNearLimit: false,
        fitEnabled: false,
      }
    }
    const overflow = sourceOverflow ?? getActiveContextOverflow(messages)
    const usage: UsageMeta = liveStats
      ? finalizeTokenUsage({
          inputTokens: liveStats.promptTokens,
          outputTokens: liveStats.completionTokens,
          totalTokens: liveStats.promptTokens + liveStats.completionTokens,
          cachedInputTokens: liveStats.cachedPromptTokens,
          cacheSource: 'engine-timings',
        })
      : (source?.usage ?? getLatestServerUsage(messages))
    // A stopped reply never gets a usage record; count what came after the
    // last measured request, as the remote branch does (C012).
    const unmeasured =
      liveStats || source?.usage ? 0 : estimateUnmeasuredTokens(messages, fixedTokens)
    const filled =
      liveStats || source?.usage
        ? usage.totalTokens
        : (getLatestContextTokens(messages) ?? usage.totalTokens)
    const tokenCount = overflow?.requestTokens ?? (filled ?? 0) + unmeasured
    // A runtime that reports `n_ctx: 0`, or a server whose overflow error
    // carried a zero limit, has told us nothing about the window. Left as `0`
    // it renders as `0 / 0` and reads as a model with no room at all.
    // An engine that has unloaded the model after sitting idle answers no
    // props: the window it last ran with, then the one configured, stand in.
    const maxTokens = plausibleWindow(
      usableContextValue(overflow?.contextTokens) ??
        usableContextValue(modelProps?.nCtx) ??
        usableContextValue(rememberedWindow) ??
        cappedContextWindow(contextCap, configuredCtxLen ?? undefined)
    )
    const percentage = maxTokens ? (tokenCount / maxTokens) * 100 : undefined
    const isNearLimit = overflow != null || (percentage ? percentage > 85 : false)

    const provider = getProviderByName(selectedProvider)
    const fitEnabled =
      provider?.settings?.find((s) => s.key === 'fit')?.controller_props
        ?.value === true
    const modelDisplayName =
      modelProps?.modelAlias || selectedModel?.name || modelId
    const caps = selectedModel?.capabilities ?? []
    const modalities = {
      vision: caps.includes('vision'),
      audio: caps.includes('audio'),
    }

    return {
      tokenCount,
      inputTokens: overflow ? overflow.requestTokens : usage.inputTokens,
      outputTokens: overflow ? 0 : usage.outputTokens,
      // An overflowed request was refused before anything was generated or
      // cached, so all that is known about it is its size.
      usage: overflow
        ? finalizeTokenUsage({ inputTokens: overflow.requestTokens })
        : usage,
      maxTokens,
      percentage,
      isNearLimit,
      loading,
      modelProps,
      modelDisplayName,
      fitEnabled,
      configuredCtxLen,
      modalities,
      isOverflow: overflow != null,
    }
  }, [
    messages,
    source,
    modelId,
    selectedProvider,
    isLocalProvider,
    modelProps,
    loading,
    liveStats,
    getProviderByName,
    selectedModel,
    configuredCtxLen,
    contextCap,
    rememberedWindow,
    remoteBaseUrl,
    fixedTokens,
  ])

  return {
    ...tokenData,
    calculateTokens: async () => undefined,
  }
}
