// What a Hub card says about a model, read from its name and tags. Apart from
// huggingface.ts, which translates: the phone app sorts models with these and
// must not load the desktop's strings.
import type { HuggingFaceFile, HuggingFaceModel } from '@/lib/huggingface'

export function inferParameterCount(model: HuggingFaceModel): number | null {
  const haystack = [model.id, ...model.tags].join(' ')
  const matches = [...haystack.matchAll(/(?:^|[-_\s])(\d+(?:\.\d+)?)\s*[bB](?:[-_\s]|$)/g)]
  if (!matches.length) return null
  const values = matches.map((m) => Number(m[1])).filter(Number.isFinite)
  return values.length ? Math.max(...values) : null
}

export function inferModalities(model: HuggingFaceModel, files: HuggingFaceFile[] = []): string[] {
  const tags = model.tags.map((t) => t.toLowerCase())
  const out = new Set<string>()
  if (model.pipelineTag?.includes('image') || tags.some((t) => /vision|multimodal|image-text/.test(t))) out.add('vision')
  if (model.pipelineTag?.includes('audio') || tags.some((t) => /audio|speech/.test(t))) out.add('audio')
  if (tags.some((t) => /embedding|feature-extraction/.test(t))) out.add('embedding')
  if (files.some((f) => f.name.toLowerCase().includes('mmproj'))) out.add('multimodal')
  if (!out.size) out.add('text')
  return [...out]
}
