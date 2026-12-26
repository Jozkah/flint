import { create } from 'zustand'
import {
  directEditAuthorize,
  directEditCapability,
  managedWorktreeCapability,
  directEditRevoke,
  directEditRevokeSession,
} from '@janhq/tauri-plugin-agent-tools-api'
import type { LiveGrant } from '@/lib/coworkAccess'
import { errorText } from '@/lib/errorText'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'

/**
 * The grants this renderer believes the backend is holding.
 *
 * Deliberately not persisted, and the omission is the design. The backend keeps
 * its grants in process memory, so a restart leaves it holding none; if this
 * store wrote them to disk, a restored session would show "editable" while
 * nothing could actually be written, which is the class of false claim this
 * whole rework exists to remove. Restarting therefore returns every session to
 * Review only until the user confirms again — not by a cleanup step that could
 * be forgotten, but because there is nowhere for the id to have survived.
 *
 * Grant ids are authority-bearing even though they are opaque. They stay in
 * this store and in the command arguments of the run that owns them: never in a
 * prompt, a message, an activity row, or anything shown to a user.
 */

export type CapabilityState =
  /** Not asked yet, or the answer has not arrived. */
  | { known: false; reason: 'loading' }
  /** The query failed. Not permission — the absence of an answer. */
  | { known: false; reason: 'failed'; message: string }
  | {
      known: true
      /** The sandbox can hold a run to the user's own folder. */
      directEdit: boolean
      /**
       * The sandbox can hold a run to a worktree Flint owns. True on Windows,
       * where `directEdit` is not: AppContainer grants Flint's own folders but
       * will not write an ACE onto the user's.
       */
      managedWorktree: boolean
    }

export type AuthorizeOutcome =
  | { ok: true; grant: LiveGrant }
  | { ok: false; reason: string }

type DirectEditGrantsState = {
  capability: CapabilityState
  /** Live grants, by the session each was issued to. */
  bySession: Record<string, LiveGrant>
  /**
   * Bumped per session whenever its request is superseded, so a reply that
   * arrives after the user moved on can be recognised as belonging to a
   * question nobody is waiting on any more. Per session, so asking for one
   * session never discards another session's grant in flight.
   */
  generation: Record<string, number>

  refreshCapability: () => Promise<void>
  authorize: (
    sessionId: string,
    folder: string,
    dataFolder: string,
    /**
     * The session's extra attached folders, covered by the same grant. They
     * are attached directly even when `folder` is a managed worktree.
     */
    extraFolders?: readonly string[],
    /**
     * False grants `extraFolders` alone: `folder` stays read-only and the
     * backend refuses writes there. Absent or true: `folder` is writable.
     */
    mainWritable?: boolean
  ) => Promise<AuthorizeOutcome>
  /** Withdraw this session's grant, backend first. */
  revokeSession: (sessionId: string) => Promise<boolean>
  grantFor: (sessionId: string | null | undefined) => LiveGrant | undefined
  /** Drop local state without calling the backend, when it is already gone. */
  forget: (sessionId: string) => void
}

/** Shared so a rejected Tauri command never renders as `[object Object]`. */
const messageOf = errorText

/** What each grant was asked for: the folders, and whether the first is writable. */
const askedFor = new WeakMap<LiveGrant, string>()
/** The questions that are on their way, by session. */
const asking = new Map<string, { question: string; answer: Promise<AuthorizeOutcome> }>()

/** Ask the backend. The last question asked for a session is the one that counts. */
async function ask(
  sessionId: string,
  folder: string,
  dataFolder: string,
  extraFolders?: readonly string[],
  mainWritable?: boolean
): Promise<AuthorizeOutcome> {
  const { getState: get, setState: set } = useDirectEditGrants
  const generation = (get().generation[sessionId] ?? 0) + 1
  set((s) => ({ generation: { ...s.generation, [sessionId]: generation } }))
  let grantId: string
  try {
    grantId =
      mainWritable === false
        ? await directEditAuthorize(
            dataFolder,
            sessionId,
            folder,
            [...(extraFolders ?? [])],
            false
          )
        : extraFolders && extraFolders.length > 0
        ? await directEditAuthorize(dataFolder, sessionId, folder, [
            ...extraFolders,
          ])
        : await directEditAuthorize(dataFolder, sessionId, folder)
  } catch (e) {
    return { ok: false, reason: messageOf(e) }
  }

  // The reply outlived the question. Something else has been asked since —
  // a different folder, a different session, or a cancellation — so this
  // grant is authority nobody asked for. Hand it back rather than holding
  // it: a grant the UI has forgotten is exactly the hidden authority this
  // store exists to prevent.
  if (get().generation[sessionId] !== generation) {
    void directEditRevoke(grantId).catch(() => {})
    return { ok: false, reason: 'superseded' }
  }

  const grant: LiveGrant = { sessionId, folder, grantId }
  set((s) => ({ bySession: { ...s.bySession, [sessionId]: grant } }))
  return { ok: true, grant }
}

