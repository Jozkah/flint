import { describe, it, expect, vi } from 'vitest'
import {
  defaultModel,
  resolveThreadModelId,
  extractDescription,
  removeYamlFrontMatter,
  extractModelName,
  extractModelRepo,
  extractQuantLabel,
  getModelCapabilities,
  initialModelCapabilities,
  selectDefaultQuant,
} from '../models'
import { ModelCapabilities } from '@/types/models'
import { providerModels } from '@/constants/models'

// Mock the token.js module
vi.mock('token.js', () => ({
  models: {
    openai: {
      models: ['gpt-5', 'gpt-4'],
      supportsToolCalls: ['gpt-5', 'gpt-4'],
      supportsImages: ['gpt-4-vision-preview'],
    },
    anthropic: {
      models: ['claude-sonnet-4-5', 'claude-3-haiku'],
      supportsToolCalls: ['claude-sonnet-4-5'],
      supportsImages: ['claude-sonnet-4-5', 'claude-3-haiku'],
    },
    mistral: {
      models: ['mistral-7b', 'mistral-8x7b'],
      supportsToolCalls: ['mistral-8x7b'],
    },
    // Provider with no capability arrays
    cohere: {
      models: ['command', 'command-light'],
    },
  },
}))

describe('initialModelCapabilities', () => {
  it('starts a custom OpenAI-compatible provider model with tools on (RQA-015)', () => {
    expect(initialModelCapabilities('my-llama-box', 'deepseek', null)).toEqual([
      ModelCapabilities.COMPLETION,
      ModelCapabilities.TOOLS,
    ])
  })
  it("follows the provider's list when it says anything", () => {
    expect(initialModelCapabilities('my-gateway', 'm', [])).toEqual([
      ModelCapabilities.COMPLETION,
    ])
    expect(initialModelCapabilities('my-gateway', 'm', ['vision'])).toEqual([
      ModelCapabilities.COMPLETION,
      'vision',
    ])
  })
  it('takes the bundled table at its word, and leaves local engines to the model file', () => {
    expect(initialModelCapabilities('cohere', 'command-a-vision-07-2025', null)).toEqual([
      ModelCapabilities.COMPLETION,
      ModelCapabilities.VISION,
    ])
    expect(initialModelCapabilities('perplexity', 'sonar-deep-research', null)).toEqual([
      ModelCapabilities.COMPLETION,
    ])
    expect(initialModelCapabilities('llamacpp', 'x', null)).toEqual([
      ModelCapabilities.COMPLETION,
    ])
    expect(initialModelCapabilities('mlx', 'x', null)).toEqual([
      ModelCapabilities.COMPLETION,
    ])
  })
  // Cowork turns a model without Tools away, Chat offers it none: "nobody told
  // Flint" must not read as "cannot".
  it.each([
    ['openai', 'gpt-7-sol'],
    ['anthropic', 'claude-opus-7'],
    ['mistral', 'mistral-large-latest'],
    ['ollama', 'qwen3:8b'],
    ['ollama-cloud', 'glm-5.3'],
    ['llmman', 'ai/qwen3'],
    ['litellm', 'team/fast'],
    ['azure', 'my-deployment'],
    ['poe', 'gpt-6.1-sol'],
    ['claude-cli', 'claude-opus-7'],
  ])('starts a model of %s that no table knows (%s) with tools on', (provider, id) => {
    expect(initialModelCapabilities(provider, id, null)).toEqual([
      ModelCapabilities.COMPLETION,
      ModelCapabilities.TOOLS,
    ])
  })
  it.each([
    'text-embedding-3-large',
    'whisper-1',
    'gpt-4o-mini-transcribe',
    'gpt-4o-mini-tts',
    'gpt-image-2',
    'dall-e-3',
    'omni-moderation-latest',
    'gpt-realtime-2',
    'sora-2',
  ])('does not take %s for a model that calls tools', (id) => {
    expect(initialModelCapabilities('openai', id, null)).toEqual([
      ModelCapabilities.COMPLETION,
    ])
  })
})

