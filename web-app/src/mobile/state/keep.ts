// What this device keeps over a reload: text typed but not sent, and messages
// the computer has not taken yet. Both are gone once the device is unpaired.
//
// One storage entry each, so two open tabs never overwrite each other's.

import { app } from './app'
import { live, type PendingSend } from './live'

const MAX_AGE_MS = 30 * 24 * 60 * 60_000

type Kept<T> = { at: number; v: T }

function shelf<T>(prefix: string) {
  // Stands in where the browser refuses storage (private mode, a full quota).
  const memory = new Map<string, T>()
  const keys = () => {
    try {
      return Object.keys(localStorage).filter((k) => k.startsWith(prefix))
    } catch {
      return []
    }
  }
  const read = (key: string): Kept<T> | null => {
    try {
      return JSON.parse(localStorage.getItem(key) ?? 'null') as Kept<T> | null
    } catch {
      return null
    }
  }
  const drop = (id: string) => {
    memory.delete(id)
    try {
      localStorage.removeItem(prefix + id)
    } catch {
      // Nothing was stored.
    }
  }
  return {
    get: (id: string): T | undefined => memory.get(id) ?? read(prefix + id)?.v,
    set(id: string, v: T) {
      try {
        localStorage.setItem(prefix + id, JSON.stringify({ at: Date.now(), v } satisfies Kept<T>))
        memory.delete(id)
      } catch {
        memory.set(id, v)
      }
    },
    drop,
    all: (): T[] => keys().flatMap((k) => read(k)?.v ?? []),
    dropWhere(old: (at: number) => boolean) {
      for (const k of keys()) if (old(read(k)?.at ?? 0)) drop(k.slice(prefix.length))
    },
    clear() {
      memory.clear()
      keys().forEach((k) => drop(k.slice(prefix.length)))
    },
  }
}

const drafts = shelf<string>('flint-remote-draft:')
const outbox = shelf<PendingSend>('flint-remote-unsent:')

/** The text left in a message box; `box` is the conversation (`chat:<id>`) or
 * `new` for the start page. */
export const readDraft = (box: string): string => drafts.get(box) ?? ''

export function writeDraft(box: string, text: string) {
  if (text) drafts.set(box, text)
  else drafts.drop(box)
}

const unsent = (p: PendingSend) => p.id !== 'new' && (p.status === 'sending' || p.status === 'waiting' || p.status === 'failed')

/** Brings back what was not sent before a reload, as not sent: it goes out
 * only when asked to. Then keeps the list up to date until stopped. */
export function startKeeping(): () => void {
  const tooOld = (at: number) => Date.now() - at > MAX_AGE_MS
  drafts.dropWhere(tooOld)
  outbox.dropWhere(tooOld)
  let last = live.get().pending
  const back = outbox.all().filter((p) => !last.some((x) => x.clientId === p.clientId))
  if (back.length) {
    last = [...back.sort((a, b) => a.at - b.at).map((p) => ({ ...p, status: 'failed' as const })), ...last]
    live.set({ pending: last })
  }
  const stopLive = live.subscribe(() => {
    const now = live.get().pending
    if (now === last) return
    for (const p of last) if (!now.some((x) => x.clientId === p.clientId)) outbox.drop(p.clientId)
    for (const p of now) {
      if (last.includes(p)) continue
      if (unsent(p)) outbox.set(p.clientId, p)
      else outbox.drop(p.clientId)
    }
    last = now
  })
  const stopApp = app.subscribe(() => {
    if (app.get().auth !== 'unpaired') return
    drafts.clear()
    outbox.clear()
    if (live.get().pending.length) live.set({ pending: [] })
  })
  return () => {
    stopLive()
    stopApp()
  }
}