export const useDirectEditGrants = create<DirectEditGrantsState>()(
  (set, get) => ({
    capability: { known: false, reason: 'loading' },
    bySession: {},
    generation: {},

    refreshCapability: async () => {
      try {
        const [directEdit, managedWorktree] = await Promise.all([
          directEditCapability(),
          managedWorktreeCapability(),
        ])
        set({ capability: { known: true, directEdit, managedWorktree } })
      } catch (e) {
        // An unanswered question is not a yes. `effectiveAccess` reads this as
        // `capability-unknown` and keeps the session in Review only.
        set({
          capability: { known: false, reason: 'failed', message: messageOf(e) },
        })
      }
    },

    // The same right twice is one grant: the backend holds one for a session, and a
    // second would end the one that a run may have begun with.
    authorize: (sessionId, folder, dataFolder, extraFolders, mainWritable) => {
      const question = JSON.stringify([
        folder,
        dataFolder,
        extraFolders ?? [],
        mainWritable !== false,
      ])
      const underway = asking.get(sessionId)
      if (underway?.question === question) return underway.answer
      const held = get().bySession[sessionId]
      if (!underway && held && askedFor.get(held) === question) {
        return Promise.resolve({ ok: true, grant: held })
      }
      const answer = ask(sessionId, folder, dataFolder, extraFolders, mainWritable).then(
        (outcome) => {
          if (outcome.ok) askedFor.set(outcome.grant, question)
          if (asking.get(sessionId)?.answer === answer) asking.delete(sessionId)
          return outcome
        }
      )
      asking.set(sessionId, { question, answer })
      return answer
    },

    revokeSession: async (sessionId) => {
      asking.delete(sessionId)
      const grant = get().bySession[sessionId]
      // Superseding first: a reply still in flight must not install itself
      // after this.
      set((s) => ({
        generation: {
          ...s.generation,
          [sessionId]: (s.generation[sessionId] ?? 0) + 1,
        },
      }))
      if (!grant) {
        // Nothing local, but the backend may still hold something for this
        // session — a reply that raced us. Asking is idempotent.
        try {
          await directEditRevokeSession(sessionId)
          return true
        } catch {
          return false
        }
      }

      let revoked = false
      try {
        await directEditRevoke(grant.grantId)
        revoked = true
      } catch {
        revoked = false
      }
      // Local state is cleared either way: continuing to show a grant the user
      // asked to remove would be worse than a stale one on the backend, which
      // resolves for nothing once the session moves on. The caller is told, so
      // it can say what actually happened rather than claiming success.
      set((s) => {
        const next = { ...s.bySession }
        delete next[sessionId]
        return { bySession: next }
      })
      return revoked
    },

    grantFor: (sessionId) =>
      sessionId ? get().bySession[sessionId] : undefined,

    forget: (sessionId) => {
      asking.delete(sessionId)
      set((s) => {
        if (!(sessionId in s.bySession)) return s
        const next = { ...s.bySession }
        delete next[sessionId]
        return {
          bySession: next,
          generation: {
            ...s.generation,
            [sessionId]: (s.generation[sessionId] ?? 0) + 1,
          },
        }
      })
    },
  })
)

/**
 * A grant is scoped to the exact primary folder it was issued for. Changing the
 * session binding must therefore withdraw the old grant; otherwise Cowork sees
 * a truthy `liveGrant`, skips its automatic authorization effect, and the UI can
 * say "Edit this folder" while the backend still only authorizes the previous
 * folder. Once this revocation clears local state, Cowork's existing auto-edit
 * effect obtains a fresh grant for the newly attached folder.
 */
useCoworkSessions.subscribe((state, previous) => {
  const previousById = new Map(previous.sessions.map((session) => [session.id, session]))

  for (const session of state.sessions) {
    const before = previousById.get(session.id)
    if (!before || before.folder === session.folder) continue

    const grant = useDirectEditGrants.getState().bySession[session.id]
    if (!grant || grant.folder === session.folder) continue

    void useDirectEditGrants.getState().revokeSession(session.id)
  }
})
