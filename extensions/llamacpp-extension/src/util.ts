import { logger } from '@janhq/core'
import type { SpecDraftKind } from '@janhq/core'
import type {
  TemplateKwarg,
  TemplateKwargType,
} from '@janhq/tauri-plugin-llamacpp-api'
import {
  getBackendSecret,
  getBackendSetting,
  setBackendSetting,
} from './backend-settings'

// Zustand proxy state structure
interface ProxyState {
  proxyEnabled: boolean
  proxyUrl: string
  proxyUsername: string
  proxyPassword: string
  proxyIgnoreSSL: boolean
  verifyProxySSL: boolean
  verifyProxyHostSSL: boolean
  verifyPeerSSL: boolean
  verifyHostSSL: boolean
  noProxy: string
}

const DEFAULT_EMBEDDING_MODEL_KEY = 'default-embedding-model'

// The web-app's useDefaultEmbeddingModel store persists this key through
// the Rust settings backend (settings_get/settings_set -> settings.json),
// not webview localStorage, on desktop. Read/write the same backend so this
// extension sees the model the user actually picked in Settings; localStorage
// is only a fallback for `dev:web` (no Tauri shell).
async function readDefaultEmbeddingModelRaw(): Promise<string | null> {
  return getBackendSetting(DEFAULT_EMBEDDING_MODEL_KEY)
}

export async function getDefaultEmbeddingModelId(
  provider: string = 'llamacpp'
): Promise<string | undefined> {
  try {
    const raw = await readDefaultEmbeddingModelRaw()
    if (!raw) return undefined
    const parsed = JSON.parse(raw)
    const map = parsed?.state?.defaultByProvider
    const id = map && map[provider]
    return typeof id === 'string' && id.length > 0 ? id : undefined
  } catch {
    return undefined
  }
}

/** Whether the user cleared the default, which the web app stores as `''`. */
export async function isDefaultEmbeddingModelCleared(
  provider: string = 'llamacpp'
): Promise<boolean> {
  try {
    const raw = await readDefaultEmbeddingModelRaw()
    return !!raw && JSON.parse(raw)?.state?.defaultByProvider?.[provider] === ''
  } catch {
    return false
  }
}

export async function setDefaultEmbeddingModelId(
  provider: string,
  modelId: string
) {
  try {
    const raw = await readDefaultEmbeddingModelRaw()
    const parsed = raw ? JSON.parse(raw) : { state: {}, version: 0 }
    const state = parsed.state ?? {}
    const map = state.defaultByProvider ?? {}
    map[provider] = modelId
    parsed.state = { ...state, defaultByProvider: map }
    if (parsed.version === undefined) parsed.version = 0
    const serialized = JSON.stringify(parsed)
    await setBackendSetting(DEFAULT_EMBEDDING_MODEL_KEY, serialized)
  } catch {
    /* non-fatal */
  }
}

export async function getProxyConfig(): Promise<Record<
  string,
  string | string[] | boolean
> | null> {
  try {
    const proxyConfigString = await getBackendSetting('setting-proxy-config')
    if (!proxyConfigString) {
      return null
    }

    const proxyConfigData = JSON.parse(proxyConfigString)

    const proxyState: ProxyState = proxyConfigData?.state

    // Only return proxy config if proxy is enabled
    if (!proxyState || !proxyState.proxyEnabled || !proxyState.proxyUrl) {
      return null
    }

    const proxyConfig: Record<string, string | string[] | boolean> = {
      url: proxyState.proxyUrl,
    }

    // Add username/password if both are provided. The password lives in the
    // OS keyring (`proxy-password`), not the settings blob; a blob written by
    // an older build may still carry it until it is migrated.
    const proxyPassword =
      (await getBackendSecret('proxy-password')) || proxyState.proxyPassword
    if (proxyState.proxyUsername && proxyPassword) {
      proxyConfig.username = proxyState.proxyUsername
      proxyConfig.password = proxyPassword
    }

    // Parse no_proxy list if provided
    if (proxyState.noProxy) {
      const noProxyList = proxyState.noProxy
        .split(',')
        .map((s: string) => s.trim())
        .filter((s: string) => s.length > 0)

      if (noProxyList.length > 0) {
        proxyConfig.no_proxy = noProxyList
      }
    }

    // Add SSL verification settings
    proxyConfig.ignore_ssl = proxyState.proxyIgnoreSSL
    proxyConfig.verify_proxy_ssl = proxyState.verifyProxySSL
    proxyConfig.verify_proxy_host_ssl = proxyState.verifyProxyHostSSL
    proxyConfig.verify_peer_ssl = proxyState.verifyPeerSSL
    proxyConfig.verify_host_ssl = proxyState.verifyHostSSL

    logger.info('Using proxy configuration:', {
      url: proxyState.proxyUrl,
      hasAuth: !!(proxyConfig.username && proxyConfig.password),
      noProxyCount: proxyConfig.no_proxy
        ? (proxyConfig.no_proxy as string[]).length
        : 0,
      ignoreSSL: proxyState.proxyIgnoreSSL,
      verifyProxySSL: proxyState.verifyProxySSL,
      verifyProxyHostSSL: proxyState.verifyProxyHostSSL,
      verifyPeerSSL: proxyState.verifyPeerSSL,
      verifyHostSSL: proxyState.verifyHostSSL,
    })

    return proxyConfig
  } catch (error) {
    logger.error('Failed to parse proxy configuration:', error)
    if (error instanceof SyntaxError) {
      // JSON parsing error - return null
      return null
    }
    // Other errors (like missing state) - throw
    throw error
  }
}

