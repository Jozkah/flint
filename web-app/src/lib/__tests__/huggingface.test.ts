import { describe, expect, it } from 'vitest'
import {
  chooseDraft,
  chooseMmproj,
  filesHaveSizes,
  repoSizeState,
  cleanHuggingFaceRepo,
  groupHuggingFaceFiles,
  mlxWeightsBytes,
  pinExactRepo,
  quantizationFromFilename,
  repoFromDeepLink,
  splitInfo,
  stripReadmeFrontmatter,
  type HuggingFaceFile,
} from '@/lib/huggingface'

const file = (name: string, size = 100): HuggingFaceFile => ({ name, size })

describe('Hugging Face repository input', () => {
  it('accepts an owner/repo id', () => {
    expect(cleanHuggingFaceRepo('bartowski/Qwen3-GGUF')).toBe('bartowski/Qwen3-GGUF')
  })

  it('normalizes a pasted Hugging Face URL', () => {
    expect(
      cleanHuggingFaceRepo('https://huggingface.co/bartowski/Qwen3-GGUF?foo=bar')
    ).toBe('bartowski/Qwen3-GGUF')
  })
})

describe('pinExactRepo', () => {
  const rows = [
    { id: 'big/popular-GGUF' },
    { id: 'unsloth/Gemma-4-GGUF' },
    { id: 'other/thing' },
  ]

  it('moves a pasted exact repo id to the front, case-insensitively', () => {
    const out = pinExactRepo(rows, 'unsloth/gemma-4-gguf')
    expect(out.map((r) => r.id)).toEqual([
      'unsloth/Gemma-4-GGUF',
      'big/popular-GGUF',
      'other/thing',
    ])
  })

  it('accepts a pasted Hugging Face URL', () => {
    const out = pinExactRepo(
      rows,
      'https://huggingface.co/unsloth/Gemma-4-GGUF/tree/main'
    )
    expect(out[0].id).toBe('unsloth/Gemma-4-GGUF')
  })

  it('leaves the order alone for free text or an unlisted repo', () => {
    expect(pinExactRepo(rows, 'gemma')).toBe(rows)
    expect(pinExactRepo(rows, 'nobody/nothing')).toBe(rows)
    expect(pinExactRepo(rows, '')).toBe(rows)
  })
})

describe('GGUF variant grouping', () => {
  it('keeps multipart GGUF shards as one variant', () => {
    const groups = groupHuggingFaceFiles([
      file('Qwen3-Q4_K_M-00002-of-00002.gguf', 200),
      file('Qwen3-Q4_K_M-00001-of-00002.gguf', 150),
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0].multipart).toBe(true)
    expect(groups[0].files.map((entry) => entry.name)).toEqual([
      'Qwen3-Q4_K_M-00001-of-00002.gguf',
      'Qwen3-Q4_K_M-00002-of-00002.gguf',
    ])
    expect(groups[0].totalSize).toBe(350)
    expect(groups[0].quantization).toBe('Q4_K_M')
  })

  it('separates model, mmproj and speculative draft companions', () => {
    const groups = groupHuggingFaceFiles([
      file('model-Q4_K_M.gguf', 5_000),
      file('mmproj-F16.gguf'),
      file('model-Q4_K_M-mtp.gguf', 100),
    ])
    expect(groups.map((group) => group.kind).sort()).toEqual([
      'draft',
      'mmproj',
      'model',
    ])
    expect(chooseMmproj(groups)?.primary.name).toBe('mmproj-F16.gguf')
    expect(chooseDraft(groups, groups.find((group) => group.kind === 'model')!)?.primary.name)
      .toBe('model-Q4_K_M-mtp.gguf')
  })

  const kinds = (...files: Array<[string, number?]>) =>
    Object.fromEntries(
      groupHuggingFaceFiles(files.map(([name, size]) => file(name, size))).map((group) => [
        group.primary.name,
        group.kind,
      ])
    )

  it('offers full models that have the MTP layers built in', () => {
    expect(
      kinds(
        ['Qwen3.6-27B-MTP-Q4_K_M.gguf', 17_000],
        ['Qwen3.6-27B-MTP-Q8_0.gguf', 29_000],
        ['Qwen3.6-27B-UDT-Q6_K_MTP.gguf', 21_600]
      )
    ).toEqual({
      'Qwen3.6-27B-MTP-Q4_K_M.gguf': 'model',
      'Qwen3.6-27B-MTP-Q8_0.gguf': 'model',
      'Qwen3.6-27B-UDT-Q6_K_MTP.gguf': 'model',
    })
  })

  it('tells an MTP head from a full model beside the plain one by its size', () => {
    expect(
      kinds(
        ['gemma-4-31B-it-Q4_K_M.gguf', 19_000],
        ['gemma-4-31B-it-MTP-Q8_0.gguf', 500],
        ['gemma-4-31B-it-MTP-Q4_K_M.gguf', 19_500]
      )
    ).toEqual({
      'gemma-4-31B-it-Q4_K_M.gguf': 'model',
      'gemma-4-31B-it-MTP-Q8_0.gguf': 'draft',
      'gemma-4-31B-it-MTP-Q4_K_M.gguf': 'model',
    })
  })

  it('never offers a draft that cannot run alone as a model', () => {
    expect(
      kinds(
        ['mtp-gemma-4-E2B-it.gguf'],
        ['MTP/gemma-4-31B-it-Q8_0.gguf'],
        ['gemma-4-26B-A4B-it-assistant.Q8_0.gguf'],
        ['Qwen3.6-27B-DFlash.Q8_0.gguf'],
        ['Qwen3.6-27B-DFlash2-Q8_0.gguf'],
        ['eagle3-llama-Q8_0.gguf']
      )
    ).toEqual({
      'mtp-gemma-4-E2B-it.gguf': 'draft',
      'MTP/gemma-4-31B-it-Q8_0.gguf': 'draft',
      'gemma-4-26B-A4B-it-assistant.Q8_0.gguf': 'draft',
      'Qwen3.6-27B-DFlash.Q8_0.gguf': 'draft',
      'Qwen3.6-27B-DFlash2-Q8_0.gguf': 'draft',
      'eagle3-llama-Q8_0.gguf': 'draft',
    })
  })

  it('leaves out importance matrices, but not a model named after one', () => {
    expect(
      kinds(
        ['imatrix_unsloth.gguf'],
        ['Qwen3-8B.imatrix.gguf'],
        ['Gemma-NEO-IMATRIX-MAX.Q4_K_M.gguf']
      )
    ).toEqual({ 'Gemma-NEO-IMATRIX-MAX.Q4_K_M.gguf': 'model' })
  })

  it('keeps the shards of a model with MTP layers together', () => {
    const groups = groupHuggingFaceFiles([
      file('Big-Q4_K_M.gguf', 900),
      file('Big-MTP-Q4_K_M-00001-of-00002.gguf', 800),
      file('Big-MTP-Q4_K_M-00002-of-00002.gguf', 5),
    ])
    expect(groups.map((group) => [group.kind, group.files.length])).toEqual([
      ['model', 1],
      ['model', 2],
    ])
  })
})

