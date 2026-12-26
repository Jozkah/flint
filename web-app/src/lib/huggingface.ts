import i18n from '@/i18n'
import { invokeCommand as invoke } from '@/lib/backend'
import { mergeById, searchVariants } from '@/lib/huggingfaceSearch'

export { inferModalities, inferParameterCount } from '@/lib/huggingfaceTraits'

export type HuggingFaceFormat = 'gguf' | 'mlx' | 'all' | 'image' | 'video'

export type HuggingFaceFile = {
  name: string
  size?: number | null
  sha256?: string | null
}

export type HuggingFaceModel = {
  id: string
  author?: string | null
  sha?: string | null
  downloads: number
  likes: number
  gated: boolean
  private?: boolean
  disabled?: boolean
  tags: string[]
  pipelineTag?: string | null
  libraryName?: string | null
  createdAt?: string | null
  lastModified?: string | null
  cardData?: Record<string, unknown> | null
  /** `general.architecture` of the repository's GGUF, as Hugging Face reads it. */
  ggufArchitecture?: string | null
  files: HuggingFaceFile[]
}

export type HuggingFaceDownloadProgress = {
  taskId: string
  downloaded: number
  total?: number | null
  /** Set while the download waits to retry: milliseconds to the next attempt. */
  retryInMs?: number | null
  /** The failed attempt count behind `retryInMs`. */
  attempt?: number | null
}

type NativeResponse = {
  status: number
  statusText: string
  headers: Record<string, string>
  body: string
}

/**
 * Settles with `promise`, or rejects with an AbortError as soon as `signal`
 * aborts. The native request cannot be cancelled, so it runs to its end, but
 * a superseded caller stops waiting on it.
 */
export function raceAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  if (!signal) return promise
  const abortError = () => new DOMException('Aborted', 'AbortError')
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(abortError())
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

async function call<T>(
  action: 'search' | 'files' | 'readme' | 'gguf-header' | 'download' | 'cancel',
  payload: Record<string, unknown>,
  signal?: AbortSignal
): Promise<T> {
  const response = await raceAbort(invoke<NativeResponse>('provider_http_request', {
    request: {
      url: `flint://huggingface/${action}`,
      method: 'POST',
      headers: {},
      body: JSON.stringify(payload),
    },
  }), signal)
  if (response.status < 200 || response.status >= 300) {
    throw new Error(response.statusText || `Hugging Face request failed (${response.status})`)
  }
  return JSON.parse(response.body) as T
}

export async function searchHuggingFaceModels(
  query: string,
  token?: string,
  format: HuggingFaceFormat = 'gguf',
  limit?: number,
  signal?: AbortSignal
): Promise<HuggingFaceModel[]> {
  return call<HuggingFaceModel[]>('search', { query, token, format, limit }, signal)
}

/**
 * `searchHuggingFaceModels` for a query typed as words: also asks with the
 * words joined the way a repository id spells them, and merges the answers.
 * A variant that fails is dropped; only the query as typed can fail the search.
 */
export async function searchHuggingFaceModelsByWords(
  query: string,
  token?: string,
  format: HuggingFaceFormat = 'gguf',
  limit?: number,
  signal?: AbortSignal
): Promise<HuggingFaceModel[]> {
  const [typed, ...variants] = searchVariants(query)
  const first = searchHuggingFaceModels(typed, token, format, limit, signal)
  // `first` is awaited only after the variants settle; without this a fast
  // rejection is reported as unhandled in the meantime. The error still
  // surfaces at `await first`.
  first.catch(() => {})
  const rest = await Promise.allSettled(
    variants.map((variant) =>
      searchHuggingFaceModels(variant, token, format, limit, signal)
    )
  )
  return mergeById([
    await first,
    ...rest.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : [])),
  ])
}

export async function getHuggingFaceFiles(
  repo: string,
  token?: string,
  signal?: AbortSignal
): Promise<HuggingFaceFile[]> {
  return call<HuggingFaceFile[]>('files', { repo, token }, signal)
}

export async function getHuggingFaceReadme(
  repo: string,
  token?: string
): Promise<string> {
  return stripReadmeFrontmatter(await call<string>('readme', { repo, token }))
}

