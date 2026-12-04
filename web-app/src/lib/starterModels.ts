import {
  groupHuggingFaceFiles,
  type HuggingFaceFile,
  type HuggingFaceFileGroup,
} from '@/lib/huggingface'
import { fitOfGroup, type FitContext } from '@/lib/huggingfaceFit'

/** What a starter model is good at, shown as small chips. */
export type StarterUse = 'chat' | 'tools' | 'reasoning' | 'vision'

export type StarterModel = {
  /** Stable key; also names its blurb (`hub:starter.models.<id>`). */
  id: string
  /** Hugging Face repository id. */
  repo: string
  /** The recommended GGUF file in that repository. */
  file: string
  /** Size of `file` in bytes, as the Hub lists it. */
  sizeBytes: number
  /** Parameter count in billions (effective, for Gemma's E-models). */
  paramsB: number
  /** llama.cpp architecture from the file's header. */
  architecture: string
  uses: StarterUse[]
  /** Vision projector downloaded with it, for a model that reads images. */
  mmproj?: { file: string; sizeBytes: number }
}

/**
 * Small models a new user can download and run right away, lightest first and
 * most capable last. Every repo id, file name, size and architecture was read
 * from the Hugging Face API (2026-12-04); check them again there when editing.
 */
export const STARTER_MODELS: StarterModel[] = [
  {
    id: 'qwen3-1.7b',
    repo: 'unsloth/Qwen3-1.7B-GGUF',
    file: 'Qwen3-1.7B-Q4_K_M.gguf',
    sizeBytes: 1_107_409_472,
    paramsB: 1.7,
    architecture: 'qwen3',
    uses: ['chat', 'tools'],
  },
  {
    id: 'gemma-4-e2b',
    repo: 'unsloth/gemma-4-E2B-it-GGUF',
    file: 'gemma-4-E2B-it-Q4_K_M.gguf',
    sizeBytes: 3_106_738_272,
    paramsB: 2,
    architecture: 'gemma4',
    uses: ['chat', 'vision'],
    mmproj: { file: 'mmproj-F16.gguf', sizeBytes: 985_654_080 },
  },
  {
    id: 'qwen3-4b',
    repo: 'Qwen/Qwen3-4B-GGUF',
    file: 'Qwen3-4B-Q4_K_M.gguf',
    sizeBytes: 2_497_280_256,
    paramsB: 4,
    architecture: 'qwen3',
    uses: ['tools', 'reasoning', 'chat'],
  },
]

/**
 * The file group to download for a starter, and the repo's groups it is
 * downloaded with (vision projector, draft). Uses the live listing once it
 * has the file; until then (or if it is never read) the listed files.
 */
export function starterGroups(
  entry: StarterModel,
  liveFiles: HuggingFaceFile[]
): { group: HuggingFaceFileGroup; groups: HuggingFaceFileGroup[] } {
  const live = groupHuggingFaceFiles(liveFiles)
  const found = live.find(
    (group) => group.kind === 'model' && group.primary.name === entry.file
  )
  if (found) return { group: found, groups: live }
  const groups = groupHuggingFaceFiles([
    { name: entry.file, size: entry.sizeBytes },
    ...(entry.mmproj
      ? [{ name: entry.mmproj.file, size: entry.mmproj.sizeBytes }]
      : []),
  ])
  const group = groups.find((g) => g.kind === 'model') ?? groups[0]
  return { group, groups }
}

/**
 * The starter to suggest first on this machine: the most capable one that
 * fits in memory, else the lightest.
 */
export function bestStarter(
  entries: StarterModel[],
  context: FitContext,
  filesFor: (entry: StarterModel) => HuggingFaceFile[] = () => []
): StarterModel | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const { group, groups } = starterGroups(entries[i], filesFor(entries[i]))
    if (fitOfGroup(group, groups, context).verdict === 'fits') return entries[i]
  }
  return entries[0]
}