describe('defaultModel', () => {
  it('returns nothing when no provider is given', () => {
    expect(defaultModel()).toBeUndefined()
  })

  // janhq/jan#8007: an unknown provider used to borrow OpenAI's catalogue, so a
  // local engine could end up owning a thread pinned to `gpt-5`.
  it('returns nothing for a provider with no built-in catalogue', () => {
    expect(defaultModel('unknown')).toBeUndefined()
    expect(defaultModel('llamacpp')).toBeUndefined()
    expect(defaultModel('mlx')).toBeUndefined()
  })

  it('returns first model for known providers', () => {
    expect(defaultModel('anthropic')).toBe('claude-sonnet-5-5')
    expect(defaultModel('mistral')).toBe('mistral-large-4')
  })

  it('handles empty string provider', () => {
    expect(defaultModel('')).toBeUndefined()
  })
})

describe('resolveThreadModelId', () => {
  it('prefers the model the user selected', () => {
    expect(
      resolveThreadModelId('llamacpp', 'qwen3-8b', ['gemma-3-4b'])
    ).toBe('qwen3-8b')
  })

  it('falls back to the local provider own first model', () => {
    expect(
      resolveThreadModelId('llamacpp', undefined, ['gemma-3-4b', 'qwen3-8b'])
    ).toBe('gemma-3-4b')
  })

  it('never hands a local provider a cloud catalogue id', () => {
    expect(resolveThreadModelId('llamacpp', undefined, [])).toBeUndefined()
    expect(resolveThreadModelId('mlx', undefined)).toBeUndefined()
  })

  it('falls back to the cloud catalogue only for cloud providers', () => {
    expect(resolveThreadModelId('anthropic', undefined, [])).toBe(
      'claude-sonnet-5-5'
    )
  })
})

describe('extractDescription', () => {
  it('returns undefined for falsy input', () => {
    expect(extractDescription()).toBeUndefined()
    expect(extractDescription('')).toBe('')
  })

  it('extracts overview section from markdown', () => {
    const markdown = `# Model Title
## Overview
This is the model overview section.
It has multiple lines.
## Features
This is another section.`

    expect(extractDescription(markdown)).toBe(
      'This is the model overview section.\nIt has multiple lines.'
    )
  })

  it('falls back to first 500 characters when no overview section', () => {
    const longText = 'A'.repeat(600)
    expect(extractDescription(longText)).toBe('A'.repeat(500))
  })

  it('removes YAML front matter before extraction', () => {
    const markdownWithYaml = `---
title: Model
author: Test
---
# Model Title
## Overview
This is the overview.`

    expect(extractDescription(markdownWithYaml)).toBe('This is the overview.')
  })

  it('removes image markdown syntax', () => {
    const markdownWithImages = `## Overview
This is text with ![alt text](image.png) image.
More text here.`

    expect(extractDescription(markdownWithImages)).toBe(
      'This is text with  image.\nMore text here.'
    )
  })

  it('removes HTML img tags', () => {
    const markdownWithHtmlImages = `## Overview
This is text with <img src="image.png" alt="alt"> image.
More text here.`

    expect(extractDescription(markdownWithHtmlImages)).toBe(
      'This is text with  image.\nMore text here.'
    )
  })

  it('handles text without overview section', () => {
    const simpleText = 'This is a simple description without sections.'
    expect(extractDescription(simpleText)).toBe(
      'This is a simple description without sections.'
    )
  })

  it('extracts overview that ends at file end', () => {
    const markdown = `# Model Title
## Overview
This is the overview at the end.`

    expect(extractDescription(markdown)).toBe(
      'This is the overview at the end.'
    )
  })
})

describe('removeYamlFrontMatter', () => {
  it('removes YAML front matter from content', () => {
    const contentWithYaml = `---
title: Test
author: John
---
# Main Content
This is the main content.`

    const expected = `# Main Content
This is the main content.`

    expect(removeYamlFrontMatter(contentWithYaml)).toBe(expected)
  })

  it('returns content unchanged when no YAML front matter', () => {
    const content = `# Main Content
This is the main content.`

    expect(removeYamlFrontMatter(content)).toBe(content)
  })

  it('handles empty content', () => {
    expect(removeYamlFrontMatter('')).toBe('')
  })

  it('handles content with only YAML front matter', () => {
    const yamlOnly = `---
title: Test
author: John
---
`

    expect(removeYamlFrontMatter(yamlOnly)).toBe('')
  })

  it('does not remove YAML-like content in middle of text', () => {
    const content = `# Title
Some content here.
---
This is not front matter
---
More content.`

    expect(removeYamlFrontMatter(content)).toBe(content)
  })
})

