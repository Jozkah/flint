import type { HardwareData } from '@/hooks/useHardware'
import { parseGgufArchitecture } from '@/lib/ggufHeader'
import i18n from '@/i18n'
import {
  approxWeightsBytes,
  chooseMmproj,
  getHuggingFaceGgufHeader,
  groupHuggingFaceFiles,
  mlxWeightsBytes,
  quantPreference,
  repoLooksMlx,
  type HuggingFaceFile,
  type HuggingFaceFileGroup,
  type HuggingFaceModel,
} from '@/lib/huggingface'
import {
  assessModelFit,
  DEFAULT_CTX_LENGTH,
  kvArchitectureFromGguf,
  type FitAssessment,
  type FitInput,
  type FitVerdict,
  type KvArchitecture,
} from '@/lib/modelCompatibility'

/** What the fit estimate for a Hugging Face variant is computed against. */
export type FitContext = {
  hardware: HardwareData
  devices?: FitInput['devices']
  /** From the model's own GGUF header; without it the cache is estimated. */
  architecture?: KvArchitecture | null
  /** Used to size a variant whose file length the listing did not give. */
  parameterBillions?: number | null
}

export type GroupFit = FitAssessment & {
  /** True when the weights were sized from parameters, not a real file length. */
  sizeEstimated: boolean
}

/**
 * Whether a variant is expected to run here. A vision model's projector is
 * downloaded with it, so it counts against memory too.
 */
export function fitOfGroup(
  group: HuggingFaceFileGroup,
  groups: HuggingFaceFileGroup[],
  context: FitContext
): GroupFit {
  const known = group.totalSize
  const weightsBytes =
    known ?? approxWeightsBytes(context.parameterBillions ?? null, group.quantization)
  return {
    ...assessModelFit({
      weightsBytes,
      mmprojBytes: chooseMmproj(groups)?.totalSize ?? 0,
      ctxLength: DEFAULT_CTX_LENGTH,
      hardware: context.hardware,
      devices: context.devices,
      architecture: context.architecture ?? null,
    }),
    sizeEstimated: known == null && weightsBytes != null,
  }
}

function fitRank(verdict: FitVerdict): number {
  if (verdict === 'fits') return 500
  if (verdict === 'fits-partial-offload') return 400
  if (verdict === 'tight') return 300
  if (verdict === 'unknown') return 200
  return 0
}

/** The variant that runs best here: fits first, then the better quantization. */
export function bestGroup(
  groups: HuggingFaceFileGroup[],
  context: FitContext
): HuggingFaceFileGroup | undefined {
  const models = groups.filter((group) => group.kind === 'model')
  if (!models.length) return undefined
  // One fit assessment per variant, not two per comparison.
  const scored = models.map((group) => ({
    group,
    score:
      fitRank(fitOfGroup(group, groups, context).verdict) +
      quantPreference(group.quantization),
  }))
  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score
    return (
      (a.group.totalSize ?? Number.MAX_SAFE_INTEGER) -
      (b.group.totalSize ?? Number.MAX_SAFE_INTEGER)
    )
  })
  return scored[0].group
}

/**
 * The fit of the variant a repo would be downloaded as (the best one for this
 * machine), or null when its files are not known well enough to say. MLX
 * repos are sized from their weight files.
 */
export function repoFit(
  model: HuggingFaceModel,
  files: HuggingFaceFile[],
  context: FitContext
): GroupFit | null {
  if (repoLooksMlx(model)) {
    const bytes = mlxWeightsBytes(files)
    if (!bytes) return null
    return {
      ...assessModelFit({
        weightsBytes: bytes,
        ctxLength: DEFAULT_CTX_LENGTH,
        hardware: context.hardware,
        devices: context.devices,
      }),
      sizeEstimated: false,
    }
  }
  const groups = groupHuggingFaceFiles(files)
  const best = bestGroup(groups, context)
  return best ? fitOfGroup(best, groups, context) : null
}

/**
 * Whether the "fits my hardware" filter keeps a repo. Only a verdict of
 * `exceeds` hides it: an unknown fit (no file sizes listed) stays, since the
 * estimate is a guess and hiding it would drop models it cannot judge.
 */
export function repoFitsHardware(fit: GroupFit | null): boolean {
  return fit === null || fit.verdict !== 'exceeds'
}

/** One line on how firm an estimate is, for a tooltip beside the verdict. */
export function fitBasis(fit: GroupFit): string {
  const parts: string[] = []
  parts.push(
    i18n.t(fit.kvMethod === 'gguf-metadata' ? 'hub:fit.basis.fromFile' : 'hub:fit.basis.fromSize')
  )
  if (fit.sizeEstimated) parts.push(i18n.t('hub:fit.basis.sizeEstimated'))
  if (fit.assumptions.includes('gpu-disabled-in-settings')) {
    parts.push(i18n.t('hub:fit.basis.gpuOff'))
  }
  return parts.join(' ')
}

const architectures = new Map<string, Promise<KvArchitecture | null>>()

/**
 * The attention shape of a repository, read once from the start of one of its
 * GGUF files (every quantization of a model shares it). Called only when the
 * user opens a model or expands its variants, and cached per repository.
 */
export function loadRepoArchitecture(
  repo: string,
  groups: HuggingFaceFileGroup[],
  token?: string
): Promise<KvArchitecture | null> {
  const cached = architectures.get(repo)
  if (cached) return cached
  const models = groups.filter((group) => group.kind === 'model')
  const smallest = [...models].sort(
    (a, b) => (a.totalSize ?? Infinity) - (b.totalSize ?? Infinity)
  )[0]
  if (!smallest) return Promise.resolve(null)
  const pending = getHuggingFaceGgufHeader(repo, smallest.primary.name, token)
    .then((bytes) => kvArchitectureFromGguf(parseGgufArchitecture(bytes)))
    .catch(() => {
      // Not cached: a later attempt (network back, token added) may work.
      architectures.delete(repo)
      return null
    })
  architectures.set(repo, pending)
  return pending
}

/** The short fit label a Hub card shows for a verdict. */
export function fitLabel(verdict: FitVerdict, t: (key: string) => string): string {
  if (verdict === 'fits') return t('sweep:hub.fitsInMemory')
  if (verdict === 'fits-partial-offload') return t('sweep:hub.partialOffload')
  if (verdict === 'tight') return t('sweep:hub.tightFit')
  if (verdict === 'exceeds') return t('sweep:hub.mayExceed')
  return t('sweep:hub.fitUnknown')
}

/** The chip tone that goes with a verdict. */
export function fitTone(verdict: FitVerdict): 'ok' | 'warn' | 'err' | 'neutral' {
  if (verdict === 'fits') return 'ok'
  if (verdict === 'fits-partial-offload' || verdict === 'tight') return 'warn'
  if (verdict === 'exceeds') return 'err'
  return 'neutral'
}
