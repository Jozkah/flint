import { useEffect, useState } from 'react'
import { invokeCommand as invoke } from '@/lib/backend'
import { possibleCopies, type SandboxCopies } from '@/lib/coworkSandboxApply'

const NONE: SandboxCopies = {}

/**
 * Which folders of a session's sandbox are a copy of an attached one, told by the
 * files in them (backend: `agent_sandbox_copies`). Without a session nothing is
 * asked.
 */
export function useSandboxCopies(
  session: string | undefined,
  sandboxRoot: string | null,
  folders: readonly string[],
  changed: readonly { path: string }[]
): SandboxCopies {
  const [found, setFound] = useState<{ key: string; copies: SandboxCopies } | null>(null)
  const names = possibleCopies(sandboxRoot, folders, changed.map((one) => one.path))
  const key = session && names.length > 0 ? JSON.stringify([session, folders, names]) : null
  useEffect(() => {
    if (!key) return
    let stale = false
    const [session, projects, names] = JSON.parse(key) as [string, string[], string[]]
    invoke<SandboxCopies>('agent_sandbox_copies', { session, projects, names })
      .then((copies) => {
        if (!stale) setFound({ key, copies })
      })
      // Told by the folder's name only then, as before.
      .catch(() => {})
    return () => {
      stale = true
    }
  }, [key])
  return key && found?.key === key ? found.copies : NONE
}
