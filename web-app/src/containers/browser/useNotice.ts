import { useEffect, useState } from 'react'

const NOTICE_MS = 7000

/** One line for the browser window (`BrowserFrame`) that goes away by itself. */
export function useNotice(): [notice: string, say: (text: string) => void] {
  const [notice, setNotice] = useState('')
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), NOTICE_MS)
    return () => clearTimeout(timer)
  }, [notice])
  return [notice, setNotice]
}
