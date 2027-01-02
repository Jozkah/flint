/**
 * Capabilities a provider put in its model list.
 *
 * OpenRouter (and gateways built on its schema) describe every model with
 * `supported_parameters` (`tools`, `tool_choice`, ...) and
 * `architecture.input_modalities` (`text`, `image`, ...). Reading the list used
 * to keep the ids only, so every fetched model started with just `completion`
 * and the user had to turn tools and vision on by hand. Other services say the
 * same in words of their own. A provider that lists no such metadata yields
 * nothing here and the caller keeps its default.
 *
 * Kept in memory per endpoint and model: it is read right after the fetch that
 * filled it.
 */

import { EFFORT_LEVELS, type EffortLevel } from '@/lib/modelEffort'

const table = new Map<string, string[]>()
/** The reasoning efforts an entry named for its model. */
const efforts = new Map<string, EffortLevel[]>()
/** Models described in `table` by an entry with no word on tools. */
const silentOnTools = new Set<string>()

function keyOf(baseUrl: string, modelId: string): string {
  return `${baseUrl.trim().replace(/\/+$/, '')}|${modelId}`
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : []
}

/** `task` values (`text-to-image`, `image-generation`, ...) of a picture model. */
function isPictureTask(task: unknown): boolean {
  return (
    typeof task === 'string' &&
    /(?:text|image)[-_ ]?to[-_ ]?image|image[-_ ]?generation/i.test(task.trim())
  )
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

const modalitiesOf = (e: Record<string, unknown>): string[] =>
  strings(record(e.architecture).input_modalities)

/**
 * Whether an entry says its model calls tools, or undefined where it does not
 * say. llama-server describes what its models read (`architecture`) and never
 * mentions tools: read as "no tools", every model taken from its list was
 * turned away by Cowork.
 */
function saysTools(e: Record<string, unknown>): boolean | undefined {
  // OpenRouter lists the parameters a model takes, Poe its features.
  for (const list of [e.supported_parameters, e.supported_features]) {
    if (Array.isArray(list) && (list.length > 0 || modalitiesOf(e).length > 0))
      return list.includes('tools') || list.includes('tool_choice')
  }
  // Requesty and Mistral say yes or no.
  for (const flag of [e.supports_tool_calling, record(e.capabilities).function_calling]) {
    if (typeof flag === 'boolean') return flag
  }
  // Hugging Face's router says it for each host that runs the model.
  const hosts = (Array.isArray(e.providers) ? e.providers : [])
    .map((host) => record(host).supports_tools)
    .filter((says) => typeof says === 'boolean')
  return hosts.length > 0 ? hosts.includes(true) : undefined
}

/**
 * The efforts an entry says its model takes: OpenRouter under `reasoning`,
 * other gateways as `reasoning_effort_levels`. Levels Flint has no stop for
 * (`none`, `minimal`, `max`) are left out.
 */
function saysEfforts(e: Record<string, unknown>): EffortLevel[] {
  const named = [
    ...strings(record(e.reasoning).supported_efforts),
    ...strings(e.reasoning_effort_levels),
  ]
  return EFFORT_LEVELS.filter((level) => named.includes(level))
}

/** `tools` and `vision` for one `/models` entry, or null when it says nothing. */
export function listedEntryCapabilities(entry: unknown): string[] | null {
  if (!entry || typeof entry !== 'object') return null
  const e = entry as Record<string, unknown>
  const tools = saysTools(e)
  const modalities = modalitiesOf(e)
  // Requesty (and gateways shaped like it) put one boolean per ability on the
  // entry instead: `supports_tool_calling`, `supports_vision`,
  // `supports_image_generation`. A flag that is absent says nothing; a flag
  // that is `false` says no.
  // A server that names the model's task says what it is for: a picture task
  // means a picture-only model, which the chat pickers leave out.
  if (isPictureTask(e.task ?? e.pipeline_tag)) return [...IMAGE_ONLY_CAPABILITIES]
  const flags = ['supports_tool_calling', 'supports_vision', 'supports_image_generation']
  const flagged = flags.some((f) => typeof e[f] === 'boolean')
  if (tools === undefined && modalities.length === 0 && !flagged) return null
  const out: string[] = []
  if (tools) out.push('tools')
  if (
    modalities.includes('image') ||
    e.supports_vision === true ||
    record(e.capabilities).vision === true
  )
    out.push('vision')
  // A chat model that can also draw: it keeps chatting, so say so explicitly
  // (see `initialModelCapabilities`, which drops chat for picture-only models).
  if (e.supports_image_generation === true) out.push('image_generation', 'completion')
  return out
}

/** The capabilities of a model a gateway lists only as a picture model. */
export const IMAGE_ONLY_CAPABILITIES: readonly string[] = ['image_generation']

/**
 * Remember the models a gateway's picture list named (Requesty's
 * `/models/image`). They make pictures and do not chat.
 */
export function recordListedImageModels(
  baseUrl: string | null | undefined,
  payload: unknown
): string[] {
  if (!baseUrl || !payload || typeof payload !== 'object') return []
  const record = payload as Record<string, unknown>
  const list = Array.isArray(payload) ? payload : record.data
  if (!Array.isArray(list)) return []
  const ids: string[] = []
  for (const entry of list) {
    const id =
      typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object'
          ? ((entry as Record<string, unknown>).id as unknown)
          : undefined
    if (typeof id !== 'string' || !id.trim()) continue
    ids.push(id.trim())
    // A model also in the chat list with image support already says it can chat.
    const known = table.get(keyOf(baseUrl, id.trim()))
    table.set(
      keyOf(baseUrl, id.trim()),
      known?.includes('completion') ? known : [...IMAGE_ONLY_CAPABILITIES]
    )
  }
  return [...new Set(ids)]
}

/** The capabilities of a model a gateway lists only as a decision model. */
export const DECISION_ONLY_CAPABILITIES: readonly string[] = ['decision']

/**
 * Remember the models a gateway's decision list named (Requesty's
 * `/models/decision`, already limited to what the key may use). They answer
 * typed questions and do not chat.
 */
export function recordListedDecisionModels(
  baseUrl: string | null | undefined,
  payload: unknown
): string[] {
  if (!baseUrl || !payload || typeof payload !== 'object') return []
  const record = payload as Record<string, unknown>
  const list = Array.isArray(payload) ? payload : record.data
  if (!Array.isArray(list)) return []
  const ids: string[] = []
  for (const entry of list) {
    const id =
      typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object'
          ? ((entry as Record<string, unknown>).id as unknown)
          : undefined
    if (typeof id !== 'string' || !id.trim()) continue
    ids.push(id.trim())
    // The same id in the chat list chats too; it only gains the decision tag.
    const known = table.get(keyOf(baseUrl, id.trim()))
    table.set(
      keyOf(baseUrl, id.trim()),
      known?.includes('completion')
        ? [...known, ...DECISION_ONLY_CAPABILITIES]
        : [...DECISION_ONLY_CAPABILITIES]
    )
  }
  return [...new Set(ids)]
}

/** Remember the capabilities a `/models` payload named. */
export function recordListedCapabilities(
  baseUrl: string | null | undefined,
  payload: unknown
): void {
  if (!baseUrl || !payload || typeof payload !== 'object') return
  const record = payload as Record<string, unknown>
  const lists = [Array.isArray(payload) ? payload : record.data, record.models]
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue
      const item = entry as Record<string, unknown>
      const id = item.id ?? item.model ?? item.name
      const caps = listedEntryCapabilities(entry)
      if (typeof id !== 'string' || !id.trim()) continue
      const key = keyOf(baseUrl, id.trim())
      const levels = saysEfforts(item)
      if (levels.length > 0) efforts.set(key, levels)
      else efforts.delete(key)
      if (caps == null) continue
      table.set(key, caps)
      if (saysTools(item) === undefined) silentOnTools.add(key)
      else silentOnTools.delete(key)
    }
  }
}

/** Extra capabilities (`tools`, `vision`) the endpoint listed for a model, or null. */
export function listedCapabilities(
  baseUrl: string | null | undefined,
  modelId: string | null | undefined
): string[] | null {
  if (!baseUrl || !modelId) return null
  return table.get(keyOf(baseUrl, modelId)) ?? null
}

/** The reasoning efforts the endpoint listed for a model, if it named any. */
export function listedEfforts(
  baseUrl: string | null | undefined,
  modelId: string | null | undefined
): EffortLevel[] | undefined {
  if (!baseUrl || !modelId) return undefined
  return efforts.get(keyOf(baseUrl, modelId))
}

/** The endpoint described the model and left open whether it calls tools. */
export function listedWithoutToolWord(
  baseUrl: string | null | undefined,
  modelId: string | null | undefined
): boolean {
  return !!baseUrl && !!modelId && silentOnTools.has(keyOf(baseUrl, modelId))
}

/** Forget everything, for tests. */
export function resetListedCapabilities(): void {
  table.clear()
  efforts.clear()
  silentOnTools.clear()
}
