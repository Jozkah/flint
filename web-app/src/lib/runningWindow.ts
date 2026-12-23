/**
 * The window a model runs in right now, as whoever runs it says.
 *
 * Settings, model lists and names only describe a model. A server of the user's
 * own often runs it in far less than it takes (Ollama and LM Studio start with
 * 4,096 tokens), and is restarted with more once that turns out too little. So
 * it is asked, once a minute at most, and what it says now beats everything
 * older. A hosted service is never asked.
 */
import { useModelProvider } from '@/hooks/useModelProvider'
import {
  forgetServerLimit,
  rememberServerLimit,
  serverReportedLimit,
  type EndpointBinding,
} from '@/lib/contextLimitRecovery'
import { guessIsPlannedFor } from '@/lib/knownContextWindow'
import { getLocalPropsExtension } from '@/lib/llamacppRouterProps'
import { usableContextValue, type ModelCapabilities } from '@/lib/modelCapabilities'
import { isOllamaProvider, loadOllamaWindow } from '@/lib/ollamaWindow'
import {
  fetchServerWindow,
  forgetServerWindow,
  resolveServerWindowHeaders,
} from '@/lib/serverWindow'

type ServerLike = Parameters<typeof resolveServerWindowHeaders>[0] & {
  provider?: string
  base_url?: string
}

/** What each server last said, to notice one that was restarted with another window. */
const stated = new Map<string, number>()

/** The window a server of the user's own says it runs `modelId` in, or null. */
export async function serverRunningWindow(
  provider: ServerLike | null | undefined,
  modelId: string,
  signal?: AbortSignal
): Promise<number | null> {
  if (!provider?.base_url) return null
  const headers = await resolveServerWindowHeaders(provider)
  const now = isOllamaProvider(provider)
    ? await loadOllamaWindow(provider.base_url, modelId, headers, signal)
    : await fetchServerWindow(provider.base_url, modelId, headers)
  if (now == null) return null
  const binding = {
    provider: provider.provider ?? '',
    baseUrl: provider.base_url,
    model: modelId,
  }
  // A refusal stands while the server says what it said before it: some list
  // more than they accept. One that says something else is not the one that
  // refused.
  const key = `${binding.baseUrl}|${modelId}`
  if (stated.get(key) !== now) forgetServerLimit(binding)
  stated.set(key, now)
  const refusedAt = serverReportedLimit(binding)?.contextTokens
  return refusedAt != null ? Math.min(now, refusedAt) : now
}

/**
 * The window `modelId` runs in: asked of the app's own engine, or of a server of
 * the user's own. Null when neither says; never an error.
 */
export async function runningWindow(
  providerId: string,
  modelId: string,
  signal?: AbortSignal
): Promise<number | null> {
  try {
    const engine = getLocalPropsExtension(providerId)
    if (engine?.getModelProps) {
      return usableContextValue((await engine.getModelProps(modelId))?.nCtx)
    }
    return await serverRunningWindow(
      useModelProvider.getState().getProviderByName(providerId),
      modelId,
      signal
    )
  } catch {
    return null
  }
}

/** Keep the window a refusal named, and ask the server afresh before the next request. */
export function learnServerLimit(
  binding: EndpointBinding,
  limit: Parameters<typeof rememberServerLimit>[1]
): void {
  if (rememberServerLimit(binding, limit)) forgetServerWindow(binding.baseUrl)
}

/**
 * What a run is planned with: the window its model runs in, and otherwise what
 * is described of it. The user's own smaller setting holds. A guess from the
 * model's name counts only where it is worth planning for.
 */
export function planningCapabilities(
  caps: ModelCapabilities,
  running: number | null,
  provider: Parameters<typeof guessIsPlannedFor>[0]
): ModelCapabilities {
  if (running != null) {
    const chosen = caps.source === 'user-override' ? caps.contextTokens : null
    if (chosen != null && chosen <= running) return caps
    return { ...caps, contextTokens: running, source: 'local-runtime' }
  }
  const ownEngine = !!getLocalPropsExtension(provider?.provider)
  if (caps.source === 'bundled' && (ownEngine || !guessIsPlannedFor(provider))) {
    return { ...caps, contextTokens: null, source: 'unknown' }
  }
  return caps
}
