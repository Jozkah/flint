import { useModelProvider } from '@/hooks/useModelProvider'
import { replaceMissingRoomModels } from './ensureModels'
import { ensureKnownWindows } from './unknownWindows'
import type { RoomEditor } from './controller'
import type { Room } from './types'

/**
 * Before a room runs: a model that has gone away is replaced with the user's
 * say, rather than the room starting and suspending that participant, and one
 * with no known window is settled with them, not guessed at. False when they
 * cancel: the room must not start.
 */
export async function settleBeforeStart(
  room: Room,
  update: RoomEditor['updateRoomSettings']
): Promise<boolean> {
  const lookup = (name: string) =>
    useModelProvider.getState().providers.find((p) => p.provider === name)
  const patch = await replaceMissingRoomModels(room, lookup)
  if (patch === null) return false
  if (patch.participants || patch.moderator) await update(room, patch)
  return ensureKnownWindows({ ...room, ...patch })
}
