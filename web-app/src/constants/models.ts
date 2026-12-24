/**
 * Model-related constants
 */

export const JAN_CODE_HF_REPO = 'janhq/Jan-Code-4b-Gguf'
export const DEFAULT_MODEL_QUANTIZATIONS = ['iq4_xs', 'q4_k_m']

/**
 * Quantizations to check for SetupScreen quick start
 * Includes Q8 for higher quality on capable systems
 */
export const SETUP_SCREEN_QUANTIZATIONS = ['q4_k_xl']

export const JAN_V2_VL_MODEL_HF_REPO = 'janhq/Jan-v2-VL-high-gguf'
export const JAN_V2_VL_QUANTIZATIONS = ['q4_k_m', 'q4_k_s', 'q4_0', 'q3_k_m']

/**
 * The first model of a provider is the default for a new chat, so it is the
 * balanced one (speed, price and intelligence), then the rest from newest. Each provider's own docs are the source
 * of truth; a provider with a live `/models` endpoint can still refresh the
 * list from the Providers settings. Services drop models within months: check
 * every list against their deprecation pages before a release (see
 * `builtInModels.test.ts`).
 */
const ANTHROPIC_MODELS = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-haiku-5-5', 'claude-fable-5-1', 'claude-haiku-4-5', 'claude-opus-4-8', 'claude-sonnet-4-6']
const OPENAI_MODELS = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.1-sol', 'gpt-6-astra']
const GEMINI_MODELS = ['gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3-flash-preview']
// Amazon's own ids. Its Fable models answer only accounts that changed their
// data retention setting, so they never come first.
const BEDROCK_MODELS = ['anthropic.claude-sonnet-5-5', 'anthropic.claude-opus-5-5', 'anthropic.claude-haiku-5-5', 'anthropic.claude-fable-5-1', 'anthropic.claude-haiku-4-5-20251001-v1:0', 'mistral.mistral-large-2402-v1:0']

/**
 * Provider model capabilities - copied from token.js package
 */
