import { providerModels as models } from '@/constants/models'
import { ModelCapabilities } from '@/types/models'
import {
  listedCapabilities,
  listedWithoutToolWord,
} from '@/lib/listedCapabilities'

/**
 * First model of a provider's built-in cloud catalogue.
 *
 * Local engines (llamacpp, mlx, any OpenAI-compatible server the user added)
 * have no catalogue here, so there is nothing to fall back to and this returns
 * undefined. It used to return `models.openai.models[0]`, which persisted
 * threads pairing a cloud model id such as `gpt-5` with `provider: 'llamacpp'`
 * — an id no local engine can serve. See janhq/jan#8007.
 */
export const defaultModel = (provider?: string): string | undefined => {
  if (!provider) return undefined
  const catalogue = models[provider as unknown as keyof typeof models]
  if (!catalogue) return undefined
  return (catalogue.models as unknown as string[])[0]
}

/**
 * The model id a new thread should carry, in order of trust: the model the user
 * actually selected, then the provider's own first model, then — only for a
 * provider with a built-in cloud catalogue — that catalogue's first entry.
 *
 * Returns undefined when none of those exist. Callers must treat that as "no
 * model to chat with yet" and refuse to create the thread rather than inventing
 * an id the provider cannot serve.
 */
export const resolveThreadModelId = (
  provider: string | undefined,
  selectedModelId: string | undefined,
  providerModelIds: readonly string[] = []
): string | undefined =>
  selectedModelId ?? providerModelIds[0] ?? defaultModel(provider)

/** The table's entry for a provider, or undefined where there is none. */
const tableOf = (providerName: string) =>
  models[providerName as unknown as keyof typeof models] as
    | { models: unknown; supportsToolCalls: unknown; supportsImages: unknown }
    | undefined

/** The provider's table lists this very model, so it can speak for it. */
const inTheTable = (providerName: string, modelId: string): boolean => {
  const listed = tableOf(providerName)?.models
  return Array.isArray(listed) && listed.includes(modelId)
}

/**
 * Determines model capabilities based on provider configuration from token.js
 * @param providerName - The provider name (e.g., 'openai', 'anthropic', 'openrouter')
 * @param modelId - The model ID to check capabilities for
 * @returns Array of model capabilities
 */
export const getModelCapabilities = (
  providerName: string,
  modelId: string
): string[] => {
  const table = tableOf(providerName)
  // An ability is a list of the models that have it, or `true` where every
  // model of the table does. A gateway's table lists no models, so its `true`
  // says nothing about any one of them.
  const has = (ability: unknown): boolean =>
    Array.isArray(ability)
      ? ability.includes(modelId)
      : ability === true && inTheTable(providerName, modelId)

  return [
    ModelCapabilities.COMPLETION,
    has(table?.supportsToolCalls) ? ModelCapabilities.TOOLS : undefined,
    has(table?.supportsImages) ? ModelCapabilities.VISION : undefined,
  ].filter(Boolean) as string[]
}

/** Engines that read what a model can do from its own file. */
const READS_THE_MODEL = new Set(['llamacpp', 'mlx'])

/** Names of models that write no replies, so none of them calls a tool. */
const WRITES_NO_REPLY =
  /embed|whisper|transcri|tts|speech|dall-e|imag(?:e|ine)|sora|video|moderation|rerank|realtime/i

/**
 * The capabilities a model fetched from (or added to) a provider starts with.
 *
 * The provider's list wins when it says anything (OpenRouter's
 * `supported_parameters`), then the bundled table for the models in it. Where
 * neither says whether a model calls tools (a server the user added, a gateway,
 * a model newer than the table) it starts with Tools on: without them Cowork
 * turns it away and Chat offers it nothing, in ways that did not point at the
 * toggle (RQA-015). A server that takes no tools after all says so on the first
 * message, and the reply goes on without them; the per-model toggle turns them
 * off for good.
 */
export const initialModelCapabilities = (
  providerName: string,
  modelId: string,
  listed: readonly string[] | null,
  silentOnTools = !listed
): string[] => {
  // A picture-only model (the gateway listed it as one and never as a chat
  // model) does not chat, so it must not start with Completion. Likewise a
  // decision-only model: it answers typed questions at /systemone.
  const chats =
    !listed ||
    listed.includes(ModelCapabilities.COMPLETION) ||
    !(
      listed.includes(ModelCapabilities.IMAGE_GENERATION) ||
      listed.includes(ModelCapabilities.DECISION)
    )
  const known = getModelCapabilities(providerName, modelId).filter(
    (c) => chats || c !== ModelCapabilities.COMPLETION
  )
  const nobodySaid =
    silentOnTools &&
    chats &&
    !READS_THE_MODEL.has(providerName) &&
    !inTheTable(providerName, modelId) &&
    !WRITES_NO_REPLY.test(modelId)
  return [
    ...new Set([
      ...known,
      ...(listed ?? []),
      ...(nobodySaid ? [ModelCapabilities.TOOLS] : []),
    ]),
  ]
}

/** The same for a model just added to `provider`, by hand or from its list. */
export const startingCapabilities = (
  provider: { provider: string; base_url?: string },
  modelId: string
): string[] => {
  const listed = listedCapabilities(provider.base_url, modelId)
  return initialModelCapabilities(
    provider.provider,
    modelId,
    listed,
    !listed || listedWithoutToolWord(provider.base_url, modelId)
  )
}

/**
 * This utility is to extract cortexso model description from README.md file
 * @returns
 */
export const extractDescription = (text?: string) => {
  if (!text) return text
  const normalizedText = removeYamlFrontMatter(text)
  const overviewPattern = /(?:##\s*Overview\s*\n)([\s\S]*?)(?=\n\s*##|$)/
  const matches = normalizedText?.match(overviewPattern)
  let extractedText =
    matches && matches[1]
      ? matches[1].trim()
      : normalizedText?.slice(0, 500).trim()

  // Remove image markdown syntax ![alt text](image-url)
  extractedText = extractedText?.replace(/!\[.*?\]\(.*?\)/g, '')

  // Remove <img> HTML tags
  extractedText = extractedText?.replace(/<img[^>]*>/g, '')

  return extractedText
}
/**
 * Remove YAML (HF metadata) front matter from content
 * @param content
 * @returns
 */
export const removeYamlFrontMatter = (content: string): string => {
  return content.replace(/^---\n([\s\S]*?)\n---\n/, '')
}

/**
 * Extract model name from repo path, e.g. cortexso/tinyllama -> tinyllama
 * @param modelId
 * @returns
 */
export const extractModelName = (model?: string) => {
  return model?.split('/')[1] ?? model
}

/**
 * Extract model name from repo path, e.g. https://huggingface.co/cortexso/tinyllama -> cortexso/tinyllama
 * @param modelId
 * @returns
 */
export const extractModelRepo = (model?: string) => {
  return model?.replace('https://huggingface.co/', '')
}

export const selectDefaultQuant = <T extends { model_id: string }>(
  quants: T[] | undefined,
  preferred: readonly string[]
): T | undefined => {
  if (!quants?.length) return undefined
  return (
    quants.find((q) =>
      preferred.some((p) => q.model_id.toLowerCase().includes(p))
    ) ?? quants[0]
  )
}

export const extractQuantLabel = (modelId?: string): string | null => {
  if (!modelId) return null
  const match = modelId.match(
    /(IQ\d+(?:_[A-Z0-9]+)+|Q\d+(?:_[A-Z0-9]+)*|BF16|F16|F32)(?:[-_.][^-_.]*)?$/i
  )
  return match ? match[1].toUpperCase() : null
}