describe('extractModelName', () => {
  it('extracts model name from repo path', () => {
    expect(extractModelName('cortexso/tinyllama')).toBe('tinyllama')
    expect(extractModelName('microsoft/DialoGPT-medium')).toBe(
      'DialoGPT-medium'
    )
    expect(extractModelName('huggingface/CodeBERTa-small-v1')).toBe(
      'CodeBERTa-small-v1'
    )
  })

  it('returns the input when no slash is present', () => {
    expect(extractModelName('tinyllama')).toBe('tinyllama')
    expect(extractModelName('single-model-name')).toBe('single-model-name')
  })

  it('handles undefined input', () => {
    expect(extractModelName()).toBeUndefined()
  })

  it('handles empty string', () => {
    expect(extractModelName('')).toBe('')
  })

  it('handles multiple slashes', () => {
    expect(extractModelName('org/sub/model')).toBe('sub')
  })
})

describe('extractModelRepo', () => {
  it('extracts repo path from HuggingFace URL', () => {
    expect(extractModelRepo('https://huggingface.co/cortexso/tinyllama')).toBe(
      'cortexso/tinyllama'
    )
    expect(
      extractModelRepo('https://huggingface.co/microsoft/DialoGPT-medium')
    ).toBe('microsoft/DialoGPT-medium')
  })

  it('returns input unchanged when not a HuggingFace URL', () => {
    expect(extractModelRepo('cortexso/tinyllama')).toBe('cortexso/tinyllama')
    expect(extractModelRepo('https://github.com/user/repo')).toBe(
      'https://github.com/user/repo'
    )
  })

  it('handles undefined input', () => {
    expect(extractModelRepo()).toBeUndefined()
  })

  it('handles empty string', () => {
    expect(extractModelRepo('')).toBe('')
  })

  it('handles URLs with trailing slashes', () => {
    expect(extractModelRepo('https://huggingface.co/cortexso/tinyllama/')).toBe(
      'cortexso/tinyllama/'
    )
  })
})

describe('selectDefaultQuant', () => {
  const preferred = ['iq4_xs', 'q4_k_m'] as const

  it('returns the first preferred match', () => {
    const quants = [
      { model_id: 'Model-Q3_K_L' },
      { model_id: 'Model-Q4_K_M' },
      { model_id: 'Model-Q5_K_S' },
    ]
    expect(selectDefaultQuant(quants, preferred)).toBe(quants[1])
  })

  it('prefers earlier entries in the preferred list', () => {
    const quants = [
      { model_id: 'Model-Q4_K_M' },
      { model_id: 'Model-IQ4_XS' },
    ]
    expect(selectDefaultQuant(quants, preferred)?.model_id).toBe('Model-Q4_K_M')
  })

  it('matches case-insensitively', () => {
    const quants = [{ model_id: 'model-q4_k_m' }]
    expect(selectDefaultQuant(quants, preferred)).toBe(quants[0])
  })

  it('falls back to the first quant when nothing matches', () => {
    const quants = [
      { model_id: 'Model-Q3_K_L' },
      { model_id: 'Model-Q8_0' },
    ]
    expect(selectDefaultQuant(quants, preferred)).toBe(quants[0])
  })

  it('returns undefined for empty or missing input', () => {
    expect(selectDefaultQuant([], preferred)).toBeUndefined()
    expect(selectDefaultQuant(undefined, preferred)).toBeUndefined()
  })
})