/** Drops the YAML metadata block a model card starts with; it is not prose. */
export function stripReadmeFrontmatter(markdown: string): string {
  return markdown
    .replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '')
    .trimStart()
}

/** The first megabyte of a GGUF file, which holds its architecture keys. */
export async function getHuggingFaceGgufHeader(
  repo: string,
  filename: string,
  token?: string
): Promise<Uint8Array> {
  const encoded = await call<string>('gguf-header', { repo, filename, token })
  const binary = atob(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export async function downloadHuggingFaceFile(args: {
  taskId: string
  repo: string
  filename: string
  expectedSize?: number | null
  expectedSha256?: string | null
  token?: string
  /** Commit sha or branch to download from; the default branch when absent. */
  revision?: string | null
  /** Bytes still to fetch for the whole bundle, for one up-front disk check. */
  bundleRemaining?: number
}): Promise<string> {
  return call<string>('download', args)
}

export async function cancelHuggingFaceDownload(taskId: string): Promise<void> {
  await call<null>('cancel', { taskId })
}

export function cleanHuggingFaceRepo(value: string): string {
  let text = value.trim()
  text = text.replace(/^https?:\/\/(www\.)?huggingface\.co\//i, '')
  text = text.replace(/^models\//i, '')
  text = text.split(/[?#]/)[0]
  const parts = text.split('/').filter(Boolean)
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : text
}

/**
 * Moves the repo whose id equals a pasted `owner/name` (or a Hugging Face URL
 * for it) to the front, so sorting by downloads cannot sink it below popular
 * near-matches. Case-insensitive; the other rows keep their order. A query
 * that is not an `owner/name` pair, or names no listed repo, changes nothing.
 */
export function pinExactRepo<T extends { id: string }>(
  models: T[],
  query: string
): T[] {
  const wanted = cleanHuggingFaceRepo(query).toLowerCase()
  if (!wanted.includes('/')) return models
  const at = models.findIndex((m) => m.id.toLowerCase() === wanted)
  if (at <= 0) return models
  return [models[at], ...models.slice(0, at), ...models.slice(at + 1)]
}

/**
 * The repository a `flint://models/huggingface/<owner>/<repo>` (or legacy
 * `jan://`) link names, or null when it names none. Strict on purpose: a link
 * arrives from outside the app, so anything that is not a plain owner/name
 * pair is ignored rather than passed on.
 */
export function repoFromDeepLink(link: string): string | null {
  let url: URL
  try {
    url = new URL(link)
  } catch {
    return null
  }
  if (url.hostname !== 'models') return null
  const parts = url.pathname.split('/').filter(Boolean)
  if (parts[0] === 'huggingface') parts.shift()
  if (parts.length !== 2) return null
  let repo: string
  try {
    repo = parts.map(decodeURIComponent).join('/')
  } catch {
    // Malformed percent-escape in a hand-crafted link.
    return null
  }
  return /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(repo) ? repo : null
}

export function quantizationFromFilename(filename: string): string | null {
  const upper = filename.toUpperCase()
  const known = [
    // Ternary and Q*_0 first: 'TQ1_0' contains 'Q1_0'.
    'TQ1_0', 'TQ2_0', 'Q1_0', 'Q2_0', 'MXFP4', 'NVFP4', 'IQ1_S', 'IQ1_M', 'IQ2_XXS', 'IQ2_XS', 'IQ2_S', 'IQ2_M',
    'IQ3_XXS', 'IQ3_XS', 'IQ3_S', 'IQ3_M', 'IQ4_XS', 'IQ4_NL',
    'Q2_K_S', 'Q2_K', 'Q3_K_S', 'Q3_K_M', 'Q3_K_L',
    'Q4_0', 'Q4_1', 'Q4_K_S', 'Q4_K_M', 'Q4_K_L',
    'Q5_0', 'Q5_1', 'Q5_K_S', 'Q5_K_M', 'Q5_K_L',
    'Q6_K', 'Q6_K_L', 'Q8_0', 'Q8_K', 'F16', 'F32', 'BF16',
  ]
  return known.find((q) => upper.includes(q)) ?? null
}

/** The `hub:quant.explain.*` key that describes a quantization. */
export function explainQuantizationKey(quant: string | null): string {
  const key = (k: string) => `hub:quant.explain.${k}`
  if (!quant) return key('unknown')
  const q = quant.toUpperCase()
  if (q === 'F32' || q === 'BF16' || q === 'F16') return key('full')
  if (q.startsWith('Q8')) return key('q8')
  if (q.startsWith('Q6')) return key('q6')
  if (q.startsWith('Q5')) return key('q5')
  if (q === 'Q4_K_M' || q === 'IQ4_XS' || q === 'Q4_K_L') return key('recommended')
  if (q.startsWith('Q4') || q.endsWith('FP4')) return key('q4')
  if (q.startsWith('Q3') || q.startsWith('IQ3')) return key('q3')
  if (q.startsWith('Q2') || q.startsWith('IQ2') || q.startsWith('IQ1') || q.startsWith('Q1') || q.startsWith('TQ')) return key('q2')
  return key('other')
}

/** One line on a quantization's quality and size, in the person's language. */
export function explainQuantization(quant: string | null): string {
  return i18n.t(explainQuantizationKey(quant))
}

export function quantPreference(quant: string | null): number {
  const q = quant?.toUpperCase() ?? ''
  if (q === 'Q5_K_M') return 110
  if (q === 'Q4_K_M') return 105
  if (q === 'IQ4_XS') return 100
  if (q === 'Q6_K') return 95
  if (q === 'Q5_K_S') return 90
  if (q === 'Q4_K_S') return 85
  if (q === 'Q8_0') return 80
  if (q.startsWith('Q4')) return 75
  if (q.startsWith('Q3') || q.startsWith('IQ3')) return 60
  if (q.startsWith('Q2') || q.startsWith('IQ2')) return 40
  if (q === 'F16' || q === 'BF16' || q === 'F32') return 30
  return 50
}

export type SplitInfo = { index: number; total: number; base: string }

export function splitInfo(filename: string): SplitInfo | null {
  const match = filename.match(/^(.*?)-(\d{5})-of-(\d{5})\.gguf$/i)
  if (!match) return null
  const index = Number(match[2])
  const total = Number(match[3])
  if (!Number.isFinite(index) || !Number.isFinite(total) || index < 1 || total < 2) return null
  return { index, total, base: match[1] }
}

export type HuggingFaceFileGroup = {
  id: string
  files: HuggingFaceFile[]
  primary: HuggingFaceFile
  quantization: string | null
  totalSize: number | null
  multipart: boolean
  kind: 'model' | 'mmproj' | 'draft'
}

/** A file's own name: no folders, shard number or extension. */
function ggufStem(name: string): string {
  const base = splitInfo(name)?.base ?? name.replace(/\.gguf$/i, '')
  return (base.split('/').pop() ?? base).toLowerCase()
}

/**
 * Importance matrices are GGUF files too, but hold no weights. Only a name
 * that starts or ends with the word is one: a model can carry it inside.
 */
function isImatrix(name: string): boolean {
  return /^imatrix([-_.]|$)|[-_.]imatrix$/.test(ggufStem(name))
}

/** Heads and drafts that only run beside a full model, whatever else is there. */
function isDraftName(name: string): boolean {
  const stem = ggufStem(name)
  return (
    /(^|\/)mtp\//i.test(name) ||
    /^mtp[-_.]/.test(stem) ||
    /(^|[-_.])(draft|eagle3?|dflash2?|dspark)([-_.]|$)/.test(stem) ||
    // Gemma 4's draft model is published as `<model>-assistant`.
    /gemma[-_.]?4.*[-_.]assistant([-_.]|$)/.test(stem)
  )
}

/**
 * Whether a file with `mtp` further into its name is a head for another file
 * of the repository. The name alone does not say: `Qwen3.6-27B-MTP-Q4_K_M` is
 * a full model with the extra layers built in. It is a head when the same
 * model is there without the tag, and is several times its size.
 */
function isMtpHead(file: HuggingFaceFile, files: HuggingFaceFile[]): boolean {
  const stem = ggufStem(file.name)
  const tag = /[-_.]mtp(?=[-_.]|$)/.exec(stem)
  if (!tag) return false
  const model = stem.slice(0, tag.index)
  const plain = files.filter((other) => {
    const name = ggufStem(other.name)
    return (
      !/(^|[-_.])mtp([-_.]|$)/.test(name) &&
      !isCompanionName(other.name) &&
      (name === model || /^[-_.]/.test(name.slice(model.length))) &&
      name.startsWith(model)
    )
  })
  if (!plain.length) return false
  const sizes = plain.map((other) => other.size).filter((n): n is number => typeof n === 'number')
  if (typeof file.size !== 'number' || !sizes.length) return true
  return file.size < Math.min(...sizes) / 2
}

function isCompanionName(name: string): boolean {
  return /mmproj/i.test(name) || isImatrix(name) || isDraftName(name)
}

function fileKind(file: HuggingFaceFile, files: HuggingFaceFile[]): HuggingFaceFileGroup['kind'] {
  if (/mmproj/i.test(file.name)) return 'mmproj'
  return isDraftName(file.name) || isMtpHead(file, files) ? 'draft' : 'model'
}

export function isGgufFile(file: HuggingFaceFile): boolean {
  return file.name.toLowerCase().endsWith('.gguf')
}

export function isMlxRuntimeFile(file: HuggingFaceFile): boolean {
  const lower = file.name.toLowerCase()
  if (lower.startsWith('.git') || lower.includes('/.git')) return false
  if (/\.(png|jpe?g|gif|webp|svg|md|pdf|zip|tar|gz)$/i.test(lower)) return false
  return /\.(safetensors|json|txt|model|tiktoken|jinja|yaml|yml)$/i.test(lower) ||
    /(^|\/)(tokenizer|vocab|merges|config|generation_config|special_tokens_map)(\.|$)/i.test(lower)
}

export function groupHuggingFaceFiles(files: HuggingFaceFile[]): HuggingFaceFileGroup[] {
  const groups = new Map<string, HuggingFaceFile[]>()
  const weights = files.filter((file) => isGgufFile(file) && !isImatrix(file.name))
  // Judged on the first shard, so a small last one cannot split the group.
  const kindOf = (file: HuggingFaceFile) => {
    const base = splitInfo(file.name)?.base
    const first = base ? weights.find((other) => splitInfo(other.name)?.base === base) : file
    return fileKind(first ?? file, weights)
  }
  for (const file of weights) {
    const split = splitInfo(file.name)
    const key = `${kindOf(file)}:${split ? split.base : file.name}`
    const list = groups.get(key) ?? []
    list.push(file)
    groups.set(key, list)
  }
  return [...groups.entries()].map(([id, grouped]) => {
    const sorted = [...grouped].sort((a, b) => {
      const ai = splitInfo(a.name)?.index ?? 0
      const bi = splitInfo(b.name)?.index ?? 0
      return ai - bi || a.name.localeCompare(b.name)
    })
    const knownSizes = sorted.map((f) => f.size).filter((n): n is number => typeof n === 'number')
    return {
      id,
      files: sorted,
      primary: sorted[0],
      quantization: quantizationFromFilename(sorted[0].name),
      totalSize: knownSizes.length === sorted.length ? knownSizes.reduce((a, b) => a + b, 0) : null,
      multipart: sorted.length > 1,
      kind: id.slice(0, id.indexOf(':')) as HuggingFaceFileGroup['kind'],
    }
  })
}

/**
 * Average bits stored per weight for the common GGUF quantizations, block
 * scales included. Used only to size a file whose length the listing did not
 * give, from its parameter count.
 */
const BITS_PER_WEIGHT: Array<[RegExp, number]> = [
  [/^Q1_0/, 1.125],
  [/^TQ1_0/, 1.69],
  [/^TQ2_0/, 2.06],
  [/^Q2_0/, 2.25],
  [/^MXFP4/, 4.25],
  [/^NVFP4/, 4.5],
  [/^IQ1/, 1.8],
  [/^(IQ2|Q2)/, 2.7],
  [/^(IQ3|Q3)/, 3.6],
  [/^(IQ4|Q4_K|Q4_1)/, 4.85],
  [/^Q4_0/, 4.5],
  [/^Q5/, 5.65],
  [/^Q6/, 6.6],
  [/^Q8/, 8.5],
  [/^(F16|BF16)/, 16],
  [/^F32/, 32],
]

export function approxWeightsBytes(
  parameterBillions: number | null,
  quantization: string | null
): number | null {
  if (!parameterBillions || parameterBillions <= 0 || !quantization) return null
  const key = quantization.toUpperCase()
  const bits = BITS_PER_WEIGHT.find(([pattern]) => pattern.test(key))?.[1]
  return bits ? (parameterBillions * 1e9 * bits) / 8 : null
}

/** Total size of an MLX repository's weight shards, or null if any size is unknown. */
export function mlxWeightsBytes(files: HuggingFaceFile[]): number | null {
  const shards = files.filter((file) => /\.safetensors$/i.test(file.name))
  if (!shards.length || shards.some((file) => typeof file.size !== 'number')) {
    return null
  }
  return shards.reduce((sum, file) => sum + (file.size ?? 0), 0)
}

export function chooseMmproj(groups: HuggingFaceFileGroup[]): HuggingFaceFileGroup | null {
  const mmproj = groups.filter((group) => group.kind === 'mmproj')
  return (
    mmproj.find((group) => /f16/i.test(group.primary.name)) ??
    mmproj.find((group) => /q8/i.test(group.primary.name)) ??
    mmproj[0] ??
    null
  )
}

export function chooseDraft(
  groups: HuggingFaceFileGroup[],
  model: HuggingFaceFileGroup
): HuggingFaceFileGroup | null {
  const drafts = groups.filter((group) => group.kind === 'draft')
  const quant = model.quantization?.toLowerCase()
  if (quant) {
    const sameQuant = drafts.find((group) => group.primary.name.toLowerCase().includes(quant))
    if (sameQuant) return sameQuant
  }
  return drafts[0] ?? null
}

export function modelIdForGroup(repo: string, group: HuggingFaceFileGroup): string {
  const raw = (splitInfo(group.primary.name)?.base ?? group.primary.name)
    .replace(/\.gguf$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `${repo}/${raw || 'model'}`
}

export function mlxModelId(repo: string): string {
  return repo
}

export function inferArchitecture(model: HuggingFaceModel): string | null {
  const haystack = [model.id, ...model.tags].join(' ').toLowerCase()
  const names = [
    'qwen3', 'qwen2', 'llama', 'gemma', 'mistral', 'mixtral', 'phi', 'deepseek',
    'command-r', 'yi', 'falcon', 'starcoder', 'codellama', 'granite', 'smollm',
  ]
  return names.find((name) => haystack.includes(name)) ?? null
}

/** Whether a repo's file list says how big its files are (a search result often does not). */
export function filesHaveSizes(files: HuggingFaceFile[]): boolean {
  return files.some((file) => (file.size ?? 0) > 0)
}

/**
 * What a Hub card may show for a repo's size and fit: `known`, `pending` while
 * sizes are still being fetched (a skeleton, never "Unknown size"), or
 * `unavailable` once they could not be had (nothing is shown rather than a
 * "Fit unknown" verdict).
 */
export function repoSizeState(
  files: HuggingFaceFile[],
  status: { loading: boolean; tried: boolean; failed: boolean }
): 'known' | 'pending' | 'unavailable' {
  if (filesHaveSizes(files)) return 'known'
  if (status.loading || (!status.tried && !status.failed)) return 'pending'
  return 'unavailable'
}

export function formatModelBytes(value?: number | null): string {
  if (!value || value <= 0)
    return i18n.t('uiLeftovers:unknownSize', { defaultValue: 'Unknown size' })
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let amount = value
  let unit = 0
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024
    unit += 1
  }
  return `${amount >= 10 || unit === 0 ? amount.toFixed(0) : amount.toFixed(1)} ${units[unit]}`
}

export function repoLooksMlx(model: HuggingFaceModel): boolean {
  const tags = model.tags.map((t) => t.toLowerCase())
  return tags.includes('mlx') || /(^|[-_/])mlx([-_/]|$)/i.test(model.id) || model.libraryName?.toLowerCase() === 'mlx'
}

export function repoLooksGguf(model: HuggingFaceModel): boolean {
  return model.tags.some((tag) => tag.toLowerCase() === 'gguf') || /gguf/i.test(model.id)
}
