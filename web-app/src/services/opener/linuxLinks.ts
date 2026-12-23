import { invokeCommand } from '@/lib/backend'

/**
 * Open a link through the app's own command, which starts the desktop's
 * launcher with the host's environment. The opener plugin starts it with the
 * AppImage's, where the browser can fail with nothing shown or logged
 * (AtomicBot-ai/Atomic-Chat#488).
 */
export const openLinkOnLinux = (url: string): Promise<void> =>
  invokeCommand('open_external_url', { url })

const LINK_PROTOCOLS = ['http:', 'https:', 'mailto:', 'tel:']

/** The url the opener plugin's own click listener would open, by its rules. */
function clickedLink(event: MouseEvent): string | null {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey) return null
  const link = event
    .composedPath()
    .find((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement)
  if (!link?.href) return null
  if (link.target !== '_blank' && !event.ctrlKey && !event.shiftKey) return null
  return LINK_PROTOCOLS.includes(link.protocol) ? link.href : null
}

/**
 * Take link clicks before the opener plugin does: it listens on `window`, and
 * leaves alone a click that is already handled. Returns the cleanup.
 */
export function openClickedLinksOnLinux(): () => void {
  const onClick = (event: MouseEvent) => {
    const url = clickedLink(event)
    if (!url) return
    event.preventDefault()
    openLinkOnLinux(url).catch((error) => console.error('Error opening a link:', error))
  }
  document.addEventListener('click', onClick)
  return () => document.removeEventListener('click', onClick)
}
