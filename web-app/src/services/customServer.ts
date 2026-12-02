/**
 * The "Custom llama-server" setting's Check: runs the user's binary with
 * `--version` and `--list-devices` after they confirm it in a native dialog
 * (src-tauri/plugins/tauri-plugin-llamacpp/src/engine/custom_check.rs).
 * Desktop only.
 */
import {
  checkCustomServer as invokeCheck,
  type CustomServerCheck,
} from '@janhq/tauri-plugin-llamacpp-api'

export type { CustomServerCheck }

export function checkCustomServer(path: string): Promise<CustomServerCheck> {
  return invokeCheck(path)
}
