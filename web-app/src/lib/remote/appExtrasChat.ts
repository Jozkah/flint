// `RemoteExtras` for chats: what the composer's effort and assistant
// controls, the context card and WhatJanIsUsing read, and what they do.

import { ExtensionTypeEnum, type ThreadMessage, type VectorDBExtension } from '@janhq/core'
import { memoryRecordGet, type MemoryScope, type MemoryView } from '@janhq/tauri-plugin-agent-tools-api'
import { useThreads } from '@/hooks/useThreads'
import { getActiveMessages } from '@/hooks/useActiveMessages'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useModelOverrides } from '@/hooks/useModelOverrides'
import { useAssistant, defaultAssistant } from '@/hooks/useAssistant'
import { useAutomationSettings } from '@/hooks/useAutomationSettings'
import { useContextBreakdown } from '@/hooks/useContextBreakdown'
import { useChatAttachments } from '@/hooks/useChatAttachments'
import { useAppState } from '@/hooks/useAppState'
import { useToolAvailable } from '@/hooks/useToolAvailable'
import { useMCPServers } from '@/hooks/useMCPServers'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { getServiceHub } from '@/hooks/useServiceHub'
import { webSearchOnFor } from '@/hooks/useWebSearchChoice'
import { ExtensionManager } from '@/lib/extension'
import { defaultEffort, EFFORT_SETTING_KEY, effortOf, effortProfile, isThinkingOff } from '@/lib/modelEffort'
import { withReasoningDefault } from '@/lib/reasoningDefault'
import { isOverridden, resolveModel } from '@/lib/modelOverrides'
import { estimateUnmeasuredTokens } from '@/hooks/useTokensCount'
import { fixedPromptTokens, reconcileBreakdown } from '@/lib/contextBreakdown'
import { cappedContextWindow } from '@/lib/contextEstimate'
import { listedWindow } from '@/lib/listedWindows'
import { modelContextWindow } from '@/lib/modelLimits'
import {
  DEFAULT_COMPACTION_POLICY,
  effectiveReserve,
  getCompactionPolicy,
} from '@/lib/compactionPolicy'
import { CONTEXT_FIELDS, readCapabilityField, usableContextValue } from '@/lib/modelCapabilities'
import { readContextTokens, readTokenUsage } from '@/lib/tokenUsage'
import { speedStats, type SpeedSource } from '@/lib/tokenSpeed'
import { summarizeChatContext } from '@/lib/contextSummary'
import { extractFilesFromPrompt } from '@/lib/fileMetadata'
import { attributionOf, requestAttributions } from '@/lib/requestAttribution'
import { janProjectIdOf, memoryLocation, type ScopedMemoryRetrieved } from '@/lib/memoryBinding'
import { classifyModelLocation } from '@/lib/modelLocation'
import { getModelDisplayName, getProviderTitle, isLocalProvider } from '@/lib/utils'
import { forkThread } from '@/lib/forkThread'
import { BRANCH_CHANGED_EVENT, selectVersion as selectBranchVersion } from '@/lib/branchSelect'
import { regenerateTitle } from '@/lib/regenerateTitle'
import { regenerateCoworkTitle, regenerateRoomTitle } from '@/lib/regenerateSessionTitle'
import { canCompactChat, requestChatCompaction } from '@/lib/chatCompaction'
import { JEV_ROUTABLE_ASSISTANT_IDS } from '@/lib/jevRouting'
import { chatRunning } from './chatRuns'
import { emitRemoteNotification } from './events'
import type { RemoteExtras } from './extras'
import type { ChatDetails, EffortLevelWire, UsingSection } from './protocol'
import { t } from './appExtrasShared'

/** The context card's Tailwind swatches as colours a phone can draw. */
const SWATCH: Record<string, string> = {
  'bg-blue-500': '#3b82f6',
  'bg-orange-500': '#f97316',
  'bg-emerald-500': '#10b981',
  'bg-amber-500': '#f59e0b',
  'bg-violet-500': '#8b5cf6',
  'bg-slate-400': 'var(--color-slate-400, #94a3b8)',
  'bg-fuchsia-400': '#e879f9',
}

const isRoutable = (id: string) => (JEV_ROUTABLE_ASSISTANT_IDS as readonly string[]).includes(id)

function modelOf(threadId: string) {
  const ref = useThreads.getState().threads[threadId]?.model
  const state = useModelProvider.getState()
  const provider = ref?.provider ? state.getProviderByName(ref.provider) : undefined
  const model = ref?.id ? provider?.models.find((m) => m.id === ref.id) : undefined
  return { ref, provider, model }
}

