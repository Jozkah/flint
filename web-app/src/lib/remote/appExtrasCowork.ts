// `RemoteExtras` for Cowork: the session's files and previews, as the code
// and preview panels read them.

import { projectListDir, projectReadFile } from '@janhq/tauri-plugin-agent-tools-api'
import { useCoworkWorktrees } from '@/hooks/useCoworkWorktrees'
import { toAssetUrl } from '@/lib/assetPath'
import { changedLines } from '@/lib/coworkDiffs'
import { detectLanguage, relativeToRoot } from '@/lib/coworkCode'
import { artifactsFromTurns } from '@/lib/coworkArtifacts'
import { MAX_PREVIEW_BYTES, previewKindFor, readTextCapped, resolveInRoot } from '@/lib/coworkPreview'
import { coworkTurnsOf } from './sessionViews'
import { currentLivePreview } from './preview'
import type { RemoteExtras } from './extras'
import type { CoworkFileResult, CoworkPreviewResult } from './protocol'
import { t, coworkDiffsOf, dataFolder, messageOf, sandboxOf } from './appExtrasShared'

/** The tree a session works in, as the desktop's file explorer shows it: its
 * worktree when it has one, else the attached folder. */
const treeOf = (session: { id: string; folder: string | null; access?: string }): string | null =>
  (session.access === 'managed-worktree' ? useCoworkWorktrees.getState().bySession[session.id]?.path : undefined) ??
  session.folder

/** A file the session made in its own folder, read as the desktop's preview
 * reads it; undefined when it is not there, null when it is too large. */
async function sandboxText(sessionId: string, path: string): Promise<string | null | undefined> {
  const root = await sandboxOf(sessionId)
  const abs = root ? resolveInRoot(root, path) : null
  if (!abs) return undefined
  try {
    const res = await fetch(await toAssetUrl(abs))
    return res.ok ? await readTextCapped(res, MAX_PREVIEW_BYTES) : undefined
  } catch {
    return undefined
  }
}

/** Cowork: the session's files and previews. */
export const coworkExtras: Pick<RemoteExtras, 'coworkFiles' | 'coworkFile' | 'coworkPreview'> = {
  // CoworkCodePanel's explorer and viewer: the attached project, read-only.
  coworkFiles: async (id, path) => {
    const found = coworkTurnsOf(id)
    if (!found) return null
    const folder = treeOf(found.session)
    if (!folder) return { root: null, entries: [], truncated: false }
    const listing = await projectListDir(await dataFolder(), folder, path)
    return { root: folder, entries: listing.entries, truncated: listing.truncated }
  },
  coworkFile: async (id, path) => {
    const found = coworkTurnsOf(id)
    if (!found) return null
    const folder = treeOf(found.session)
    const diffs = await coworkDiffsOf(found)
    const touched = diffs.map((d) => relativeToRoot(folder, d.path))
    const diff = diffs.find((d) => relativeToRoot(folder, d.path) === path)
    const changed: Record<number, 'add' | 'mod'> = {}
    for (const [line, mark] of Object.entries(changedLines(diff))) {
      changed[Number(line)] = mark.removed ? 'mod' : 'add'
    }
    const base = { path, changed, language: detectLanguage(path).label, touched }
    // Without a folder it may write to, what the session makes is in its own.
    const made = async (): Promise<CoworkFileResult> => {
      const text = touched.includes(path) ? await sandboxText(id, path) : undefined
      return text === undefined
        ? { ...base, status: 'missing', content: '' }
        : { ...base, status: text === null ? 'oversized' : 'ready', content: text ?? '' }
    }
    if (!folder) return made()
    try {
      const file = await projectReadFile(await dataFolder(), folder, path, false)
      if (file.oversized) return { ...base, status: 'oversized', content: '' }
      if (file.binary) return { ...base, status: 'binary', content: '' }
      return { ...base, status: 'ready', content: file.content }
    } catch (e) {
      const message = messageOf(e)
      if (message.startsWith('SENSITIVE:')) return { ...base, status: 'sensitive', content: '' }
      if (message.startsWith('DENIED')) return { ...base, status: 'denied', content: '' }
      return made()
    }
  },

  // CoworkPreviewPanel: the session's artifacts, the chosen one's text.
  coworkPreview: async (id, path) => {
    const found = coworkTurnsOf(id)
    if (!found) return null
    const folder = treeOf(found.session)
    const artifacts = artifactsFromTurns(found.turns, folder)
      .map((a) => relativeToRoot(folder, a.path))
      .filter((p) => ['html', 'svg', 'markdown', 'text'].includes(previewKindFor(p)))
    const chosen = path ?? [...artifacts].reverse().find((p) => previewKindFor(p) === 'html') ?? artifacts[artifacts.length - 1] ?? null
    const lp = currentLivePreview()
    const live = lp?.sessionId === id ? { live: { url: lp.url } } : {}
    const empty: CoworkPreviewResult = { artifacts, path: chosen, kind: null, content: null, ...live }
    if (!chosen) return empty
    const raw = previewKindFor(chosen)
    const kind: CoworkPreviewResult['kind'] = raw === 'html' || raw === 'svg' || raw === 'markdown' || raw === 'text' || raw === 'image' ? raw : 'other'
    if (kind === 'image' || kind === 'other') return { ...empty, kind, note: t('remote:phone.previewOnComputer') }
    try {
      // What the session made is in its own folder unless it may write to the
      // project. Only files it made are read from there.
      const made = artifacts.includes(chosen) ? await sandboxText(id, chosen) : undefined
      if (made === null) return { ...empty, kind, note: t('remote:phone.previewTooLarge') }
      if (made !== undefined) return { ...empty, kind, content: made }
      if (!folder) return { ...empty, kind, note: t('remote:phone.previewNoFolder') }
      const file = await projectReadFile(await dataFolder(), folder, chosen, false)
      if (file.oversized || file.binary || file.content.length > MAX_PREVIEW_BYTES) {
        return { ...empty, kind, note: t('remote:phone.previewTooLarge') }
      }
      return { ...empty, kind, content: file.content }
    } catch (e) {
      return { ...empty, kind, note: messageOf(e) }
    }
  },
}
