import { describe, expect, it } from 'vitest'
import {
  DEFAULT_GPU_MEMORY_LIMIT_PCT,
  gpuMemoryLimitPct,
  guardedFitTargetsMiB,
  limitedGpus,
  loadRefusal,
} from './memoryGuard'

const GIB = 1024 ** 3

describe('gpuMemoryLimitPct', () => {
  it('defaults to 85 when blank or unreadable', () => {
    expect(DEFAULT_GPU_MEMORY_LIMIT_PCT).toBe(85)
    expect(gpuMemoryLimitPct(undefined)).toBe(85)
    expect(gpuMemoryLimitPct('')).toBe(85)
    expect(gpuMemoryLimitPct('abc')).toBe(85)
  })
  it('reads numbers and numeric strings, clamped to 10..100', () => {
    expect(gpuMemoryLimitPct(70)).toBe(70)
    expect(gpuMemoryLimitPct('90')).toBe(90)
    expect(gpuMemoryLimitPct(150)).toBe(100)
    expect(gpuMemoryLimitPct(0)).toBe(10)
    expect(gpuMemoryLimitPct(-5)).toBe(10)
  })
})

describe('guardedFitTargetsMiB', () => {
  it('keeps the larger of fit_target and the share above the limit', () => {
    // 15% of 16384 = 2458 (rounded up) beats the 1024 default.
    expect(guardedFitTargetsMiB('1024', [16384], 85)).toEqual([2458])
    // A user fit_target above the share stays.
    expect(guardedFitTargetsMiB('4096', [16384], 85)).toEqual([4096])
    // Per device: each card gets its own share.
    expect(guardedFitTargetsMiB('', [8192, 24576], 85)).toEqual([1229, 3687])
  })
  it('leaves fit_target alone at 100%', () => {
    expect(guardedFitTargetsMiB('512', [16384], 100)).toEqual([512])
  })
})

describe('limitedGpus', () => {
  const devs = [
    { id: 'Vulkan0', name: 'a', mem: 8192, free: 8000 },
    { id: 'CPU', name: 'cpu', mem: 0, free: 0 },
    { id: 'Vulkan1', name: 'b', mem: 16384, free: 16000 },
  ]
  it('drops the CPU and keeps engine order without a device setting', () => {
    expect(limitedGpus(devs, undefined).map((d) => d.id)).toEqual(['Vulkan0', 'Vulkan1'])
    expect(limitedGpus(devs, '').map((d) => d.id)).toEqual(['Vulkan0', 'Vulkan1'])
  })
  it('follows the device setting, in its order', () => {
    expect(limitedGpus(devs, 'Vulkan1').map((d) => d.id)).toEqual(['Vulkan1'])
    expect(limitedGpus(devs, 'Vulkan1,Vulkan0').map((d) => d.id)).toEqual(['Vulkan1', 'Vulkan0'])
    expect(limitedGpus(devs, 'none')).toEqual([])
  })
})

describe('loadRefusal', () => {
  const gpu12 = [{ mem: 12288, free: 11800 }]
  const base = {
    gpus: gpu12,
    fitTargetsMiB: [1844], // 15% of 12 GiB
    ramAvailableMiB: 8192,
    limitPct: 85,
    gpuTakesAllLayers: false,
  }

  it('lets a model that fits VRAM under the limit load', () => {
    expect(loadRefusal({ ...base, weightsBytes: 6 * GIB })).toBeNull()
  })

  it('lets auto-fit spill a model into free RAM', () => {
    // 9956 MiB of VRAM budget + 8 GiB RAM holds 16 GiB of weights.
    expect(loadRefusal({ ...base, weightsBytes: 16 * GIB })).toBeNull()
  })

  it('refuses a model larger than the VRAM budget plus free RAM', () => {
    const r = loadRefusal({ ...base, weightsBytes: 20 * GIB })
    expect(r).toEqual({ needMiB: 20480, gpuMiB: 9956, ramMiB: 8192, allOnGpu: false })
  })

  it('refuses a model that must sit wholly on the GPU and does not fit there', () => {
    const r = loadRefusal({ ...base, weightsBytes: 11 * GIB, gpuTakesAllLayers: true })
    expect(r).toEqual({ needMiB: 11264, gpuMiB: 9956, ramMiB: 8192, allOnGpu: true })
    expect(
      loadRefusal({ ...base, weightsBytes: 9 * GIB, gpuTakesAllLayers: true })
    ).toBeNull()
  })

  it('is off at 100% and never blocks on what it cannot read', () => {
    expect(loadRefusal({ ...base, weightsBytes: 99 * GIB, limitPct: 100 })).toBeNull()
    expect(loadRefusal({ ...base, weightsBytes: 0 })).toBeNull()
    expect(
      loadRefusal({ ...base, weightsBytes: 99 * GIB, ramAvailableMiB: undefined })
    ).toBeNull()
  })

  it('with no GPU, needs the weights to fit free RAM', () => {
    expect(
      loadRefusal({ ...base, gpus: [], fitTargetsMiB: [], weightsBytes: 9 * GIB })
    ).toEqual({ needMiB: 9216, gpuMiB: 0, ramMiB: 8192, allOnGpu: false })
  })
})