// --- Embedding batching helpers ---

/**
 * Whether a GGUF chat template handles tools. Templates name them in several
 * ways -- a `tools` variable, `tool_calls` on messages, a `tool_response`
 * role, Mistral's [AVAILABLE_TOOLS] -- and merged or re-quantised models often
 * keep a template that only uses one of them.
 */
export function chatTemplateSupportsTools(template: unknown): boolean {
  return (
    typeof template === 'string' &&
    /tools|tool_calls?|tool_response/i.test(template)
  )
}

export type EmbedBatch = { batch: string[]; offset: number }
export type EmbedUsage = { prompt_tokens?: number; total_tokens?: number }
export type EmbedData = { embedding: number[]; index: number }

export type EmbedBatchResult = {
  data: EmbedData[]
  usage?: EmbedUsage
}

// Embedding batching constants
const DEFAULT_CHARS_PER_TOKEN = 3
const UBATCH_SAFETY_MARGIN = 0.5

const EMBEDDING_GGUF_ARCHS = new Set([
  'bert',
  'nomic-bert',
  'nomic-bert-moe',
  'jina-bert-v2',
  'jina-bert-v3',
  'xlm-roberta',
  'mpnet',
  't5encoder',
])

export function detectEmbeddingFromGgufMeta(
  meta: Record<string, unknown> | undefined
): boolean {
  if (!meta) return false
  const arch = meta['general.architecture']
  if (typeof arch !== 'string') return false
  if (EMBEDDING_GGUF_ARCHS.has(arch)) return true
  if (arch.toLowerCase().includes('embed')) return true
  const raw = meta[`${arch}.pooling_type`]
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.length > 0
        ? Number(raw)
        : NaN
  return Number.isFinite(n) && n > 0
}

/**
 * Which speculative-decoding flavour a draft gguf implements.
 *
 * `general.architecture` is authoritative -- llama.cpp registers `eagle3` and
 * `dflash` as their own architectures (llama-arch.cpp), and a draft with any
 * other architecture is an MTP head. DSpark is DFlash plus a Markov head, so
 * only `hasMarkovHead` separates those two; `hint` (the catalog's file naming)
 * is the fallback for when the tensor could not be read at all.
 */
export function resolveSpecDraftKind(
  meta: Record<string, unknown> | undefined,
  opts: { hasMarkovHead?: boolean; hint?: SpecDraftKind } = {}
): SpecDraftKind {
  const arch = meta?.['general.architecture']
  if (arch === 'eagle3') return 'eagle3'
  if (arch === 'dflash') {
    const isDspark = opts.hasMarkovHead ?? opts.hint === 'dspark'
    return isDspark ? 'dspark' : 'dflash'
  }
  return 'mtp'
}

/**
 * The number of MoE experts a GGUF declares (`<arch>.expert_count`), or 0 for
 * a dense model. Only the model's own architecture is read: unlike the MTP
 * suffix scan, a false positive here makes llama.cpp refuse the load when the
 * MoE cache is set, while a false negative only skips the cache.
 */
