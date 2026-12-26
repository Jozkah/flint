/**
 * One model's capabilities, resolved from every source the app already has.
 * AH-195.
 *
 * Synchronous first, then refined: the settings and the provider's metadata
 * are in hand immediately, and a local runtime's effective window arrives only
 * once the model is loaded. Rendering the known answer straight away and
 * improving it when the runtime answers is what stops the window reading
 * "not known" for the whole of a session against a local server.
 */
import { useEffect, useState } from 'react'
import {
  resolveModelCapabilities,
  UNKNOWN_CAPABILITIES,
  type ModelCapabilities,
} from '@/lib/modelCapabilities'
import { getLocalPropsExtension } from '@/lib/llamacppRouterProps'
import { modelMetadata, modelOverride } from '@/lib/modelLimits'
import { reconcileServerLimit } from '@/lib/contextLimitRecovery'
import { listedWindow } from '@/lib/listedWindows'

type ModelLike = { id?: string | null } & Record<string, unknown>

export function useModelCapabilities(
  model: ModelLike | null | undefined,
  provider?: Record<string, unknown> | null
): ModelCapabilities {
  const modelId = model?.id ?? null
  const [runtime, setRuntime] = useState<Record<string, unknown> | null>(null)

  useEffect(() => {
    setRuntime(null)
    if (!modelId) return
    let current = true
    const extension = getLocalPropsExtension(
      (provider?.provider as string) ?? ''
    )
    // A remote provider has no local runtime to ask, and asking would be a
    // request Flint has no business making.
    if (!extension?.getModelProps) return
    extension
      .getModelProps(modelId)
      .then((props) => {
        if (current && props) setRuntime(props as unknown as Record<string, unknown>)
      })
      // Not loaded yet, or the router is not up. The configured answer stands.
      .catch(() => {})
    return () => {
      current = false
    }
  }, [modelId, provider])

  if (!model) return UNKNOWN_CAPABILITIES

  // Split deliberately: the settings block is where a user's choice lands and
  // the rest of the entry is what the provider said about the model. Passing
  // the same object as both would make every discovery report itself as a
  // user override, which is the one thing the source field exists to tell
  // apart.
  const metadata = modelMetadata(model)
  // What the server said when it last refused a request from this exact
  // endpoint. For a local OpenAI-compatible server that reports no metadata at
  // all, this is frequently the only real answer that exists.
  const inputs = {
    modelId,
    override: modelOverride(model),
    providerMetadata: metadata,
    localRuntime: runtime,
    providerDefault: provider,
  }
  // Forgotten once the provider or runtime reports a different window than it
  // did at the refusal: a reloaded server is not the one that refused.
  const learned = modelId
    ? reconcileServerLimit(
        {
          provider: (provider?.provider as string) ?? '',
          baseUrl: (provider?.base_url as string) ?? '',
          model: modelId,
        },
        resolveModelCapabilities({ ...inputs, serverReported: null }).contextTokens
      )
    : null
  const caps = resolveModelCapabilities({
    ...inputs,
    serverReported: learned ? { n_ctx: learned.contextTokens } : null,
  })
  // What the endpoint's own model list said beats a guess from the name, as in
  // Chat (`knownContextWindowDetail`).
  if (caps.contextTokens == null || caps.source === 'bundled') {
    const listed = listedWindow(provider?.base_url as string | undefined, modelId)
    if (listed != null) return { ...caps, contextTokens: listed, source: 'provider-metadata' }
  }
  return caps
}
