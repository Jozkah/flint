import { useEffect, useState } from 'react'
import { invokeCommand as invoke } from '@/lib/backend'
import { possibleCopies, type SandboxCopies } from '@/lib/coworkSandboxApply'

const NONE: SandboxCopies = {}

/**
 * Which folders of a session's sandbox are a copy of an attached one, told by the
 * files in them (backend: `agent_sandbox_copies`). Asked again for each file the
 * session writes: the first one of a folder tells little. Without a session nothing
 * is asked.
 */
export function useSandboxCopies(
  session: string | undefined,
  sandboxRoot: string | null,
  folders: readonly string[],
  changed: readonly { path: string }[]
): SandboxCopies {
  const [found, setFound] = useState<{ session: string; copies: SandboxCopies } | null>(null)
  const paths = changed.map((one) => one.path)
  const names = possibleCopies(sandboxRoot, folders, paths)
  const key = session && names.length > 0 ? JSON.stringify([session, folders, names, paths]) : null
  useEffect(() => {
    if (!key) return
    let stale = false
    const [session, projects, names] = JSON.parse(key) as [string, string[], string[]]
    invoke<SandboxCopies>('agent_sandbox_copies', { session, projects, names })
      .then((copies) => {
        if (!stale) setFound({ session, copies })
      })
      // Told by the folder's name only then, as before.
      .catch(() => {})
    return () => {
      stale = true
    }
  }, [key])
  return key && found && found.session === session ? found.copies : NONE
}