describe('extractQuantLabel', () => {
  it('extracts standard K-quant suffixes', () => {
    expect(extractQuantLabel('Jan-v2-VL-high-Q4_K_M')).toBe('Q4_K_M')
    expect(extractQuantLabel('Jan-v2-VL-high-Q5_K_S')).toBe('Q5_K_S')
    expect(extractQuantLabel('Jan-v2-VL-high-Q3_K_L')).toBe('Q3_K_L')
  })

  it('extracts plain Q-quant suffixes', () => {
    expect(extractQuantLabel('Model-Q4_0')).toBe('Q4_0')
    expect(extractQuantLabel('Model-Q8_0')).toBe('Q8_0')
  })

  it('extracts IQ quant variants', () => {
    expect(extractQuantLabel('Model-IQ4_XS')).toBe('IQ4_XS')
    expect(extractQuantLabel('Model-IQ4_NL')).toBe('IQ4_NL')
    expect(extractQuantLabel('Model-IQ3_M')).toBe('IQ3_M')
  })

  it('extracts float precision labels', () => {
    expect(extractQuantLabel('Model-F16')).toBe('F16')
    expect(extractQuantLabel('Model-BF16')).toBe('BF16')
    expect(extractQuantLabel('Model-F32')).toBe('F32')
  })

  it('normalizes case to uppercase', () => {
    expect(extractQuantLabel('jan-v2-vl-high-q4_k_m')).toBe('Q4_K_M')
    expect(extractQuantLabel('model-iq4_xs')).toBe('IQ4_XS')
  })

  it('returns null when no quant marker present', () => {
    expect(extractQuantLabel('some-random-model')).toBeNull()
    expect(extractQuantLabel('')).toBeNull()
    expect(extractQuantLabel()).toBeNull()
  })
})

