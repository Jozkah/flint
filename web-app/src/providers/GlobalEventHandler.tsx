import { useEffect } from 'react'
import { events } from '@janhq/core'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useServiceHub } from '@/hooks/useServiceHub'
import { useHardware } from '@/hooks/useHardware'
import { useMcpToolProgress } from '@/hooks/useMcpToolProgress'
import { useMcpElicitation } from '@/hooks/useMcpElicitation'
import { useMailboxPresence } from '@/hooks/useMailboxPresence'
import { useMailboxDelivery } from '@/hooks/useMailboxDelivery'
import { useSessionStopRequests } from '@/hooks/useSessionStopRequests'
import { isPlatformTauri, isServedByFlint } from '@/lib/platform/utils'
import { openClickedLinksOnLinux } from '@/services/opener/linuxLinks'

/**
 * GlobalEventHandler handles global events that should be processed across all screens
 * This provider should be mounted at the root level to ensure all screens can benefit from global event handling
 */
export function GlobalEventHandler() {
  const setProviders = useModelProvider((s) => s.setProviders)
  const serviceHub = useServiceHub()
  const setHardwareData = useHardware((state) => state.setHardwareData)

  useMcpToolProgress()
  // An MCP server asking the user for input mid-call (the card is in MainRoot).
  useMcpElicitation()
  // Cross-session agent messaging: presence in the backend registry, and mail
  // delivered into Cowork sessions whichever screen is showing.
  useMailboxPresence()
  useMailboxDelivery()
  // Approved stop_session requests from another session in the project.
  useSessionStopRequests()

  useEffect(() => {
    if (!isPlatformTauri() || !IS_LINUX) return
    return openClickedLinksOnLinux()
  }, [])

  // Probe hardware on mount so Hub fit-status renders before the user
  // visits Settings → Hardware. Linux re-detects after visibility returns
  // because its GPU driver may not be ready after sleep (#6447).
  // A page `flint serve` serves reports the server's machine the same way.
  useEffect(() => {
    if (!isPlatformTauri() && !isServedByFlint()) return

    const probe = async () => {
      try {
        const data = await serviceHub.hardware().getHardwareInfo()
        if (data) setHardwareData(data)
      } catch (e) {
        console.error('Failed to fetch hardware info:', e)
      }
    }

    void probe()

    const handleVisibilityChange = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        await serviceHub.hardware().refreshHardwareInfo()
        const data = await serviceHub.hardware().getHardwareInfo()
        if (data) setHardwareData(data)
      } catch (e) {
        console.error('Failed to refresh hardware info after visibility change:', e)
      }
    }

    // Alt-Tab can fire visibilitychange on Windows. Re-detecting GPUs for
    // every focus switch needlessly calls native graphics drivers. A browser
    // tab shown again says nothing about the server having slept.
    if (!IS_LINUX || !isPlatformTauri()) return
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
  }, [serviceHub, setHardwareData])

  // Handle settingsChanged event globally
  useEffect(() => {
    const handleSettingsChanged = async (event: {
      key: string
      value: string
    }) => {
      console.log('Global settingsChanged event:', event.key)

      if (
        event.key === 'llamacpp_version' ||
        event.key === 'llamacpp_backend'
      ) {
        try {
          const updatedProviders = await serviceHub.providers().getProviders()
          setProviders(updatedProviders)
        } catch (error) {
          console.error(
            'Failed to refresh providers after settingsChanged:',
            error
          )
        }
      }

      // Add more global event handlers here as needed
      // For example:
      // if (event.key === 'some_other_setting') {
      //   // Handle other setting changes
      // }
    }

    // Subscribe to the settingsChanged event
    events.on('settingsChanged', handleSettingsChanged)

    // Cleanup subscription on unmount
    return () => {
      events.off('settingsChanged', handleSettingsChanged)
    }
  }, [setProviders, serviceHub])

  // This component doesn't render anything
  return null
}
