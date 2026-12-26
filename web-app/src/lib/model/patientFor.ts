import type { LanguageModel } from 'ai'
import { getServiceHub } from '@/hooks/useServiceHub'
import { isAcpProvider } from '@/lib/acp/acpAgents'
import { waitForEngineReady } from '@/lib/chat/engineReadiness'
import { continuationStrategy } from '@/lib/chat/transport/continuation'
import { isLocalChatServer } from '@/lib/chat/transport/localServer'
import { isRecoverableLocalProvider } from '@/lib/chat/turnRecovery'
import { engineFailure } from '@/lib/engineError'
import { ModelFactory } from '@/lib/model-factory'
import { learnServerLimit } from '@/lib/runningWindow'
import { RUN_PATIENCE_MS, withPatience, type Patience } from './patientModel'

/**
 * `model` made to wait for the server of the provider it belongs to. For the
 * models that do the user's work; one that is only being tried out, or that has
 * another to fall back on at once, is better left to fail.
 *
 * An external agent is never wrapped: it runs its own tools, and asked again it
 * would run them again.
 */
export function patientFor(
  model: LanguageModel,
  provider: ProviderObject,
  over: Pick<Patience, 'forMs' | 'fallback' | 'revive'> = {}
): LanguageModel {
  if (isAcpProvider(provider.provider) || typeof model === 'string') return model
  const engine = isRecoverableLocalProvider(provider.provider)
  return withPatience(model, {
    server: provider.base_url || provider.provider,
    local: isLocalChatServer(provider.provider, provider.base_url),
    engine,
    // Only Flint's own engines are known to go on from a prefill. Another server
    // may take the reply for finished and end it there, where it broke off.
    resume: engine ? continuationStrategy(provider) : 'user-turn',
    // Flint started its own engines, and knows what they have room for.
    onFullWindow: engine
      ? undefined
      : (contextTokens) =>
          learnServerLimit(
            {
              provider: provider.provider,
              baseUrl: provider.base_url ?? '',
              model: model.modelId,
            },
            { contextTokens, requestTokens: null, via: 'full-window' }
          ),
    ...over,
  })
}

/** Loads a local model whose engine went away, then makes it anew with `create`. */
export function reviving(
  modelId: string,
  provider: ProviderObject,
  create: (signal: AbortSignal | undefined) => Promise<LanguageModel>
): NonNullable<Patience['revive']> {
  return async (signal) => {
    const ready = await waitForEngineReady({
      provider,
      modelId,
      serviceHub: getServiceHub(),
      signal,
    })
    if (!ready.ok) {
      throw engineFailure(
        'model-errors:createModelFailed',
        new Error(ready.error ?? `could not load ${modelId} again: ${ready.reason}`)
      )
    }
    return create(signal)
  }
}

/** A model of its own for work that goes on without anyone watching it. */
export async function createPatientModel(
  modelId: string,
  provider: ProviderObject,
  params: Record<string, unknown> = {}
): Promise<LanguageModel> {
  const create = () => ModelFactory.createModel(modelId, provider, params)
  return patientFor(await create(), provider, {
    forMs: RUN_PATIENCE_MS,
    revive: reviving(modelId, provider, create),
  })
}