describe('getModelCapabilities', () => {
  it.each(['mistral-small-latest', 'mistral-medium-latest'])(
    'advertises documented tools and vision capabilities for %s',
    (modelId) => {
      expect(getModelCapabilities('mistral', modelId)).toEqual([
        ModelCapabilities.COMPLETION,
        ModelCapabilities.TOOLS,
        ModelCapabilities.VISION,
      ])
      expect(providerModels.mistral.models).toContain(modelId)
    }
  )

  it('returns completion capability for all models', () => {
    const capabilities = getModelCapabilities('openai', 'gpt-6-astra')
    expect(capabilities).toContain(ModelCapabilities.COMPLETION)
  })

  it('includes tools capability when model supports it', () => {
    const capabilities = getModelCapabilities('openai', 'gpt-6-astra')
    expect(capabilities).toContain(ModelCapabilities.TOOLS)
    expect(capabilities).toContain(ModelCapabilities.COMPLETION)
  })

  it('excludes tools capability when model does not support it', () => {
    const capabilities = getModelCapabilities('perplexity', 'sonar-deep-research')
    expect(capabilities).not.toContain(ModelCapabilities.TOOLS)
    expect(capabilities).toContain(ModelCapabilities.COMPLETION)
  })

  it.each([
    'nvidia',
    'deepseek',
    'moonshot',
    'together',
    'fireworks',
    'cerebras',
    'sambanova',
    'zai',
    'qwen',
  ] as const)('gives every model of %s its tools', (provider) => {
    const models = providerModels[provider].models as readonly string[]
    expect(
      models.filter((id) => !getModelCapabilities(provider, id).includes(ModelCapabilities.TOOLS))
    ).toEqual([])
  })

  it("gives Groq's chat models tools, and Whisper none", () => {
    const calls = providerModels.groq.models.filter((id) =>
      getModelCapabilities('groq', id).includes(ModelCapabilities.TOOLS)
    )
    expect(calls).toEqual(['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'])
  })

  it('includes vision capability when model supports it', () => {
    const capabilities = getModelCapabilities('openai', 'gpt-6-astra')
    expect(capabilities).toContain(ModelCapabilities.VISION)
    expect(capabilities).toContain(ModelCapabilities.COMPLETION)
  })

  it('excludes vision capability when model does not support it', () => {
    const capabilities = getModelCapabilities('perplexity', 'sonar')
    expect(capabilities).not.toContain(ModelCapabilities.VISION)
  })

  it('includes both tools and vision when model supports both', () => {
    const capabilities = getModelCapabilities('anthropic', 'claude-sonnet-5-5')
    expect(capabilities).toContain(ModelCapabilities.COMPLETION)
    expect(capabilities).toContain(ModelCapabilities.TOOLS)
    expect(capabilities).toContain(ModelCapabilities.VISION)
  })

  // Refresh / Add Model created these with no image input.
  it.each(['MiniMax-M3', 'MiniMax-M3.1-Flash'])(
    'knows %s takes tools and images',
    (modelId) => {
      expect(getModelCapabilities('minimax', modelId)).toEqual([
        ModelCapabilities.COMPLETION,
        ModelCapabilities.TOOLS,
        ModelCapabilities.VISION,
      ])
    }
  )

  it('keeps MiniMax M2.7 text-only', () => {
    expect(getModelCapabilities('minimax', 'MiniMax-M2.7')).not.toContain(
      ModelCapabilities.VISION
    )
  })

  it('handles provider with no capability arrays gracefully', () => {
    const capabilities = getModelCapabilities('ai21', 'jamba-instruct')
    expect(capabilities).toEqual([ModelCapabilities.COMPLETION])
    expect(capabilities).not.toContain(ModelCapabilities.TOOLS)
    expect(capabilities).not.toContain(ModelCapabilities.VISION)
  })

  it('handles unknown provider gracefully', () => {
    const capabilities = getModelCapabilities('openrouter', 'some-model')
    expect(capabilities).toEqual([ModelCapabilities.COMPLETION])
    expect(capabilities).not.toContain(ModelCapabilities.TOOLS)
    expect(capabilities).not.toContain(ModelCapabilities.VISION)
  })

  it('handles model not in capability list', () => {
    const capabilities = getModelCapabilities('cohere', 'command-a-vision-07-2025')
    expect(capabilities).toContain(ModelCapabilities.COMPLETION)
    expect(capabilities).toContain(ModelCapabilities.VISION)
    expect(capabilities).not.toContain(ModelCapabilities.TOOLS)
  })

  it('returns only completion for provider with partial capability data', () => {
    // Perplexity's deep research model has no tool or image support
    const capabilities = getModelCapabilities('perplexity', 'sonar-deep-research')
    expect(capabilities).toEqual([ModelCapabilities.COMPLETION])
  })

  it('handles model that supports tools but not vision', () => {
    const capabilities = getModelCapabilities('mistral', 'codestral-2508')
    expect(capabilities).toContain(ModelCapabilities.COMPLETION)
    expect(capabilities).toContain(ModelCapabilities.TOOLS)
    expect(capabilities).not.toContain(ModelCapabilities.VISION)
  })
})

describe('built-in model lists', () => {
  it('carry no retired Claude 3.x models and list the current ones', () => {
    const claude = providerModels.anthropic.models as readonly string[]
    expect(claude.some((m) => m.startsWith('claude-3'))).toBe(false)
    expect(claude).toEqual(expect.arrayContaining(['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-haiku-5-5', 'claude-fable-5-1', 'claude-haiku-4-5']))
  })

  it('lead each flagship provider with its current models', () => {
    const first = (p: keyof typeof providerModels) => (providerModels[p].models as readonly string[])[0]
    expect(first('openai')).toBe('gpt-6.2-sol')
    expect(first('gemini')).toBe('gemini-4-carbon')
    expect(first('moonshot')).toBe('kimi-k3.1-pro')
    expect(first('qwen')).toBe('qwen4-max')
    expect(providerModels.openai.models).toEqual(expect.arrayContaining(['gpt-6.1-sol', 'gpt-6-astra']))
    expect(providerModels.gemini.models).toEqual(expect.arrayContaining(['gemini-3.8-flash', 'gemini-3.1-pro-preview']))
    expect(providerModels.mistral.models).toContain('mistral-large-4')
  })

  it('give every listed model a capability answer', () => {
    for (const [provider, config] of Object.entries(providerModels)) {
      if (!Array.isArray(config.models)) continue
      for (const id of config.models as readonly string[]) {
        expect(getModelCapabilities(provider, id)).toContain(ModelCapabilities.COMPLETION)
      }
    }
  })
})
