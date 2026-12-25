// The strip above every page while the computer cannot be reached: what is on
// screen is then old, and nothing pressed reaches the computer.
import { useEffect, useState } from 'react'
import { I } from '../ui/icons'
import { socket, useApp } from '../state/app'
import { t } from '../i18n'

/** Waking up or switching networks reconnects sooner than this. */
const SHOW_AFTER_MS = 2_000

export function Lost() {
  const connected = useApp((s) => s.conn === 'connected')
  const [shown, setShown] = useState(false)
  const [online, setOnline] = useState(() => navigator.onLine)
  useEffect(() => {
    if (connected) return setShown(false)
    const timer = setTimeout(() => setShown(true), SHOW_AFTER_MS)
    return () => clearTimeout(timer)
  }, [connected])
  useEffect(() => {
    // Losing the network is worth checking at once, as coming back is.
    const changed = () => {
      setOnline(navigator.onLine)
      socket()?.kick(true)
    }
    window.addEventListener('online', changed)
    window.addEventListener('offline', changed)
    return () => {
      window.removeEventListener('online', changed)
      window.removeEventListener('offline', changed)
    }
  }, [])
  if (connected || !shown) return null
  return (
    <div className="lost" role="status" data-testid="lost">
      <I n="offline" size={14} />
      <span>{online ? t('app.cantReach') : t('app.deviceOffline')}</span>
      <button type="button" className="btn sm" onClick={() => socket()?.kick(true)}>
        {t('live.retry')}
      </button>
    </div>
  )
}
