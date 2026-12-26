import { useEffect, useState } from 'react'

/**
 * `waiting`, but no longer than `ms` for the same `key`: what is still not there
 * then is done without.
 */
export function useWaitAtMost(waiting: boolean, ms: number, key: string): boolean {
  const [givenUp, setGivenUp] = useState<string | null>(null)
  useEffect(() => {
    if (!waiting) return
    const timer = setTimeout(() => setGivenUp(key), ms)
    return () => clearTimeout(timer)
  }, [waiting, ms, key])
  return waiting && givenUp !== key
}
