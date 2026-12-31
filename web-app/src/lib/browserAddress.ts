/** Hosts that answer without a certificate: this machine, a number, a name in the house. */
const plainHost = (host: string) =>
  host === 'localhost' ||
  host.endsWith('.localhost') ||
  host.startsWith('[') ||
  /^\d+(\.\d+){3}$/.test(host) ||
  !host.includes('.')

/**
 * The whole web address meant by what somebody typed into an address bar, or
 * null when it is not one. There is no search behind it: words are not sent
 * anywhere. Whether the page may be opened is decided where it is loaded.
 */
export function toWebAddress(typed: string): string | null {
  const text = typed.trim()
  if (!text || /\s/.test(text)) return null
  const whole = /^[a-z][a-z\d+.-]*:\/\//i.test(text)
  let url: URL
  try {
    url = new URL(whole ? text : `https://${text}`)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (!url.hostname || url.username || url.password) return null
  if (whole) return url.href
  if (!plainHost(url.hostname)) return url.href
  // A single word is only an address with a port to it: "devbox:3000", not "weather".
  const name = !/[.[]/.test(url.hostname) && url.hostname !== 'localhost'
  if (name && !/^[^/?#]+:\d+/.test(text)) return null
  return `http${url.href.slice('https'.length)}`
}
