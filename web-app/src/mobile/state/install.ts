// Installing the phone app to the Home Screen. Chrome and Edge on Android
// fire `beforeinstallprompt` once the page is installable; we keep that event
// so Settings > Install app can show the browser's own dialog later. Safari
// has no such event: there the page explains the Share menu instead.
//
// `startInstallCapture()` runs at boot, before React, because the event may
// fire before any screen that wants it has mounted.

import { useSyncExternalStore } from 'react'

/** Chrome's event; not in the DOM typings. */
type InstallPromptEvent = Event & {
  prompt(): Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

export type InstallMode =
  /** Running as the installed app. */
  | 'installed'
  /** The browser offered its install dialog: one tap. */
  | 'prompt'
  /** iOS/iPadOS: Share, then Add to Home Screen. */
  | 'ios'
  /** Not a trusted HTTPS origin, so no browser will install it. */
  | 'insecure'
  /** No dialog offered (yet): the browser's own menu may still have it. */
  | 'manual'

export type InstallEnv = {
  standalone: boolean
  isSecureContext: boolean
  ios: boolean
  canPrompt: boolean
}

export function installMode(env: InstallEnv): InstallMode {
  if (env.standalone) return 'installed'
  if (env.ios) return 'ios'
  if (!env.isSecureContext) return 'insecure'
  if (env.canPrompt) return 'prompt'
  return 'manual'
}

let deferred: InstallPromptEvent | null = null
let justInstalled = false
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

function isStandalone(): boolean {
  const nav = globalThis.navigator as (Navigator & { standalone?: boolean }) | undefined
  if (nav?.standalone === true) return true
  const mm = globalThis.matchMedia
  return !!mm && ['standalone', 'fullscreen', 'minimal-ui'].some((m) => mm(`(display-mode: ${m})`).matches)
}

function isIosDevice(): boolean {
  const nav = globalThis.navigator
  const ua = nav?.userAgent ?? ''
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (nav?.maxTouchPoints ?? 0) > 1)
}

export function currentInstallEnv(): InstallEnv {
  return {
    standalone: justInstalled || isStandalone(),
    isSecureContext: !!globalThis.isSecureContext,
    ios: isIosDevice(),
    canPrompt: deferred !== null,
  }
}

let snapshot: InstallMode = 'manual'
const refresh = () => {
  const next = installMode(currentInstallEnv())
  if (next !== snapshot) {
    snapshot = next
    emit()
  }
}

/** Starts listening for the browser's install events. Call once at boot. */
export function startInstallCapture(target: Window | undefined = globalThis.window) {
  snapshot = installMode(currentInstallEnv())
  if (!target) return
  target.addEventListener('beforeinstallprompt', (e) => {
    // Keep it for the Settings button instead of Chrome's mini-infobar.
    e.preventDefault()
    deferred = e as InstallPromptEvent
    refresh()
  })
  target.addEventListener('appinstalled', () => {
    deferred = null
    justInstalled = true
    refresh()
  })
}

/** Shows the browser's install dialog. True when the user accepted. */
export async function promptInstall(): Promise<boolean> {
  const e = deferred
  if (!e) return false
  // The event is single-use, whatever the answer.
  deferred = null
  await e.prompt()
  const { outcome } = await e.userChoice
  refresh()
  return outcome === 'accepted'
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

export function useInstallMode(): InstallMode {
  return useSyncExternalStore(subscribe, () => snapshot)
}

/** Where the Home screen banner remembers it was dismissed. Per origin, so a
 * phone that reaches the computer by two addresses may see it twice. */
export const BANNER_DISMISSED_KEY = 'flint-install-banner-dismissed'

let bannerDismissed: boolean | null = null

function readDismissed(): boolean {
  try {
    return globalThis.localStorage?.getItem(BANNER_DISMISSED_KEY) === '1'
  } catch {
    return false
  }
}

/** The Home screen offers installing only where one tap or the Share menu
 * does it: a page that cannot be installed has nothing to suggest. */
export function bannerShows(mode: InstallMode, dismissed: boolean): boolean {
  return !dismissed && (mode === 'prompt' || mode === 'ios')
}

export function dismissInstallBanner() {
  bannerDismissed = true
  try {
    globalThis.localStorage?.setItem(BANNER_DISMISSED_KEY, '1')
  } catch {
    // Private mode: hidden for this page load only.
  }
  emit()
}

export function useInstallBanner(): boolean {
  const mode = useInstallMode()
  const dismissed = useSyncExternalStore(subscribe, () => (bannerDismissed ??= readDismissed()))
  return bannerShows(mode, dismissed)
}

/** Test hook: forget captured state. */
export function resetInstallForTests() {
  deferred = null
  justInstalled = false
  snapshot = 'manual'
  bannerDismissed = null
  listeners.clear()
}
