import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'

/**
 * Whether this is the app's main window. The logs and the system monitor load
 * the same app in windows of their own, so whatever must exist only once (the
 * inference engines, the runs of the sessions) belongs to the main one.
 *
 * Not under Tauri (the tests, a browser) the only window counts as the main one.
 */
export function isMainWindow(): boolean {
  try {
    return getCurrentWebviewWindow().label === 'main'
  } catch {
    return true
  }
}
