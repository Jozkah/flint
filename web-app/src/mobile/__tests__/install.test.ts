import { afterEach, describe, expect, it, vi } from 'vitest'
import { BANNER_DISMISSED_KEY, bannerShows, dismissInstallBanner, installMode, promptInstall, resetInstallForTests, startInstallCapture, type InstallEnv } from '../state/install'
import manifest from '../../../mobile-public/manifest.webmanifest?raw'

const env = (o: Partial<InstallEnv>): InstallEnv => ({ standalone: false, isSecureContext: true, ios: false, canPrompt: false, ...o })

describe('installMode', () => {
  it('reports installed first, whatever else holds', () => {
    expect(installMode(env({ standalone: true, ios: true, canPrompt: true }))).toBe('installed')
  })
  it('explains the Share menu on iOS, even without HTTPS', () => {
    expect(installMode(env({ ios: true, isSecureContext: false }))).toBe('ios')
  })
  it('needs a secure context elsewhere', () => {
    expect(installMode(env({ isSecureContext: false, canPrompt: true }))).toBe('insecure')
  })
  it('offers the dialog only once the browser fired it', () => {
    expect(installMode(env({}))).toBe('manual')
    expect(installMode(env({ canPrompt: true }))).toBe('prompt')
  })
})

describe('install capture', () => {
  afterEach(() => resetInstallForTests())

  it('keeps beforeinstallprompt and uses it once', async () => {
    const target = new EventTarget() as unknown as Window
    startInstallCapture(target)
    const e = new Event('beforeinstallprompt', { cancelable: true }) as Event & {
      prompt: () => Promise<void>
      userChoice: Promise<{ outcome: string }>
    }
    e.prompt = vi.fn(async () => {})
    e.userChoice = Promise.resolve({ outcome: 'accepted' })
    target.dispatchEvent(e)
    expect(e.defaultPrevented).toBe(true)
    expect(await promptInstall()).toBe(true)
    expect(e.prompt).toHaveBeenCalledTimes(1)
    expect(await promptInstall()).toBe(false)
  })
})

describe('install banner', () => {
  afterEach(() => {
    resetInstallForTests()
    localStorage.removeItem(BANNER_DISMISSED_KEY)
  })

  it('shows only where installing is one tap or the Share menu', () => {
    expect(bannerShows('prompt', false)).toBe(true)
    expect(bannerShows('ios', false)).toBe(true)
    for (const m of ['installed', 'manual', 'insecure'] as const) expect(bannerShows(m, false)).toBe(false)
  })

  it('stays hidden once dismissed', () => {
    expect(bannerShows('prompt', true)).toBe(false)
    dismissInstallBanner()
    expect(localStorage.getItem(BANNER_DISMISSED_KEY)).toBe('1')
  })
})

describe('manifest', () => {
  const m = JSON.parse(manifest)
  it('meets the install criteria', () => {
    expect(m.display).toBe('standalone')
    expect(m.start_url.startsWith(m.scope)).toBe(true)
    const sizes = m.icons.map((i: { sizes: string }) => i.sizes)
    expect(sizes).toContain('192x192')
    expect(sizes).toContain('512x512')
  })
  it('keeps every shortcut inside the scope', () => {
    for (const s of m.shortcuts) expect(s.url.startsWith(m.scope)).toBe(true)
  })
})
