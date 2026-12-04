/**
 * The GPU memory limit: the most of each GPU's memory local models may use,
 * so the display and other apps keep enough to stay responsive. A model that
 * overcommits a GPU can do worse than fail: on Linux with Vulkan the driver
 * can panic and take the display with it, and nothing comes back to retry.
 * So the limit is applied before a load, never after an out-of-memory error.
 */
import { fitTargetsMiB } from './preset'

/** Percent of each GPU's memory models may use when the setting is blank. */
export const DEFAULT_GPU_MEMORY_LIMIT_PCT = 85

const MIB = 1024 * 1024

/** The `gpu_memory_limit` setting as a percent, 10 to 100; 100 is no limit. */
export function gpuMemoryLimitPct(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_GPU_MEMORY_LIMIT_PCT
  if (typeof value === 'string' && value.trim() === '') {
    return DEFAULT_GPU_MEMORY_LIMIT_PCT
  }
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return DEFAULT_GPU_MEMORY_LIMIT_PCT
  return Math.min(100, Math.max(10, Math.round(n)))
}

/**
 * MiB to keep free on each GPU: the larger of the fit target and the share of
 * the card above the limit. `totalsMiB` is each GPU's size, in the order
 * llama.cpp reads a per-device fit-target list.
 */
export function guardedFitTargetsMiB(
  fitTarget: unknown,
  totalsMiB: readonly number[],
  limitPct: number
): number[] {
  const targets = fitTargetsMiB(fitTarget, totalsMiB.length)
  return totalsMiB.map((total, i) =>
    Math.max(targets[i], Math.ceil((total * (100 - limitPct)) / 100))
  )
}

/**
 * The GPUs a load runs on, in the order llama.cpp numbers them: the CPU is
 * dropped, and a `device` setting ("Vulkan1" or "Vulkan1,Vulkan0") picks and
 * orders them as `--device` does. `none` means no GPU.
 */
export function limitedGpus<T extends { id: string }>(
  devices: readonly T[],
  deviceSetting: unknown
): T[] {
  const gpus = devices.filter((d) => !/^cpu/i.test(d.id))
  const wanted =
    typeof deviceSetting === 'string'
      ? deviceSetting
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s !== '')
      : []
  if (wanted.length === 0) return gpus
  return wanted
    .map((id) => gpus.find((d) => d.id === id))
    .filter((d): d is T => d !== undefined)
}

/** Why a load is refused, in MiB; `null` when it may go ahead. */
export type LoadRefusal = {
  needMiB: number
  /** VRAM the model may take: free memory minus what is kept free. */
  gpuMiB: number
  ramMiB: number
  /** The model goes wholly onto the GPU (auto-fit off or all layers asked for). */
  allOnGpu: boolean
} | null

/**
 * Whether a model's weights fit within the limit. With auto-fit placing the
 * layers, they may spill into system RAM, so the VRAM budget and free RAM
 * together must hold them; when every layer goes to the GPU, the VRAM budget
 * alone must. Anything unknown (no size, no RAM reading) lets the load go:
 * this guards against a known overcommit, it does not second-guess.
 */
export function loadRefusal(input: {
  weightsBytes: number
  /** GPUs the load runs on, sizes and free memory in MiB. */
  gpus: ReadonlyArray<{ mem: number; free: number }>
  /** MiB kept free per GPU, from guardedFitTargetsMiB. */
  fitTargetsMiB: readonly number[]
  ramAvailableMiB: number | undefined
  limitPct: number
  gpuTakesAllLayers: boolean
}): LoadRefusal {
  const { weightsBytes, gpus, fitTargetsMiB, ramAvailableMiB } = input
  if (input.limitPct >= 100) return null
  if (!Number.isFinite(weightsBytes) || weightsBytes <= 0) return null
  const needMiB = Math.ceil(weightsBytes / MIB)
  const gpuMiB = gpus.reduce(
    (sum, g, i) =>
      sum + Math.max(0, Math.floor(g.free) - (fitTargetsMiB[i] ?? 0)),
    0
  )
  const ramMiB = Math.max(0, Math.floor(ramAvailableMiB ?? 0))
  if (input.gpuTakesAllLayers && gpus.length > 0 && needMiB > gpuMiB) {
    return { needMiB, gpuMiB, ramMiB, allOnGpu: true }
  }
  if (ramAvailableMiB === undefined) return null
  if (needMiB > gpuMiB + ramMiB) {
    return { needMiB, gpuMiB, ramMiB, allOnGpu: false }
  }
  return null
}