describe('deep links', () => {
  it('opens a plain owner/name repository', () => {
    expect(repoFromDeepLink('flint://models/huggingface/unsloth/Qwen3-GGUF')).toBe(
      'unsloth/Qwen3-GGUF'
    )
    expect(repoFromDeepLink('jan://models/owner/repo')).toBe('owner/repo')
  })

  it('ignores anything else', () => {
    expect(repoFromDeepLink('flint://settings/huggingface/a/b')).toBeNull()
    expect(repoFromDeepLink('flint://models/huggingface/a/b/c')).toBeNull()
    expect(repoFromDeepLink('flint://models/huggingface/..%2Fetc/x')).toBeNull()
    expect(repoFromDeepLink('not a url')).toBeNull()
  })
})

describe('quantization parsing', () => {
  it('recognizes common K quants', () => {
    expect(quantizationFromFilename('foo-Q5_K_M.gguf')).toBe('Q5_K_M')
    expect(quantizationFromFilename('foo-q4_k_m.gguf')).toBe('Q4_K_M')
    expect(quantizationFromFilename('Bonsai-27B-Q1_0.gguf')).toBe('Q1_0')
    expect(quantizationFromFilename('m-TQ1_0.gguf')).toBe('TQ1_0')
    expect(quantizationFromFilename('m-Q2_K_S.gguf')).toBe('Q2_K_S')
    expect(quantizationFromFilename('gpt-oss-MXFP4.gguf')).toBe('MXFP4')
  })

  it('recognizes split file names', () => {
    expect(splitInfo('foo-Q4_K_M-00001-of-00003.gguf')).toEqual({
      index: 1,
      total: 3,
      base: 'foo-Q4_K_M',
    })
  })
})

describe('MLX weight size', () => {
  it('sums the safetensors shards only', () => {
    expect(
      mlxWeightsBytes([
        { name: 'model-00001-of-00002.safetensors', size: 100 },
        { name: 'model-00002-of-00002.safetensors', size: 50 },
        { name: 'config.json', size: 3 },
      ])
    ).toBe(150)
  })

  it('is unknown when any shard has no size or there are none', () => {
    expect(mlxWeightsBytes([{ name: 'a.safetensors' }])).toBeNull()
    expect(mlxWeightsBytes([{ name: 'config.json', size: 3 }])).toBeNull()
  })
})

describe('stripReadmeFrontmatter', () => {
  it('removes a leading YAML block and keeps the body', () => {
    expect(
      stripReadmeFrontmatter('---\nlicense: mit\ntags:\n- a\n---\n# Title\ntext')
    ).toBe('# Title\ntext')
  })

  it('leaves a README without frontmatter alone', () => {
    expect(stripReadmeFrontmatter('# Title\n---\nrule')).toBe('# Title\n---\nrule')
  })
})

describe('repoSizeState', () => {
  const none = { loading: false, tried: false, failed: false }
  it('is known once any file has a size', () => {
    expect(filesHaveSizes([{ name: 'a.gguf', size: 5 }])).toBe(true)
    expect(repoSizeState([{ name: 'a.gguf', size: 5 }], none)).toBe('known')
  })
  it('is pending, not unknown, until the sizes were asked for', () => {
    const files = [{ name: 'a.gguf' }]
    expect(repoSizeState(files, none)).toBe('pending')
    expect(repoSizeState(files, { ...none, loading: true, tried: true })).toBe('pending')
  })
  it('is unavailable only after a fetch that came back without sizes or failed', () => {
    const files = [{ name: 'a.gguf', size: null }]
    expect(repoSizeState(files, { ...none, tried: true })).toBe('unavailable')
    expect(repoSizeState(files, { ...none, failed: true })).toBe('unavailable')
  })
})
