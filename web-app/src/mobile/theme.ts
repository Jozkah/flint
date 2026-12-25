// Light and dark follow the phone (or the choice in Settings › Appearance);
// the accent and the dark colours follow the computer's (`appearance.get`):
// the accent as the same inline variables the desktop writes (lib/accent.ts),
// the colours as the `.warm` class (styles/tokens.css).
import type { AppearanceResult } from '@/lib/remote/protocol'
import { app, client } from './state/app'

let accent: AppearanceResult['vars'] | null = null
const WARM_KEY = 'flint-remote-warm'
/** The computer's dark colours, remembered from its last answer so the phone
 * opens in them; classic until a computer has said otherwise. */
let warm = readWarm()

function readWarm(): boolean {
  try {
    return localStorage.getItem(WARM_KEY) === '1'
  } catch {
    return false
  }
}
let applied: string[] = []

/** Light or dark from the phone (or the saved choice). Exported so the first
 * screen of the iOS shell, which shows before the app starts, is themed too. */
export function apply() {
  const root = document.documentElement
  const pref = app.get().theme
  const dark = pref === 'dark' || (pref === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
  root.classList.toggle('dark', dark)
  root.classList.toggle('warm', warm)
  root.style.colorScheme = dark ? 'dark' : 'light'
  for (const k of applied) root.style.removeProperty(k)
  applied = []
  const vars = accent?.[dark ? 'dark' : 'light'] ?? {}
  for (const [k, v] of Object.entries(vars)) {
    if (!/^--[a-z0-9-]+$/.test(k)) continue
    root.style.setProperty(k, v)
    applied.push(k)
  }
  // iOS tint: the computer's accent when it sent one, else systemBlue (ios.css).
  const tint = vars['--acc-text']
  if (tint) {
    root.style.setProperty('--ios-accent', tint)
    applied.push('--ios-accent')
  }
  document
    .querySelectorAll('meta[name="theme-color"]')
    .forEach((m) => m.setAttribute('content', dark ? (warm ? '#1B1A19' : '#0A0B0D') : '#F8F8F8'))
}

export function startTheme() {
  apply()
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', apply)
  let last = app.get().theme
  let lastAuth = app.get().auth
  let lastConn = app.get().conn
  app.subscribe(() => {
    const { theme, auth, conn } = app.get()
    if (theme !== last) {
      last = theme
      apply()
    }
    if (auth !== lastAuth) {
      lastAuth = auth
      if (auth === 'paired') void loadAccent()
    }
    // On a new connection too: the first try may have failed, and the
    // computer's colours may have changed while it was away.
    if (conn !== lastConn) {
      lastConn = conn
      if (conn === 'connected') void loadAccent()
    }
  })
}

async function loadAccent() {
  try {
    const res = await client().rpc('appearance.get', {})
    accent = res.vars
    warm = res.darkPalette === 'warm'
    try {
      localStorage.setItem(WARM_KEY, warm ? '1' : '0')
    } catch {
      // Storage unavailable: the colours still apply for this visit.
    }
    apply()
  } catch {
    // The default accent.
  }
}