export const providerModels = {
  openai: {
    models: OPENAI_MODELS,
    supportsCompletion: true,
    supportsStreaming: OPENAI_MODELS,
    supportsJSON: OPENAI_MODELS,
    supportsImages: OPENAI_MODELS,
    supportsToolCalls: OPENAI_MODELS,
    supportsN: true,
  },
  ai21: {
    models: ['jamba-instruct'],
    supportsCompletion: true,
    supportsStreaming: ['jamba-instruct'],
    supportsJSON: [],
    supportsImages: [],
    supportsToolCalls: [],
    supportsN: true,
  },
  anthropic: {
    models: ANTHROPIC_MODELS,
    supportsCompletion: true,
    supportsStreaming: ANTHROPIC_MODELS,
    supportsJSON: [],
    supportsImages: ANTHROPIC_MODELS,
    supportsToolCalls: ANTHROPIC_MODELS,
    supportsN: true,
  },
  gemini: {
    models: GEMINI_MODELS,
    supportsCompletion: true,
    supportsStreaming: GEMINI_MODELS,
    supportsJSON: GEMINI_MODELS,
    supportsImages: GEMINI_MODELS,
    supportsToolCalls: GEMINI_MODELS,
    supportsN: true,
  },
  cohere: {
    models: ['command-a-plus-05-2026', 'command-a-03-2025', 'command-a-reasoning-08-2025', 'command-a-vision-07-2025', 'command-r7b-12-2024', 'command-r-08-2024', 'command-r-plus-08-2024'],
    supportsCompletion: true,
    supportsStreaming: ['command-a-plus-05-2026', 'command-a-03-2025', 'command-a-reasoning-08-2025', 'command-a-vision-07-2025', 'command-r7b-12-2024', 'command-r-08-2024', 'command-r-plus-08-2024'],
    supportsJSON: [],
    supportsImages: ['command-a-plus-05-2026', 'command-a-vision-07-2025'],
    supportsToolCalls: ['command-a-plus-05-2026', 'command-a-03-2025', 'command-a-reasoning-08-2025', 'command-r7b-12-2024', 'command-r-08-2024', 'command-r-plus-08-2024'],
    supportsN: true,
  },
  bedrock: {
    models: BEDROCK_MODELS,
    supportsCompletion: true,
    supportsStreaming: BEDROCK_MODELS,
    supportsJSON: [],
    supportsImages: BEDROCK_MODELS.filter((id) => id.startsWith('anthropic.')),
    supportsToolCalls: BEDROCK_MODELS,
    supportsN: true,
  },
  mistral: {
    models: ['mistral-large-4', 'mistral-medium-3-5-26-04', 'mistral-small-4-0-26-03', 'mistral-large-3-25-12', 'ministral-3-14b-25-12', 'ministral-3-8b-25-12', 'ministral-3-3b-25-12', 'codestral-2508', 'mistral-medium-latest', 'mistral-small-latest'],
    supportsCompletion: true,
    supportsStreaming: ['mistral-large-4', 'mistral-medium-3-5-26-04', 'mistral-small-4-0-26-03', 'mistral-large-3-25-12', 'ministral-3-14b-25-12', 'ministral-3-8b-25-12', 'ministral-3-3b-25-12', 'codestral-2508', 'mistral-medium-latest', 'mistral-small-latest'],
    supportsJSON: ['mistral-large-4', 'mistral-medium-3-5-26-04', 'mistral-small-4-0-26-03', 'mistral-large-3-25-12', 'codestral-2508'],
    supportsImages: ['mistral-large-4', 'mistral-medium-3-5-26-04', 'mistral-large-3-25-12', 'ministral-3-14b-25-12', 'ministral-3-8b-25-12', 'ministral-3-3b-25-12', 'mistral-medium-latest', 'mistral-small-latest'],
    supportsToolCalls: ['mistral-large-4', 'mistral-medium-3-5-26-04', 'mistral-small-4-0-26-03', 'mistral-large-3-25-12', 'ministral-3-14b-25-12', 'ministral-3-8b-25-12', 'ministral-3-3b-25-12', 'codestral-2508', 'mistral-medium-latest', 'mistral-small-latest'],
    supportsN: true,
  },
  groq: {
    models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b', 'whisper-large-v3-turbo'],
    supportsCompletion: true,
    supportsStreaming: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'],
    supportsJSON: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
    supportsImages: ['qwen/qwen3.8-27b'],
    supportsToolCalls: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'],
    supportsN: true,
  },
  xai: {
    models: ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3', 'grok-4.20-0309-reasoning', 'grok-4.20-0309-non-reasoning', 'grok-imagine-image'],
    supportsCompletion: true,
    supportsStreaming: ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3', 'grok-4.20-0309-reasoning', 'grok-4.20-0309-non-reasoning'],
    supportsJSON: ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3', 'grok-4.20-0309-reasoning', 'grok-4.20-0309-non-reasoning'],
    supportsImages: ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3', 'grok-4.20-0309-reasoning', 'grok-4.20-0309-non-reasoning'],
    supportsToolCalls: ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3', 'grok-4.20-0309-reasoning', 'grok-4.20-0309-non-reasoning'],
    supportsN: true,
  },
  perplexity: {
    models: ['sonar', 'sonar-pro', 'sonar-reasoning-pro', 'sonar-deep-research'],
    supportsCompletion: true,
    supportsStreaming: ['sonar', 'sonar-pro', 'sonar-reasoning-pro', 'sonar-deep-research'],
    supportsJSON: ['sonar', 'sonar-pro', 'sonar-reasoning-pro'],
    supportsImages: [],
    supportsToolCalls: ['sonar', 'sonar-pro', 'sonar-reasoning-pro'],
    supportsN: true,
  },
  // M3 and M3.1-Flash take image_url parts (JPEG/PNG/GIF/WebP) and tools, per
  // platform.minimax.io/docs/api-reference/text-openai-api.
  minimax: {
    models: ['MiniMax-M3.1-Flash', 'MiniMax-M3', 'MiniMax-M2.7', 'MiniMax-M2.7-highspeed'],
    supportsCompletion: true,
    supportsStreaming: [
      'MiniMax-M3.1-Flash',
      'MiniMax-M3',
      'MiniMax-M2.7',
      'MiniMax-M2.7-highspeed',
    ],
    supportsJSON: [],
    supportsImages: ['MiniMax-M3.1-Flash', 'MiniMax-M3'],
    supportsToolCalls: [
      'MiniMax-M3.1-Flash',
      'MiniMax-M3',
      'MiniMax-M2.7',
      'MiniMax-M2.7-highspeed',
    ],
    supportsN: true,
  },
  openrouter: {
    models: true,
    supportsCompletion: true,
    supportsStreaming: true,
    supportsJSON: true,
    supportsImages: true,
    supportsToolCalls: true,
    supportsN: true,
  },
  nvidia: {
    models: ['z-ai/glm-5.3-flash', 'moonshotai/kimi-k3.1-pro', 'minimaxai/minimax-m3.1-flash', 'nvidia/nemotron-3-ultra-550b-a55b', 'nvidia/nemotron-3.5-lightning-30b-a3b', 'qwen/qwen4-35b-a3b'],
    supportsCompletion: true,
    supportsStreaming: true,
    supportsJSON: true,
    supportsImages: ['z-ai/glm-5.3-flash', 'moonshotai/kimi-k3.1-pro', 'minimaxai/minimax-m3.1-flash', 'qwen/qwen4-35b-a3b'],
    supportsToolCalls: true,
    supportsN: true,
  },
  deepseek: {
    models: ['deepseek-flash', 'deepseek-v4-pro'],
    supportsCompletion: true,
    supportsStreaming: true,
    supportsJSON: true,
    supportsImages: [],
    supportsToolCalls: true,
    supportsN: true,
  },
  moonshot: {
    models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3'],
    supportsCompletion: true,
    supportsStreaming: true,
    supportsJSON: true,
    supportsImages: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3'],
    supportsToolCalls: true,
    supportsN: true,
  },
  together: {
    models: ['zai-org/GLM-5.3-Flash', 'zai-org/GLM-5.3', 'moonshotai/Kimi-K3.1-Pro', 'deepseek-ai/DeepSeek-V4.1-Flash-1214', 'MiniMaxAI/MiniMax-M3.1-Flash', 'zai-org/GLM-5.2'],
    supportsCompletion: true,
    supportsStreaming: true,
    supportsJSON: true,
    supportsImages: ['moonshotai/Kimi-K3.1-Pro'],
    supportsToolCalls: true,
    supportsN: true,
  },
  fireworks: {
    models: ['accounts/fireworks/models/glm-5p3', 'accounts/fireworks/models/glm-5p3-flash', 'accounts/fireworks/models/kimi-k3'],
    supportsCompletion: true,
    supportsStreaming: true,
    supportsJSON: true,
    supportsImages: [],
    supportsToolCalls: true,
    supportsN: true,
  },
  cerebras: {
    models: ['qwen-3.8-27b'],
    supportsCompletion: true,
    supportsStreaming: true,
    supportsJSON: true,
    supportsImages: [],
    supportsToolCalls: true,
    supportsN: true,
  },
  sambanova: {
    models: ['GLM-5.3', 'MiniMax-M3.1-Flash', 'gpt-oss-120b', 'gemma-4-31B-it'],
    supportsCompletion: true,
    supportsStreaming: true,
    supportsJSON: true,
    supportsImages: ['MiniMax-M3.1-Flash', 'gemma-4-31B-it'],
    supportsToolCalls: true,
    supportsN: true,
  },
  zai: {
    models: ['glm-5.3', 'glm-5.3-flash'],
    supportsCompletion: true,
    supportsStreaming: true,
    supportsJSON: true,
    supportsImages: ['glm-5.3-flash'],
    supportsToolCalls: true,
    supportsN: true,
  },
  qwen: {
    models: ['qwen4-max', 'qwen3.7-plus', 'qwen3.8-flash', 'qwen3.8-max', 'qwen-plus', 'qwen-turbo'],
    supportsCompletion: true,
    supportsStreaming: true,
    supportsJSON: true,
    supportsImages: ['qwen4-max', 'qwen3.7-plus', 'qwen3.8-max', 'qwen-plus'],
    supportsToolCalls: true,
    supportsN: true,
  },
  'openai-compatible': {
    models: true,
    supportsCompletion: true,
    supportsStreaming: true,
    supportsJSON: true,
    supportsImages: true,
    supportsToolCalls: true,
    supportsN: true,
  },
} as const

