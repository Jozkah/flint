// What the `RemoteExtras` groups share: translation, the data folder and
// error text.

import { sessionWorkspacePath } from '@janhq/tauri-plugin-agent-tools-api'
import { getServiceHub } from '@/hooks/useServiceHub'
import { useCoworkUserEdits } from '@/hooks/useCoworkUserEdits'
import { collectCodeFileDiffs } from '@/lib/coworkDiffs'
import { isFlintInternalPath } from '@/lib/coworkSandboxApply'
import { i18n } from '@/i18n/react-i18next-compat'
import { errorText } from '../errorText'
import type { coworkTurnsOf } from './sessionViews'

export const t = (key: string, values?: Record<string, unknown>) => i18n.t(key, values) as string

export async function dataFolder(): Promise<string> {
  const folder = await getServiceHub().app().getJanDataFolder()
  if (!folder) throw new Error(t('remote:phone.noDataFolder'))
  return folder
}

/** The changes of a session as the desktop's Changes panel lists them: the
 * agent's and the user's own saves, without Flint's bookkeeping files. */
export async function coworkDiffsOf(found: NonNullable<ReturnType<typeof coworkTurnsOf>>) {
  const id = found.session.id
  const sandbox = await sandboxOf(id)
  const edits = useCoworkUserEdits.getState().bySession[id]?.edits
  return collectCodeFileDiffs(found.turns, found.subagents, edits).filter((d) => !isFlintInternalPath(sandbox, d.path))
}

/** The session's own writable folder, or null when it cannot be told. */
export async function sandboxOf(sessionId: string): Promise<string | null> {
  try {
    return await sessionWorkspacePath(await dataFolder(), sessionId)
  } catch {
    return null
  }
}

export const messageOf = errorText
