/**
 * A larger context window for a model Flint's own engine runs: the size goes
 * into the model's settings, and the engine loads it that way for the next
 * request. The way out of a full window in Chat and in Cowork.
 */
import type { ServiceHub } from '@/services'
import { useModelProvider } from '@/hooks/useModelProvider'
import { unloadForContextResize } from '@/lib/contextResizeUnload'
import { effectiveContextLength } from '@/lib/engineModels'
import { runningWindow } from '@/lib/runningWindow'

/** Steps the model's context up. False when it is at its limit or could not be saved. */
export async function growContext({
  modelId,
  providerId,
  serviceHub,
  atLeast = 0,
}: {
  modelId: string
  providerId: string
  serviceHub: ServiceHub
  /** The smallest size that helps the caller. */
  atLeast?: number
}): Promise<boolean> {
  const { getProviderByName, updateProvider } = useModelProvider.getState()
  const provider = getProviderByName(providerId)
  const model = provider?.models.find((m) => m.id === modelId)
  if (!provider || !model) return false
  // A blank Context Size runs at the provider's Default context size, or at
  // what the engine chose for this machine, so step up from that.
  const current =
    effectiveContextLength(model, provider) ??
    (await runningWindow(providerId, modelId)) ??
    8192
  // 8192, 32768, then half as much again.
  const step = current < 8192 ? 8192 : current < 32768 ? 32768 : Math.round(current * 1.5)
  const max = (model.settings?.ctx_len?.controller_props?.max as number) || 131072
  const size = Math.min(current < atLeast ? atLeast : step, max)
  if (size <= current) return false

  const grown = {
    ...model,
    settings: {
      ...model.settings,
      ctx_len: {
        ...(model.settings?.ctx_len ?? {}),
        controller_props: {
          ...(model.settings?.ctx_len?.controller_props ?? {}),
          value: size,
        },
      },
    },
  } as Model
  updateProvider(provider.provider, {
    models: provider.models.map((m) => (m === model ? grown : m)),
  })

  // For llamacpp the router reads ctx-size from the preset, not from any
  // request param — so we must write model.yml and bounce the router before
  // the next request, otherwise the next load picks up the OLD context size.
  // Other providers consume the new Zustand value directly on next load.
  if (provider.provider === 'llamacpp') {
    try {
      await serviceHub.models().updateModelSettings(modelId, { ctx_len: size })
    } catch (e) {
      updateProvider(provider.provider, { models: provider.models })
      console.error('Failed to persist increased ctx_len', e)
      return false
    }
  } else {
    // MLX's unload throws when no session is tracked for the model (it was
    // never loaded, or already unloaded). The new ctx_len still applies on
    // the next load, so a failed unload must not abort the resize.
    await unloadForContextResize((id) => serviceHub.models().stopModel(id), modelId)
  }
  return true
}
