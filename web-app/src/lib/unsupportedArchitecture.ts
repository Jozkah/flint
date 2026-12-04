// Whether the bundled llama.cpp can load a Hugging Face GGUF at all, asked of
// its header before the multi-GB files are pulled. Only a positive answer
// counts: an architecture that is known and absent from the engine. A header
// that cannot be read (gated repository, offline, odd server) says nothing, so
// the download goes ahead as it always did.

import { readGgufMetadata } from '@janhq/tauri-plugin-llamacpp-api'
import { toast } from 'sonner'
import { i18n } from '@/i18n/react-i18next-compat'
import {
  LLAMA_CPP_ARCHITECTURES,
  LLAMA_CPP_ARCHITECTURES_TAG,
} from '@/lib/llamaArchitectures.generated'
import { repoLooksMlx, type HuggingFaceModel } from '@/lib/huggingface'

export function isArchitectureSupported(architecture: string): boolean {
  return LLAMA_CPP_ARCHITECTURES.includes(architecture.trim().toLowerCase())
}

export function huggingFaceFileUrl(
  repo: string,
  revision: string | null | undefined,
  filename: string
): string {
  const path = filename.split('/').map(encodeURIComponent).join('/')
  return `https://huggingface.co/${repo}/resolve/${encodeURIComponent(revision || 'main')}/${path}`
}

/**
 * Hugging Face reads one GGUF per repository, and sometimes it is a vision
 * projector or a control vector rather than the model. Those name no model
 * architecture, so they say nothing about whether the model loads.
 */
const AUXILIARY_ARCHITECTURES = new Set(['clip', 'controlvector'])

/** The listed architecture when the engine lacks it, else null. */
export function listedUnsupportedArchitecture(architecture?: string | null): string | null {
  const name = architecture?.trim()
  if (!name || AUXILIARY_ARCHITECTURES.has(name.toLowerCase())) return null
  return isArchitectureSupported(name) ? null : name
}

export type HubEngineSupport =
  | { kind: 'supported' }
  | { kind: 'unsupported'; architecture: string }
  | { kind: 'uncertain'; reason: 'noGguf' | 'unknownArchitecture' | 'notChat' }

/**
 * Tasks a GGUF repository can be tagged with whose model is not a chat model,
 * though its file may load: Janus-Pro's language half is a plain llama, but
 * the model is built to draw pictures.
 */
const NOT_CHAT_TASKS = new Set(['text-to-image', 'text-to-video', 'image-to-image', 'any-to-any'])

/**
 * Whether the bundled llama.cpp can be expected to run a Hub listing, judged
 * from what Hugging Face reports before anything is downloaded. MLX
 * repositories and repositories whose files are not listed are not judged.
 */
export function hubEngineSupport(
  model: Pick<HuggingFaceModel, 'id' | 'tags' | 'files' | 'pipelineTag' | 'libraryName' | 'ggufArchitecture'>
): HubEngineSupport {
  if (repoLooksMlx(model as HuggingFaceModel)) return { kind: 'supported' }
  const unsupported = listedUnsupportedArchitecture(model.ggufArchitecture)
  if (unsupported) return { kind: 'unsupported', architecture: unsupported }
  const architecture = model.ggufArchitecture?.trim().toLowerCase()
  const files = model.files ?? []
  if (files.length && !files.some((file) => file.name.toLowerCase().endsWith('.gguf'))) {
    return { kind: 'uncertain', reason: 'noGguf' }
  }
  if (model.pipelineTag && NOT_CHAT_TASKS.has(model.pipelineTag.toLowerCase())) {
    return { kind: 'uncertain', reason: 'notChat' }
  }
  if (files.length && (!architecture || AUXILIARY_ARCHITECTURES.has(architecture))) {
    return { kind: 'uncertain', reason: 'unknownArchitecture' }
  }
  return { kind: 'supported' }
}

type ReadHeader = (url: string) => Promise<{ metadata?: Record<string, string> }>

/**
 * The architecture named by the model file's header when the bundled engine
 * does not list it, else null. Reads only the start of the file.
 */
export async function findUnsupportedArchitecture(input: {
  repo: string
  revision?: string | null
  filename: string
  read?: ReadHeader
}): Promise<string | null> {
  const read = input.read ?? (readGgufMetadata as ReadHeader)
  try {
    const meta = await read(huggingFaceFileUrl(input.repo, input.revision, input.filename))
    const architecture = meta?.metadata?.['general.architecture']
    if (typeof architecture !== 'string' || !architecture.trim()) return null
    return isArchitectureSupported(architecture) ? null : architecture.trim()
  } catch {
    return null
  }
}

/** Asks whether to download a model the engine cannot load. Dismissing says no. */
export function confirmUnsupportedArchitecture(architecture: string): Promise<boolean> {
  return new Promise((resolve) => {
    const t = i18n.t.bind(i18n)
    toast.warning(t('model-errors:unsupportedArchTitle'), {
      description: t('model-errors:unsupportedArchDescription', {
        architecture,
        tag: LLAMA_CPP_ARCHITECTURES_TAG,
      }),
      duration: Infinity,
      action: { label: t('model-errors:unsupportedArchDownload'), onClick: () => resolve(true) },
      cancel: { label: t('model-errors:unsupportedArchCancel'), onClick: () => resolve(false) },
      onDismiss: () => resolve(false),
    })
  })
}
