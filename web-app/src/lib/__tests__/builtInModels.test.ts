import { describe, expect, it } from 'vitest'
import { providerModels } from '@/constants/models'
import { predefinedProviders } from '@/constants/providers'
import { getModelCapabilities, resolveThreadModelId } from '../models'

/**
 * Models the services themselves say they no longer run (their deprecation
 * pages and public model lists, read on 2026-12-24). A list that still offers
 * one hands the user a model whose every message is refused.
 */
const GONE: Record<string, string[]> = {
  openai: ['gpt-5', 'gpt-5-mini'],
  gemini: ['gemini-4-argon', 'gemini-2.5-pro', 'gemini-2.5-flash'],
  groq: [
    'meta-llama/llama-4-maverick-17b-128e-instruct',
    'meta-llama/llama-4-scout-17b-16e-instruct',
    'llama-3.3-70b-versatile',
    'llama-3.1-8b-instant',
    'moonshotai/kimi-k2-instruct-0905',
  ],
  nvidia: [
    'deepseek/deepseek-v4.1-flash',
    'google/gemma-4-31b-it',
    'moonshotai/kimi-k2.5',
    'minimaxai/minimax-m2.5',
    'z-ai/glm5',
  ],
  together: [
    'deepseek-ai/DeepSeek-V4-Pro-0813',
    'MiniMaxAI/MiniMax-M3',
    'openai/gpt-oss-120b',
    'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    'Qwen/Qwen3.6-Plus',
  ],
  sambanova: ['DeepSeek-V3.2', 'DeepSeek-V3.1', 'MiniMax-M3', 'Meta-Llama-3.3-70B-Instruct'],
  fireworks: ['accounts/fireworks/models/deepseek-v3p1'],
  moonshot: ['kimi-k2.6'],
  openrouter: ['deepseek/deepseek-r1:free', 'qwen/qwen3-30b-a3b:free'],
  huggingface: ['moonshotai/Kimi-K2-Instruct:groq'],
  bedrock: [
    // The id lacks its date and version, so no endpoint knows it.
    'anthropic.claude-haiku-4-5',
    'cohere.command-r-plus-v1:0',
    'cohere.command-r-v1:0',
    'meta.llama3-70b-instruct-v1:0',
    'meta.llama3-8b-instruct-v1:0',
    'amazon.titan-text-express-v1',
  ],
}

const inTheTable = (provider: string): string[] => {
  const models: unknown = providerModels[provider as keyof typeof providerModels]?.models
  return Array.isArray(models) ? (models as string[]) : []
}
const inTheEntry = (provider: string): string[] =>
  (predefinedProviders.find((p) => p.provider === provider)?.models ?? []).map((m) => m.id)

/** What a user who never touched the list can pick, first entry first. */
const offered = (provider: string): string[] =>
  inTheTable(provider).length > 0 ? inTheTable(provider) : inTheEntry(provider)

describe('built-in models', () => {
  it.each(Object.entries(GONE))('%s: no model it has taken off', (provider, gone) => {
    const listed = [...inTheTable(provider), ...inTheEntry(provider)]
    expect(listed.length).toBeGreaterThan(0)
    expect(listed.filter((id) => gone.includes(id))).toEqual([])
  })

  it.each([
    ['openai', 'gpt-6.2-sol'],
    ['gemini', 'gemini-4-carbon'],
    ['nvidia', 'z-ai/glm-5.3-flash'],
    ['together', 'zai-org/GLM-5.3-Flash'],
    ['sambanova', 'GLM-5.3'],
    ['openrouter', 'openrouter/free'],
    ['huggingface', 'zai-org/GLM-5.3-Flash'],
    // Fable, first before, answers only accounts that changed a setting at Amazon.
    ['bedrock', 'anthropic.claude-sonnet-5-5'],
  ])('%s: a new chat starts with %s', (provider, first) => {
    expect(resolveThreadModelId(provider, undefined, offered(provider))).toBe(first)
  })

  it('the first model of every service calls tools, so Cowork can use it', () => {
    const without = predefinedProviders
      .map((p) => ({ provider: p.provider, entry: p.models[0], first: offered(p.provider)[0] }))
      .filter(({ first }) => first !== undefined)
      .filter(({ provider, entry, first }) => {
        const capabilities =
          inTheTable(provider).length > 0
            ? getModelCapabilities(provider, first)
            : (entry.capabilities ?? [])
        return !capabilities.includes('tools')
      })
    expect(without.map((w) => w.provider)).toEqual([])
  })

  it('no list names a model twice', () => {
    for (const { provider } of predefinedProviders) {
      const ids = offered(provider)
      expect(new Set(ids).size).toBe(ids.length)
    }
  })

  it('every ability is told of a model that is in the list', () => {
    for (const [provider, config] of Object.entries(providerModels)) {
      if (!Array.isArray(config.models)) continue
      for (const key of ['supportsStreaming', 'supportsJSON', 'supportsImages', 'supportsToolCalls'] as const) {
        const told: unknown = config[key]
        if (!Array.isArray(told)) continue
        expect({ provider, key, strangers: told.filter((id) => !config.models.includes(id as never)) }).toEqual({
          provider,
          key,
          strangers: [],
        })
      }
    }
  })
})