function memoryFrom(messages: ThreadMessage[], threadId: string): ScopedMemoryRetrieved | null {
  let attribution: ReturnType<typeof attributionOf> = requestAttributions.latest(threadId) ?? null
  for (let i = messages.length - 1; !attribution && i >= 0; i--) {
    if (messages[i].role === 'assistant') attribution = attributionOf(messages[i])
  }
  if (!attribution || attribution.memory.unavailable) return null
  const m = attribution.memory
  return {
    block: null,
    injectedIds: m.injectedIds,
    injectedHashes: m.injectedHashes,
    conflictIds: m.conflictIds,
    droppedIds: m.droppedIds,
    charsUsed: 0,
    candidateIds: m.candidateIds,
    projectId: m.projectId,
    disabled: m.disabled,
  }
}

/** Files indexed for the chat, as WhatJanIsUsing lists them; null when they
 * could not be read. */
async function indexedFilesOf(threadId: string) {
  try {
    const ext = ExtensionManager.getInstance().get<VectorDBExtension>(ExtensionTypeEnum.VectorDB)
    return ext?.listAttachments ? await ext.listAttachments(threadId) : []
  } catch {
    return null
  }
}

const MEMORY_SCOPES: MemoryScope[] = ['chat', 'project', 'user']
const MAX_MEMORY_LOOKUPS = 12

/** The records behind the memory ids a request used, so the card can say what
 * they hold. */
async function memoryViewsOf(threadId: string, memory: ScopedMemoryRetrieved | null): Promise<MemoryView[]> {
  const ids = [...new Set([...(memory?.injectedIds ?? []), ...(memory?.candidateIds ?? [])])].slice(0, MAX_MEMORY_LOOKUPS)
  if (!ids.length) return []
  const dataFolder = await getServiceHub().app().getJanDataFolder().catch(() => undefined)
  if (!dataFolder) return []
  const location = memoryLocation(dataFolder, { janProjectId: janProjectIdOf(memory?.projectId) }, threadId)
  const views: MemoryView[] = []
  for (const id of ids) {
    // The id names no scope; the record lives in exactly one of them.
    for (const scope of MEMORY_SCOPES) {
      const view = await memoryRecordGet(location, scope, id).catch(() => null)
      if (view) {
        views.push(view)
        break
      }
    }
  }
  return views
}

/** What a chat holds and the window it is measured against, resolved as the
 * desktop's counter resolves them (`useTokensCount`), minus a local engine's
 * live answer, which only the mounted chat asks for. */
function contextOf(id: string, messages: ThreadMessage[]): { used: number; window: number | null } {
  const { ref, provider, model } = modelOf(id)
  const { byId, windowById, windowModelById, lastById } = useContextBreakdown.getState()
  const last = lastById[id]
  const sameModel = (m?: string) => !m || m === ref?.id
  const assistant = useThreads.getState().threads[id]?.assistants?.[0]
  const cap =
    modelContextWindow(model) ??
    usableContextValue(assistant?.id === 'model-only' ? undefined : assistant?.parameters?.max_context_tokens)
  const window =
    usableContextValue(sameModel(windowModelById[id]) ? windowById[id] : undefined) ??
    usableContextValue(last && sameModel(last.model) ? last.window : undefined) ??
    usableContextValue(listedWindow(provider?.base_url, ref?.id)) ??
    cappedContextWindow(cap, readCapabilityField(model, CONTEXT_FIELDS))

  let measured = 0
  for (let i = messages.length - 1; i >= 0 && !measured; i--) measured = readContextTokens(messages[i].metadata) ?? 0
  const used = measured + estimateUnmeasuredTokens(messages, fixedPromptTokens(byId[id]))
  return { used: used || (last?.used ?? 0), window: window ?? null }
}

