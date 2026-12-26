/**
 * The window a local OpenAI-compatible server is running a model in.
 *
 * Nothing in a chat records it, and a custom server rarely names it in its
 * model list, so a conversation's context card had no size to divide by. Two
 * servers answer it, in different places:
 *
 * - llama-server, at `/props` (`default_generation_settings.n_ctx`): the window
 *   it launched with, which can be far below what the model was trained for.
 * - vLLM, which has no `/props`, in its model list: `GET /v1/models`, each
 *   entry's `max_model_len`.
 * - LM Studio in neither, but in its own API: `GET /api/v0/models`, a loaded
 *   entry's `loaded_context_length` (4,096 unless the user raised it).
 *
 * Only asked of an endpoint that is not a hosted service: this machine, this
 * network, or a bare hostname (`http://v100:8559/v1`), which is a LAN box as
 * often as not and is the user's own configured address either way. A hosted
 * provider is not probed.
 */
import { providerFetch } from '@/lib/providerFetch'
import { endpointScope } from '@/lib/endpointDiagnostics'
import { usableContextValue } from '@/lib/modelCapabilities'
import { listedEntryWindow } from '@/lib/listedWindows'
import { applyProviderAuthHeader } from '@/lib/anthropicHeaders'
import { applyCustomHeaders } from '@/lib/customHeaders'
import { providerRemoteApiKeyChain } from '@/lib/provider-api-keys'
import {
  fillSecretHeaderValues,
  loadSecretHeaderValues,
} from '@/lib/providerHeaderSecrets'

type ProbeProvider = Parameters<typeof applyProviderAuthHeader>[0] &
  Parameters<typeof providerRemoteApiKeyChain>[0] &
  Parameters<typeof applyCustomHeaders>[1]

/**
 * The headers a provider's own requests carry, for the probe: its key and its
 * custom headers, built the way the model list builds them. A gateway or a
 * vLLM started with `--api-key` answers 401 to an anonymous `/props` or
 * `/models`, and the context card then has no size to show for a model whose
 * server states it. Undefined for a keyless provider.
 */
export function serverWindowHeaders(
  provider: ProbeProvider | null | undefined
): Record<string, string> | undefined {
  if (!provider) return undefined
  const headers: Record<string, string> = {}
  applyProviderAuthHeader(provider, headers, providerRemoteApiKeyChain(provider)[0])
  applyCustomHeaders(headers, provider)
  return Object.keys(headers).length > 0 ? headers : undefined
}

/**
 * {@link serverWindowHeaders}, with any secret header whose value is not in
 * memory read from the credential store first. Settings keep a secret header's
 * name with a blank value; a provider copy that has not been filled in (or was
 * replaced by the settings copy) would otherwise send the probe without it and
 * get a 401, while the chat request, which the backend sends with the stored
 * value, works.
 */
export async function resolveServerWindowHeaders(
  provider: (ProbeProvider & { provider?: string }) | null | undefined
): Promise<Record<string, string> | undefined> {
  if (!provider) return undefined
  const rows = provider.custom_header ?? []
  const blank = rows.some((h) => h.secret && !(h.value ?? '').trim())
  if (!blank || !provider.provider) return serverWindowHeaders(provider)
  const stored = fillSecretHeaderValues(
    rows,
    await loadSecretHeaderValues(provider.provider)
  )
  return serverWindowHeaders({
    ...provider,
    // Only blanks are filled: a value already in memory is the newer one.
    custom_header: rows.map((h, i) =>
      h.secret && !(h.value ?? '').trim() ? stored[i] : h
    ),
  })
}

/** `http://host:port/props`, from a base URL that may end in `/v1`. */
export function propsUrl(baseUrl: string | null | undefined): string | null {
  if (!baseUrl) return null
  try {
    return `${new URL(baseUrl).origin}/props`
  } catch {
    return null
  }
}

/**
 * The server's model list, from the base URL as typed: `…/v1` gives
 * `…/v1/models`, and a bare address gets the `/v1` an OpenAI-compatible server
 * serves it under.
 */
export function modelsUrl(baseUrl: string | null | undefined): string | null {
  if (!baseUrl) return null
  try {
    const url = new URL(baseUrl)
    const path = url.pathname.replace(/\/+$/, '')
    return `${url.origin}${path || '/v1'}/models`
  } catch {
    return null
  }
}

/** The window out of a `/props` body, or null when it names none. */
export function parseServerWindow(props: unknown): number | null {
  if (!props || typeof props !== 'object') return null
  const body = props as Record<string, unknown>
  const defaults = body.default_generation_settings
  const fromDefaults =
    defaults && typeof defaults === 'object'
      ? usableContextValue((defaults as Record<string, unknown>).n_ctx)
      : null
  return fromDefaults ?? usableContextValue(body.n_ctx)
}

