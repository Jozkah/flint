import { describe, it, expect, beforeEach } from 'vitest'
import {
  listedCapabilities,
  listedEfforts,
  recordListedCapabilities,
  resetListedCapabilities,
} from '../listedCapabilities'
import { isImageOnlyModel } from '../imageOnlyModel'
import { startingCapabilities } from '../models'

const BASE = 'https://openrouter.ai/api/v1'

describe('listedCapabilities', () => {
  beforeEach(() => resetListedCapabilities())

  it('reads tools and vision from OpenRouter metadata', () => {
    recordListedCapabilities(BASE, {
      data: [
        {
          id: 'a/vision-tools',
          supported_parameters: ['temperature', 'tools', 'tool_choice'],
          architecture: { input_modalities: ['text', 'image'] },
        },
        {
          id: 'b/plain',
          supported_parameters: ['temperature'],
          architecture: { input_modalities: ['text'] },
        },
      ],
    })
    expect(listedCapabilities(BASE, 'a/vision-tools')).toEqual(['tools', 'vision'])
    expect(listedCapabilities(BASE + '/', 'b/plain')).toEqual([])
  })

  it('says nothing for entries without metadata', () => {
    recordListedCapabilities(BASE, { data: [{ id: 'x' }, 'y', null] })
    expect(listedCapabilities(BASE, 'x')).toBeNull()
    expect(listedCapabilities(BASE, 'missing')).toBeNull()
  })

  it('marks a model whose listed task is a picture task as picture-only', () => {
    const url = 'http://localhost:8000/v1'
    recordListedCapabilities(url, {
      data: [
        { id: 'klein', task: 'text-to-image' },
        { id: 'qwen-image-2.1', task: 'image-generation' },
        { id: 'llama', task: 'text-generation' },
      ],
    })
    expect(listedCapabilities(url, 'klein')).toEqual(['image_generation'])
    expect(listedCapabilities(url, 'qwen-image-2.1')).toEqual(['image_generation'])
    expect(isImageOnlyModel({ capabilities: listedCapabilities(url, 'klein') ?? [] })).toBe(true)
    expect(listedCapabilities(url, 'llama')).toBeNull()
  })
})

describe('listedEfforts', () => {
  beforeEach(() => resetListedCapabilities())

  it('reads the efforts a server names, in the words of each, lowest first', () => {
    recordListedCapabilities(BASE, {
      data: [
        {
          id: 'openrouter',
          reasoning: { mandatory: true, supported_efforts: ['max', 'high', 'low'] },
        },
        {
          id: 'gateway',
          reasoning: true,
          reasoning_effort_levels: ['none', 'low', 'medium', 'high', 'max'],
        },
        { id: 'no-word', reasoning: { mandatory: false } },
      ],
    })
    expect(listedEfforts(BASE, 'openrouter')).toEqual(['low', 'high'])
    expect(listedEfforts(`${BASE}/`, 'gateway')).toEqual(['low', 'medium', 'high'])
    expect(listedEfforts(BASE, 'no-word')).toBeUndefined()
  })
})

describe('what a listed model starts with', () => {
  beforeEach(() => resetListedCapabilities())

  const starts = (provider: string, base_url: string, entry: Record<string, unknown>) => {
    recordListedCapabilities(base_url, { object: 'list', data: [entry] })
    return startingCapabilities({ provider, base_url }, entry.id as string)
  }

  // llama-server has described its models like this since May 2026, with no
  // word on tools: Cowork then refused every model taken from its list.
  it.each([
    [['text'], ['completion', 'tools']],
    [['text', 'image'], ['completion', 'vision', 'tools']],
  ])('llama-server, reading %j: tools stay on', (input_modalities, expected) => {
    const model = {
      id: 'Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf',
      object: 'model',
      owned_by: 'llamacpp',
      architecture: { input_modalities, output_modalities: ['text'] },
      meta: { n_ctx_train: 131072 },
    }
    expect(starts('my-llama-box', 'http://127.0.0.1:8080/v1', model)).toEqual(expected)
  })

  it.each([
    [[{ provider: 'groq', supports_tools: true }, { provider: 'novita', supports_tools: false }], true],
    [[{ provider: 'deepinfra', supports_tools: false }], false],
  ])("Hugging Face's router says it for each host: %j", (providers, tools) => {
    const model = { id: 'a/model', architecture: { input_modalities: ['text'] }, providers }
    expect(starts('huggingface', 'https://router.huggingface.co/v1', model).includes('tools')).toBe(tools)
  })

  it.each([
    [['web_search', 'tools'], true],
    [[], false],
  ])('Poe says it among the features: %j', (supported_features, tools) => {
    const model = { id: 'a-bot', architecture: { input_modalities: ['text'] }, supported_features }
    expect(starts('poe', 'https://api.poe.com/v1', model).includes('tools')).toBe(tools)
  })

  it.each([
    [{ completion_chat: true, function_calling: true, vision: true }, ['completion', 'tools', 'vision']],
    [{ completion_chat: true, function_calling: false, vision: false }, ['completion']],
  ])('Mistral says it among the capabilities: %j', (capabilities, expected) => {
    expect(starts('mistral', 'https://api.mistral.ai/v1', { id: 'new-model', capabilities })).toEqual(expected)
  })

  it('a list that says no is believed', () => {
    const plain = { id: 'b/plain', supported_parameters: ['temperature'], architecture: { input_modalities: ['text'] } }
    expect(starts('my-gateway', 'https://gateway.example/v1', plain)).toEqual(['completion'])
    const flagged = { id: 'c/plain', supports_tool_calling: false, supports_vision: false }
    expect(starts('requesty', 'https://router.requesty.ai/v1', flagged)).toEqual(['completion'])
  })

  it('a model that only makes pictures does not start with tools', () => {
    const klein = { id: 'klein', task: 'text-to-image' }
    expect(starts('my-box', 'http://127.0.0.1:8000/v1', klein)).toEqual(['image_generation'])
  })
})
