import type { LanguageModel, Tool } from 'ai'
import { useAssistant } from '@/hooks/useAssistant'
import { useModelProvider } from '@/hooks/useModelProvider'
import { resolveAutoCompact } from '@/lib/compaction'
import { DEFAULT_COMPACTION_POLICY, getCompactionPolicy } from '@/lib/compactionPolicy'
import { modelSummarizer } from '@/lib/compactionSummarizer'
import { measureContextPack } from '@/lib/coworkContext'
import type { RunDeps } from '@/lib/coworkRunner'
import { knownContextWindowDetail } from '@/lib/knownContextWindow'
import { createCompactRun, effectiveWindow } from './compactRun'

/** Builds a child's compaction once its system prompt and tools are known. */
export type ChildCompaction = (request: {
  system: string
  tools: Record<string, Tool>
}) => NonNullable<RunDeps['compact']>

/**
 * A subagent's own compaction, by the rules of the run that started it. Its
 * conversation is a separate one, so none of it is shown in the parent's
 * transcript or counted on the parent's meter.
 */
export function childCompaction(child: {
  sessionId: string
  runId: string
  providerId: string
  modelId: string
  model: LanguageModel
  /** The window its model runs in, or its parent's run plans against; null when nobody said. */
  window?: number | null
  folder?: string | null
}): ChildCompaction {
  return ({ system, tools }) => {
    let learned: number | null = null
    let compact: ReturnType<typeof createCompactRun> | undefined
    const prepare = async () => {
      const policy = await getCompactionPolicy(child.folder ?? null).catch(
        () => DEFAULT_COMPACTION_POLICY
      )
      const runWindow = child.window ?? listedWindowOf(child.providerId, child.modelId)
      return createCompactRun({
        sid: child.sessionId,
        runId: child.runId,
        autoCompact: resolveAutoCompact(
          useAssistant.getState().currentAssistant?.parameters,
          policy.auto
        ),
        runWindow,
        compactionPolicy: policy,
        selectedProvider: child.providerId,
        selectedModelId: child.modelId,
        transport: {
          measureContext: (messages, window) =>
            measureContextPack({
              systemPrompt: system,
              toolSchemas: tools,
              messages,
              configuredContextTokens: window,
            }),
          toolsFor: () => tools,
        },
        summarize: modelSummarizer({
          provider: child.providerId,
          modelId: child.modelId,
          session: child.sessionId,
          maxOutputTokens: policy.summaryMaxTokens,
          window: () => effectiveWindow(runWindow, learned),
          model: () => child.model,
        }),
        getLearnedWindow: () => learned,
        setLearnedWindow: (tokens) => {
          learned = tokens
        },
        setCompacting: () => {},
        pushLive: () => {},
      })
    }
    return async (...args) => (compact ??= await prepare())(...args)
  }
}

/** What the provider says of the model's window; a guess from its name is not that. */
function listedWindowOf(providerId: string, modelId: string): number | null {
  const provider = useModelProvider.getState().getProviderByName(providerId)
  const known = knownContextWindowDetail(
    provider?.models?.find((m) => m.id === modelId),
    provider
  )
  return known.bundled ? null : known.tokens
}