export function detectExpertCountFromGgufMeta(
  meta: Record<string, unknown> | undefined
): number {
  if (!meta) return 0
  const arch = meta['general.architecture']
  if (typeof arch !== 'string' || arch.length === 0) return 0
  const raw = meta[`${arch}.expert_count`]
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.length > 0
        ? Number(raw)
        : NaN
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

export function detectMtpLayersFromGgufMeta(
  meta: Record<string, unknown> | undefined
): number {
  if (!meta) return 0
  const tryParse = (raw: unknown): number => {
    const n =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.length > 0
          ? Number(raw)
          : NaN
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  }
  const arch = meta['general.architecture']
  if (typeof arch === 'string' && arch.length > 0) {
    const n = tryParse(meta[`${arch}.nextn_predict_layers`])
    if (n > 0) return n
  }
  for (const [key, value] of Object.entries(meta)) {
    if (key.endsWith('.nextn_predict_layers')) {
      const n = tryParse(value)
      if (n > 0) return n
    }
  }
  return 0
}

const TEMPLATE_KWARG_RE =
  /\{%-?\s*set\s+([A-Za-z_]\w*)\s*=\s*\1\s*\|\s*default\(\s*([^)]*?)\s*\)/g

function parseJinjaDefault(raw: string): {
  type: TemplateKwargType
  value: boolean | number | string
} {
  const trimmed = raw.trim()
  if (trimmed === 'true' || trimmed === 'false') {
    return { type: 'boolean', value: trimmed === 'true' }
  }
  const quoted = trimmed.match(/^(['"])(.*)\1$/)
  if (quoted) {
    return { type: 'string', value: quoted[2] }
  }
  const n = Number(trimmed)
  if (trimmed.length > 0 && Number.isFinite(n)) {
    return { type: 'number', value: n }
  }
  return { type: 'string', value: trimmed }
}

/**
 * Extract chat-template kwargs a GGUF's embedded jinja template accepts. Matches
 * the self-defaulting idiom `{%- set X = X | default(<v>) -%}`, from which the
 * kwarg's control type is inferred. `enable_thinking` is owned by the reasoning
 * control and is intentionally excluded from the generic list.
 */
export function detectTemplateKwargsFromChatTemplate(
  template: unknown
): TemplateKwarg[] {
  if (typeof template !== 'string' || template.length === 0) return []
  const seen = new Set<string>()
  const out: TemplateKwarg[] = []
  const re = new RegExp(TEMPLATE_KWARG_RE.source, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(template)) !== null) {
    const name = m[1]
    if (name === 'enable_thinking' || seen.has(name)) continue
    seen.add(name)
    const { type, value } = parseJinjaDefault(m[2])
    out.push({ name, type, default: value })
  }
  return out
}

export function estimateTokensFromText(text: string, charsPerToken = DEFAULT_CHARS_PER_TOKEN): number {
  return Math.max(1, Math.ceil(text.length / Math.max(charsPerToken, 1)))
}

export function truncateToTokenBudget(
  text: string,
  maxTokens: number,
  charsPerToken = DEFAULT_CHARS_PER_TOKEN
): string {
  const cpt = Math.max(charsPerToken, 1)
  const maxChars = Math.max(1, maxTokens) * cpt
  if (text.length <= maxChars) return text
  return text.slice(0, maxChars)
}

export function buildEmbedBatches(
  inputs: string[],
  ubatchSize: number,
  charsPerToken = DEFAULT_CHARS_PER_TOKEN
): EmbedBatch[] {
  const minUbatchSize = Math.ceil(1 / UBATCH_SAFETY_MARGIN)
  if (ubatchSize < minUbatchSize) {
    throw new Error(
      `ubatch_size (${ubatchSize}) is too small. Minimum required: ${minUbatchSize}`
    )
  }

  const safeLimit = Math.floor(ubatchSize * UBATCH_SAFETY_MARGIN)

  const batches: EmbedBatch[] = []
  let current: string[] = []
  let currentTokens = 0
  let offset = 0

  const push = () => {
    if (current.length) {
      batches.push({ batch: current, offset })
      offset += current.length
      current = []
      currentTokens = 0
    }
  }

  for (const raw of inputs) {
    const text =
      estimateTokensFromText(raw, charsPerToken) > safeLimit
        ? truncateToTokenBudget(raw, safeLimit, charsPerToken)
        : raw
    const estTokens = estimateTokensFromText(text, charsPerToken)

    if (currentTokens + estTokens > safeLimit && current.length) {
      push()
    }

    current.push(text)
    currentTokens += estTokens
  }

  push()

  if (batches.some(b => b.batch.length === 0)) {
    throw new Error('Internal error: empty batch detected')
  }

  return batches
}

export function mergeEmbedResponses(
  model: string,
  batchResults: Array<{ result: EmbedBatchResult; offset: number }>
) {
  const aggregated = {
    model,
    object: 'list',
    usage: { prompt_tokens: 0, total_tokens: 0 },
    data: [] as EmbedData[],
  }

  for (const { result, offset } of batchResults) {
    aggregated.usage.prompt_tokens += result.usage?.prompt_tokens ?? 0
    aggregated.usage.total_tokens += result.usage?.total_tokens ?? 0
    for (const item of result.data || []) {
      aggregated.data.push({ ...item, index: item.index + offset })
    }
  }

  return aggregated
}

/**
 * What is wrong with a model file before loading it, or null when it looks
 * usable. A partial download leaves a file that exists but is shorter than it
 * should be, and loading it fails with an error that does not say why.
 */
export function modelFileProblem(file: {
  label: string
  path: string
  exists: boolean
  /** The read was refused (outside the folders Flint may read), not missing. */
  denied?: boolean
  size?: number
  expectedSize?: number
}): string | null {
  if (!file.exists && file.denied) {
    return `Flint is not allowed to read the ${file.label} file: ${file.path}. Add the folder with the Add folder button in the import dialog to grant access, then start the model again.`
  }
  if (!file.exists) {
    return `The ${file.label} file is missing: ${file.path}. It may have been moved, deleted or never finished downloading.`
  }
  if (
    typeof file.size === 'number' &&
    typeof file.expectedSize === 'number' &&
    file.expectedSize > 0 &&
    file.size < file.expectedSize
  ) {
    return `The ${file.label} file is incomplete (${file.size} of ${file.expectedSize} bytes): ${file.path}. Download it again.`
  }
  return null
}

/**
 * Throws when a computed file digest differs from the one the import was
 * given. Case and surrounding whitespace do not matter; a blank expected
 * value means nothing was supplied and is not checked.
 */
export function assertSha256Matches(
  label: string,
  expected: string | undefined,
  actual: string
): void {
  const want = expected?.trim().toLowerCase()
  if (!want) return
  if (want !== actual.trim().toLowerCase()) {
    throw new Error(
      `SHA-256 mismatch for the ${label} file: expected ${want}, got ${actual.toLowerCase()}. The file is corrupt or not the one requested.`
    )
  }
}

/**
 * The first shard of a split GGUF, whichever shard was given. llama.cpp loads
 * a split model from shard 1 and finds the rest itself, so a model must be
 * registered under that file. A path that is not a split file, or is shard 1
 * already, comes back unchanged.
 */
export function ggufFirstShardPath(path: string): string {
  const m = /^(.*)-(\d{5})-of-(\d{5})(\.gguf)$/i.exec(path)
  if (!m) return path
  const total = parseInt(m[3], 10)
  if (!Number.isFinite(total) || total < 2 || total > 999) return path
  return `${m[1]}-00001-of-${m[3]}${m[4]}`
}

/**
 * Paths of every shard of a split GGUF (`name-00001-of-00005.gguf`), the
 * given path included. A path that is not a split file returns `[path]`.
 */
export function ggufShardPaths(path: string): string[] {
  const m = /^(.*)-(\d{5})-of-(\d{5})(\.gguf)$/i.exec(path)
  if (!m) return [path]
  const total = parseInt(m[3], 10)
  if (!Number.isFinite(total) || total < 2 || total > 999) return [path]
  const out: string[] = []
  for (let n = 1; n <= total; n++) {
    out.push(`${m[1]}-${String(n).padStart(5, '0')}-of-${m[3]}${m[4]}`)
  }
  return out
}

/**
 * Strict rule for NEW model ids (import, rename target): alphanumerics and
 * `/ _ - .` only, no empty or dot segments, no trailing dots, no Windows
 * device names.
 */
export function isValidModelId(id: unknown): id is string {
  if (typeof id !== 'string') return false
  if (!/^[a-zA-Z0-9/_\-\.]+$/.test(id)) return false

  return id
    .split('/')
    .every(
      (s) =>
        s !== '' &&
        s !== '.' &&
        s !== '..' &&
        !s.endsWith('.') &&
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(s)
    )
}

/**
 * Loose safety rule for ids that already exist on disk (delete, abort, rename
 * source): old oddly named models stay manageable, but the id can never leave
 * the models folder. Accepts `\` as a separator.
 */
export function isSafeModelRef(id: unknown): id is string {
  if (typeof id !== 'string' || id === '' || id.includes('\0')) return false
  if (id.startsWith('/') || id.startsWith('\\')) return false
  if (/^[a-zA-Z]:/.test(id)) return false
  return id.split(/[\\/]/).every((s) => s !== '' && s !== '.' && s !== '..')
}

/**
 * The legacy `auto_unload` value out of a settings snapshot. Read before
 * `registerSettings`, which drops keys that no longer exist in SETTINGS, so
 * reading it afterwards always found nothing and the migration never ran.
 */
export function legacyAutoUnload(
  settings: ReadonlyArray<{ key?: string; controllerProps?: { value?: unknown } }>
): boolean | undefined {
  const v = settings.find((s) => s.key === 'auto_unload')?.controllerProps?.value
  return typeof v === 'boolean' ? v : undefined
}

/** `auto_unload` true kept one model loaded; false meant unlimited (0). */
export function modelsMaxFromAutoUnload(old: boolean): string {
  return old ? '1' : '0'
}

/**
 * Runs async jobs one at a time, in the order they were queued. A job that
 * throws does not stop the ones behind it; its error goes to its own caller.
 */
export function createSerialRunner(): <T>(job: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(job: () => Promise<T>): Promise<T> => {
    const run = tail.then(job, job)
    tail = run.catch(() => undefined)
    return run
  }
}