/**
 * The window of one model out of a model list (`max_model_len`).
 *
 * The entry for `modelId`, or the only entry when the list has just one: a
 * server that serves a single model does not mind what the chat calls it. More
 * than one entry and no match names nothing, rather than another model's.
 */
export function parseModelsWindow(
  list: unknown,
  modelId?: string | null
): number | null {
  if (!list || typeof list !== 'object') return null
  const data = (list as Record<string, unknown>).data
  if (!Array.isArray(data)) return null
  const entries = data.filter(
    (entry): entry is Record<string, unknown> =>
      !!entry && typeof entry === 'object'
  )
  const entry =
    entries.find((e) => modelId && e.id === modelId) ??
    (entries.length === 1 ? entries[0] : undefined)
  if (!entry) return null
  return listedEntryWindow(entry)
}

/**
 * The context LM Studio loaded a model with, out of its own model list: `data`
 * in `/api/v0/models`, `models` in the newer `/api/v1/models`. A model it has
 * not loaded names only its maximum, which is not what it will run in.
 */
export function parseLmStudioWindow(
  list: unknown,
  modelId?: string | null
): number | null {
  if (!list || typeof list !== 'object') return null
  const { data, models } = list as { data?: unknown; models?: unknown }
  for (const entry of [data, models].filter(Array.isArray).flat()) {
    if (!entry || typeof entry !== 'object') continue
    const e = entry as {
      id?: unknown
      key?: unknown
      loaded_context_length?: unknown
      loaded_instances?: { id?: unknown; config?: { context_length?: unknown } }[]
    }
    const instances = Array.isArray(e.loaded_instances) ? e.loaded_instances : []
    if (![e.id, e.key, ...instances.map((i) => i?.id)].includes(modelId)) continue
    return (
      usableContextValue(e.loaded_context_length) ??
      usableContextValue(instances[0]?.config?.context_length)
    )
  }
  return null
}

const TTL_MS = 60_000
const TIMEOUT_MS = 3_000
const cache = new Map<string, { at: number; tokens: number | null }>()
const inFlight = new Map<string, Promise<number | null>>()

/** Forget what was learned, for tests. */
export function resetServerWindowCache(): void {
  cache.clear()
  inFlight.clear()
}

/** Ask this server again at the next request, whatever it said a moment ago. */
export function forgetServerWindow(baseUrl: string | null | undefined): void {
  const models = modelsUrl(baseUrl)
  for (const key of cache.keys()) if (key.startsWith(`${models}|`)) cache.delete(key)
}

async function getJson(
  url: string,
  signal: AbortSignal,
  headers?: Record<string, string>
): Promise<unknown | null> {
  if (signal.aborted) return null
  try {
    const response = await providerFetch(url, {
      method: 'GET',
      ...(headers ? { headers } : {}),
      signal,
    })
    return response.ok ? await response.json() : null
  } catch {
    return null
  }
}

/**
 * Ask a local server for its window. Null when the endpoint is not local, did
 * not answer, or reports none; those are not errors, the card simply has no
 * size to show. Remembered for a minute, so a counter that renders often asks
 * once.
 */
export async function fetchServerWindow(
  baseUrl: string | null | undefined,
  modelId?: string | null,
  headers?: Record<string, string>
): Promise<number | null> {
  const props = propsUrl(baseUrl)
  const models = modelsUrl(baseUrl)
  if (!props || !models || endpointScope(baseUrl) === 'public') return null

  const key = `${models}|${modelId ?? ''}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.tokens
  const pending = inFlight.get(key)
  if (pending) return pending

  // One limit for all the questions: a message waits for the answer.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  const { signal } = controller
  const request = (async () => {
    const fromProps = parseServerWindow(await getJson(props, signal, headers))
    if (fromProps != null) return fromProps
    const listed = parseModelsWindow(await getJson(models, signal, headers), modelId)
    if (listed != null) return listed
    const { origin } = new URL(models)
    for (const path of ['/api/v0/models', '/api/v1/models']) {
      const loaded = parseLmStudioWindow(await getJson(origin + path, signal, headers), modelId)
      if (loaded != null) return loaded
    }
    return null
  })()
  inFlight.set(key, request)
  try {
    const tokens = await request
    cache.set(key, { at: Date.now(), tokens })
    return tokens
  } finally {
    clearTimeout(timer)
    inFlight.delete(key)
  }
}