/** Chats: details, effort, assistant, forks, versions, compaction and titles. */
export const chatExtras: Pick<RemoteExtras, 'chatDetails' | 'setChatEffort' | 'setChatAssistant' | 'assistants' | 'forkChat' | 'selectVersion' | 'compactChat' | 'regenerateTitle'> = {
  chatDetails: async (id): Promise<ChatDetails | null> => {
    // The full assistant: the listed one may be a summary without instructions.
    await useThreads.getState().ensureThreadHydrated?.(id)
    const thread = useThreads.getState().threads[id]
    if (!thread) return null
    const { ref, provider, model } = modelOf(id)
    const messages = getActiveMessages(id)

    // Effort: ChatInput's `effortProfile` and the chat's own override.
    const profile = effortProfile(ref?.provider, model)
    const overrides = useModelOverrides.getState().byThread[id]
    const resolved = model
      ? resolveModel(
          model,
          withReasoningDefault(overrides, ref?.provider, model, useGeneralSetting.getState().reasoningDefault)
        )
      : undefined
    const effort: ChatDetails['effort'] = profile.levels.length
      ? {
          levels: profile.levels as EffortLevelWire[],
          recommended: (profile.recommended ?? null) as EffortLevelWire | null,
          canDisable: profile.canDisable,
          value: profile.canDisable && isThinkingOff(resolved) ? 'off' : (effortOf(resolved) ?? defaultEffort(ref?.provider, resolved)),
          overridden: isOverridden(overrides, EFFORT_SETTING_KEY) || isOverridden(overrides, 'reasoning'),
        }
      : null

    // The context window, as TokenCounter feeds ContextWindowCard.
    const { used: held, window: windowTokens } = contextOf(id, messages)
    const stored = useContextBreakdown.getState().byId[id]
    const policy = await getCompactionPolicy().catch(() => DEFAULT_COMPACTION_POLICY)
    const reconciled = stored ? reconcileBreakdown(stored, held) : null
    const used = reconciled?.usedTokens ?? held
    const context: ChatDetails['context'] =
      used > 0 || windowTokens
        ? {
            usedTokens: used,
            windowTokens,
            autoCompactOn: policy.auto,
            buffer: windowTokens && policy.auto ? effectiveReserve(windowTokens, policy) : 0,
            segments: (reconciled?.segments ?? []).map((s) => ({
              id: s.id,
              label: s.label,
              tokens: s.tokens,
              color: SWATCH[s.color] ?? 'var(--color-zinc-500, #71717a)',
            })),
          }
        : null

    const speed = speedStats(
      messages.map((m) => {
        const meta = m.metadata as { tokenSpeed?: { tokenSpeed: number; durationMs?: number; tokenCount?: number; source?: SpeedSource }; usage?: unknown } | undefined
        const ts = meta?.tokenSpeed
        return ts
          ? { tokenSpeed: ts.tokenSpeed, durationMs: ts.durationMs, source: ts.source, tokenCount: readTokenUsage(meta?.usage)?.outputTokens ?? ts.tokenCount }
          : undefined
      })
    )

    // What Flint is using: the same summary the desktop panel renders.
    const sentFiles = messages
      .filter((m) => m.role === 'user')
      .flatMap((m) => (m.content ?? []).flatMap((c) => (c.type === 'text' && c.text?.value ? extractFilesFromPrompt(c.text.value).files : [])))
    const assistant = thread.assistants?.[0]
    const tools = useAppState.getState().tools ?? []
    const memory = memoryFrom(messages, id)
    const [indexedFiles, memoryViews] = await Promise.all([indexedFilesOf(id), memoryViewsOf(id, memory)])
    const sections = summarizeChatContext({
      model: {
        id: ref?.id,
        provider: ref?.provider ? getProviderTitle(ref.provider) : undefined,
        location: provider
          ? classifyModelLocation({ baseUrl: provider.base_url, builtInEngine: Boolean(isLocalProvider(provider.provider)) })
          : 'unknown',
      },
      assistant: { name: assistant?.name, hasInstructions: Boolean(assistant?.instructions?.trim()) },
      sentFiles,
      pendingFiles: useChatAttachments.getState().getAttachments(id) ?? [],
      indexedFiles,
      temporary: Boolean(thread.metadata?.isTemporary),
      memory,
      memoryViews,
      tools: {
        modelSupportsTools: model?.capabilities?.includes('tools') ?? false,
        known: tools.map((tool) => `${tool.server}::${tool.name}`),
        disabled: useToolAvailable.getState().disabledTools ?? [],
      },
      attribution: requestAttributions.latest(id) ?? null,
    }).map(
      (s): UsingSection => ({
        id: s.id,
        title: t(`context:section.${s.id}`),
        items: s.items.map((item) => ({
          label: item.labelIsKey ? t(`context:label.${item.label}`) : item.label,
          ...(item.detail ? { detail: item.detail } : {}),
          state: t(`context:state.${item.state}`),
        })),
        ...(s.emptyReason ? { empty: t(`context:empty.${s.emptyReason}`) } : {}),
      })
    )

    // A server the user mentioned (`@github`) that is switched off.
    const mentioned = new Set(
      messages
        .filter((m) => m.role === 'user')
        .flatMap((m) => (m.content ?? []).flatMap((c) => (c.type === 'text' ? [...(c.text?.value ?? '').matchAll(/@([\w.-]+)/g)].map((x) => x[1]) : [])))
    )
    const servers = useMCPServers.getState().mcpServers
    const serversOff = Object.entries(servers)
      .filter(([name, cfg]) => !cfg.active && mentioned.has(name))
      .map(([name]) => name)

    const routedId = thread.metadata?.jevRoutedAssistantId
    const last = [...messages].reverse().find((m) => m.role === 'assistant')
    const lastUsage = last ? readTokenUsage((last.metadata as { usage?: unknown } | undefined)?.usage) : undefined
    return {
      id,
      model: ref?.id && ref.provider ? { id: ref.id, provider: ref.provider, name: model ? getModelDisplayName(model) : ref.id } : null,
      modelMissing: Boolean(ref?.id && !model),
      webSearch: webSearchOnFor(id),
      assistant: {
        id: assistant?.id ?? 'none',
        name: assistant?.name ?? 'None',
        auto: Boolean(assistant && (assistant.id === 'jan' || assistant.id === routedId)),
      },
      effort,
      context,
      speed: { last: speed.last ?? null, average: speed.average ?? null },
      lastRequest: lastUsage
        ? {
            ...(lastUsage.inputTokens !== undefined ? { inputTokens: lastUsage.inputTokens } : {}),
            ...(lastUsage.outputTokens !== undefined ? { outputTokens: lastUsage.outputTokens } : {}),
            ...(lastUsage.cachedInputTokens !== undefined ? { cachedInputTokens: lastUsage.cachedInputTokens } : {}),
          }
        : null,
      sections,
      serversOff,
      files: sentFiles.map((f) => ({ name: f.name, state: 'Attached' })),
      canCompact: canCompactChat(id),
    }
  },

  // ChatInput's setEffort, scoped to the chat.
  setChatEffort: (id, choice) => {
    const o = useModelOverrides.getState()
    if (choice === null) {
      o.clearForThread(id, EFFORT_SETTING_KEY)
      o.clearForThread(id, 'reasoning')
      return
    }
    if (choice === 'off') {
      o.setForThread(id, 'reasoning', 'off')
      return
    }
    const { model } = modelOf(id)
    if (model && isThinkingOff(resolveModel(model, o.byThread[id]))) o.setForThread(id, 'reasoning', 'auto')
    o.setForThread(id, EFFORT_SETTING_KEY, choice)
  },

  // Auto is Flint, which Jev may route; any other choice pins the chat.
  setChatAssistant: (id, choice) => {
    const all = useAssistant.getState().assistants
    const next = choice === 'auto' ? (all.find((a) => a.id === 'jan') ?? defaultAssistant) : all.find((a) => a.id === choice)
    if (!next) return
    const threads = useThreads.getState()
    const thread = threads.threads[id]
    const metadata = { ...(thread?.metadata ?? {}) }
    delete metadata.jevRoutedAssistantId
    threads.updateThread(id, { assistants: [next], metadata })
  },
  assistants: () => ({
    assistants: useAssistant.getState().assistants.map((a) => ({
      id: a.id,
      name: a.name,
      ...(a.description ? { description: a.description } : {}),
      builtIn: isRoutable(a.id),
    })),
    routing: useAutomationSettings.getState().routeAssistants,
  }),
  forkChat: (id, messageId) => forkThread(id, messageId),
  selectVersion: (id, messageId, dir) => {
    // A reply being written is on the path; moving it under the stream would
    // attach the reply to the wrong version.
    if (chatRunning(id) || useAppState.getState().currentStreamThreadId === id) return false
    if (!selectBranchVersion(id, messageId, dir)) return false
    window.dispatchEvent(
      new CustomEvent(BRANCH_CHANGED_EVENT, { detail: { threadId: id } })
    )
    return true
  },
  // The window says how it ended; a phone cannot see that.
  compactChat: (id) =>
    requestChatCompaction(id, undefined, (outcome) =>
      emitRemoteNotification(useThreads.getState().threads[id]?.title ?? '', outcome)
    ),
  regenerateTitle: async (kind, id) => {
    try {
      if (kind === 'chat') return await regenerateTitle(id)
      if (kind === 'cowork') return await regenerateCoworkTitle(id)
      return await regenerateRoomTitle(id)
    } catch {
      return 'failed'
    }
  },
}
