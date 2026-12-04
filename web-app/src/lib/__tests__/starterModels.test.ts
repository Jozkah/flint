import { describe, expect, it } from 'vitest'
import type { HardwareData } from '@/hooks/useHardware'
import { groupHuggingFaceFiles } from '../huggingface'
import { LLAMA_CPP_ARCHITECTURES } from '../llamaArchitectures.generated'
import { DEFAULT_MODEL_QUANTIZATIONS } from '@/constants/models'
import {
  STARTER_MODELS,
  bestStarter,
  starterGroups,
  type StarterModel,
} from '../starterModels'

const GB = 1024 ** 3

const machine = (ramGb: number, vramGb = 0): HardwareData => ({
  cpu: { arch: 'x86_64', core_count: 8, extensions: [], name: 'CPU', usage: 0 },
  gpus: vramGb
    ? [
        {
          name: 'NVIDIA GeForce RTX',
          total_memory: vramGb * 1024,
          vendor: 'nvidia',
          uuid: '0',
          driver_version: '',
          nvidia_info: { index: 0, compute_capability: '8.9' },
          vulkan_info: {
            index: 0,
            device_id: 0,
            device_type: 'DiscreteGpu',
            api_version: '',
          },
        },
      ]
    : [],
  os_type: 'windows',
  os_name: 'win',
  total_memory: ramGb * 1024,
})

describe('starter model list', () => {
  it('has 3 to 5 entries, lightest first', () => {
    expect(STARTER_MODELS.length).toBeGreaterThanOrEqual(3)
    expect(STARTER_MODELS.length).toBeLessThanOrEqual(5)
    const params = STARTER_MODELS.map((m) => m.paramsB)
    expect([...params].sort((a, b) => a - b)).toEqual(params)
  })

  it('keeps every entry a small single-file GGUF the bundled engine loads', () => {
    for (const m of STARTER_MODELS) {
      expect(m.repo).toMatch(/^[\w.-]+\/[\w.-]+$/)
      expect(m.file.endsWith('.gguf')).toBe(true)
      expect(m.file).not.toMatch(/mmproj|-\d{5}-of-\d{5}/i)
      expect(m.sizeBytes).toBeGreaterThan(0.5 * GB)
      expect(m.sizeBytes).toBeLessThan(3.5 * GB)
      expect(LLAMA_CPP_ARCHITECTURES).toContain(m.architecture)
      expect(
        DEFAULT_MODEL_QUANTIZATIONS.some((q) => m.file.toLowerCase().includes(q))
      ).toBe(true)
      expect(m.uses.length).toBeGreaterThan(0)
    }
  })

  it('has unique ids and at least two entries that call tools', () => {
    const ids = STARTER_MODELS.map((m) => m.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(STARTER_MODELS.filter((m) => m.uses.includes('tools')).length).toBeGreaterThanOrEqual(2)
  })
})

describe('starterGroups', () => {
  const entry = STARTER_MODELS[0]

  it('builds the listed file as a sized model group before the repo is read', () => {
    const { group, groups } = starterGroups(entry, [])
    expect(group.kind).toBe('model')
    expect(group.primary.name).toBe(entry.file)
    expect(group.totalSize).toBe(entry.sizeBytes)
    expect(groups).toEqual([group])
  })

  it('uses the live repo listing once it arrives, keeping its projector', () => {
    const live = [
      { name: entry.file, size: entry.sizeBytes + 1, sha256: 'abc' },
      { name: 'other-Q8_0.gguf', size: 9 * GB },
      { name: 'mmproj-F16.gguf', size: 0.5 * GB },
    ]
    const { group, groups } = starterGroups(entry, live)
    expect(group.primary.sha256).toBe('abc')
    expect(group.totalSize).toBe(entry.sizeBytes + 1)
    expect(groups).toEqual(groupHuggingFaceFiles(live))
  })

  it('brings the listed vision projector along before the repo is read', () => {
    const vision = STARTER_MODELS.find((m) => m.mmproj)!
    const { group, groups } = starterGroups(vision, [])
    expect(group.primary.name).toBe(vision.file)
    expect(groups.find((g) => g.kind === 'mmproj')?.primary.name).toBe(
      vision.mmproj!.file
    )
  })

  it('falls back to the listed file when the live listing lacks it', () => {
    const { group, groups } = starterGroups(entry, [
      { name: 'renamed-Q4_K_M.gguf', size: GB },
    ])
    expect(group.primary.name).toBe(entry.file)
    expect(groups).toEqual([group])
  })
})

describe('bestStarter', () => {
  const list: StarterModel[] = [
    { ...STARTER_MODELS[0], id: 'small', sizeBytes: 1 * GB },
    { ...STARTER_MODELS[0], id: 'mid', sizeBytes: 2.5 * GB },
    { ...STARTER_MODELS[0], id: 'big', sizeBytes: 3 * GB },
  ]

  it('picks the most capable entry that fits', () => {
    expect(bestStarter(list, { hardware: machine(32, 12) })?.id).toBe('big')
  })

  it('steps down to a smaller entry on a small machine', () => {
    const pick = bestStarter(list, { hardware: machine(4) })
    expect(pick?.id).not.toBe('big')
  })

  it('falls back to the smallest when nothing is known about the machine', () => {
    expect(bestStarter(list, { hardware: machine(0) })?.id).toBe('small')
  })

  it('is undefined for an empty list', () => {
    expect(bestStarter([], { hardware: machine(16) })).toBeUndefined()
  })
})