/**
 * llama.cpp slot pins. Flint sends every chat turn to slot 0 so a thread reuses
 * its cached KV prefix across turns, every background task (title generation,
 * subagents) to slot 1 so it can never overwrite that cache, and every Cowork
 * turn to slot 2.
 *
 * Cowork needs its own slot because one agent turn re-prefills a growing prompt
 * dozens of times; sharing slot 0 would evict the viewed thread's prefix on
 * every step, and vice versa. Subagents run in the Rust agent loop, which
 * sends no `id_slot`; the engine proxy (`engine/http.rs`, `pin_agent_slot`)
 * gives such a request one of the agent slots, ids 3 and up (the extension's
 * `agent_slots` setting), by a hash of the conversation's start so a growing
 * agent prompt returns to its own prefix, and to an idle agent slot when its
 * own is busy. They therefore cannot evict slot 0's or Cowork's prefix.
 *
 * Both are fixed indices rather than values derived from the "Parallel
 * Sequences" setting, because upstream *wraps* an out-of-range `id_slot`
 * instead of rejecting it (`get_slot_by_id`: `id_slot = id_slot % slots.size()`)
 * -- so a pin computed from a stale or differently-resolved slot count silently
 * lands back on slot 0. The extension's RESERVED_BACKGROUND_SLOTS keeps the
 * emitted `parallel` at 2 or more unconditionally, which is what guarantees
 * slot 1 exists; nothing else pins to it, so it is free even when the user
 * raised the sequence count.
 */
export const CHAT_SLOT_ID = 0
export const BACKGROUND_SLOT_ID = 1
export const COWORK_SLOT_ID = 2
