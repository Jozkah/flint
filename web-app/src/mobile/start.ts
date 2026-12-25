// The page's first script (mobile.html): gets the language to show, then the
// app. The app's label tables call `t` while their modules are read, so the
// words have to be there before main.tsx is.
import { resolveLanguage, setLanguage } from './i18n'
import { showFatal } from './fatal'
import { startInstallCapture } from './state/install'

// Before anything is waited for: Chrome may offer the install dialog right after load.
startInstallCapture()

void setLanguage(resolveLanguage())
  // Without its words the app still runs, in English.
  .catch(() => undefined)
  .then(() => import('./main'))
  .catch((e) => showFatal(String(e?.stack ?? e)))
