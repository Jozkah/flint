import { invoke } from '@tauri-apps/api/core'
import {
  SessionInfo,
  DeviceList,
  UnloadResult,
  ReloadReport,
  EngineInfo,
  EngineVersion,
  GgufMetadata,
} from './types'

// Helpers
function asNumber(v: any, defaultValue = 0): number {
  if (v === '' || v === null || v === undefined) return defaultValue
  const n = Number(v)
  return isFinite(n) ? n : defaultValue
}

const I32_MAX = 2147483647
const I32_MIN = -2147483648

/**
 * Coerces to a value llama.cpp's int32 args accept, clamping rather than
 * overflowing. Exported because the extension needs the same clamp for
 * `timeout`, and a second hand-rolled one would drift.
 */
export function asI32(v: any, defaultValue = 0): number {
  const n = Math.trunc(asNumber(v, defaultValue))
  if (n > I32_MAX) return I32_MAX
  if (n < I32_MIN) return I32_MIN
  return n
}

export async function loadLlamaModel(
  modelId: string,
  isEmbedding: boolean = false
): Promise<SessionInfo> {
  return await invoke('plugin:llamacpp|load_llama_model', {
    modelId,
    isEmbedding,
  })
}

export async function unloadLlamaModel(modelId: string): Promise<UnloadResult> {
  return await invoke('plugin:llamacpp|unload_llama_model', { modelId })
}

export interface CancelLoadResult {
  /** A load of the model was in flight and has been abandoned. */
  cancelled: boolean
  /** The worker was stopped to end the load; the next load starts afresh. */
  engine_stopped: boolean
}

/**
 * Cancels the in-progress load of a model. The engine cannot abort a load in
 * place: with `keepWorker` false the worker is stopped (ending the load and
 * freeing its memory), with it true the wait is abandoned and the model is
 * unloaded once the worker finishes it, so other resident models stay loaded.
 */
export async function cancelModelLoad(
  modelId: string,
  keepWorker: boolean
): Promise<CancelLoadResult> {
  return await invoke('plugin:llamacpp|cancel_model_load', {
    modelId,
    keepWorker,
  })
}

export async function ensureSessionReady(
  modelId: string,
  isEmbedding: boolean = false
): Promise<SessionInfo> {
  return await invoke('plugin:llamacpp|ensure_session_ready', {
    modelId,
    isEmbedding,
  })
}

export async function findSessionByModel(
  modelId: string
): Promise<SessionInfo | null> {
  return await invoke('plugin:llamacpp|find_session_by_model', { modelId })
}

export async function getLoadedModels(): Promise<string[]> {
  return await invoke('plugin:llamacpp|get_loaded_models')
}

/**
 * Starts the supervised in-process engine worker. Replaces `startRouter`: no
 * downloaded backend binary, and the port is OS-assigned then reported back
 * rather than guessed.
 *
 * `slotCacheMib` caps the directory holding each thread's KV cache, which lets
 * a conversation resume without re-reading its prompt. 0 turns that off; a
 * single saved conversation runs to hundreds of MiB, so it is a budget rather
 * than a boolean.
 */
export async function startEngine(
  presetPath: string,
  modelsMax: number,
  slotCacheMib: number = 0,
  envs: Record<string, string> = {},
  customServerPath?: string
): Promise<EngineInfo> {
  return await invoke('plugin:llamacpp|start_engine', {
    presetPath,
    modelsMax,
    slotCacheMib: asI32(slotCacheMib),
    envs,
    customServerPath: customServerPath?.trim() || null,
  })
}

export async function stopEngine(): Promise<void> {
  return await invoke('plugin:llamacpp|stop_engine')
}

/** Null when no worker is running, including after one died. */
export async function getEngineInfo(): Promise<EngineInfo | null> {
  return await invoke('plugin:llamacpp|get_engine_info')
}

/**
 * The bundled engine's identity, from compile-time constants.
 *
 * Unlike `getEngineInfo`, this answers whether or not a worker is running --
 * the engine is linked into the app, so its version is a property of the build
 * rather than of any process.
 */
export async function getEngineVersion(): Promise<EngineVersion> {
  return await invoke('plugin:llamacpp|get_engine_version')
}

/**
 * The devices the shipped engine can offload to.
 *
 * Replaces the removed `get_devices` command, which shelled out to a
 * downloaded `llama-server --list-devices`: there is no downloaded binary any
 * more, and the engine is statically linked into the worker.
 */
export async function engineDevices(
  envs: Record<string, string> = {}
): Promise<DeviceList[]> {
  return await invoke('plugin:llamacpp|engine_devices', { envs })
}

/** What a custom llama-server reported about itself (`check_custom_server`). */
export interface CustomServerCheck {
  path: string
  buildNumber: number | null
  commit: string | null
  builtWith: string | null
  devices: DeviceList[]
  devicesError: string | null
}

/**
 * Runs a custom llama-server with `--version` and `--list-devices`. The user
 * confirms the file in a native dialog first, as for starting it.
 */
export async function checkCustomServer(path: string): Promise<CustomServerCheck> {
  return await invoke('plugin:llamacpp|check_custom_server', { path })
}

/**
 * Kills the worker without waiting for it to unwind. Backs the force-quit the
 * busy-on-exit dialog offers; use `stopEngine` everywhere else.
 */
export async function forceStopEngine(): Promise<void> {
  return await invoke('plugin:llamacpp|force_stop_engine')
}

/**
 * True when nothing is generating, so the model can be reconfigured or
 * unloaded. Omit `modelId` to ask about the whole worker.
 */
export async function engineSlotsIdle(modelId?: string): Promise<boolean> {
  return await invoke('plugin:llamacpp|engine_slots_idle', { modelId })
}

/**
 * Drops saved KV cache: a thread's (under every model it was used with), or a
 * whole model's. Returns how many were dropped.
 *
 * `cacheDir` is the preset's `slot-save-path`. With no worker running the erase
 * is done on disk instead, so deleting a thread reclaims its cache whether or
 * not a model happens to be loaded; without the directory there is nowhere to
 * look and the answer is 0.
 */
export async function eraseThreadSlotState(args: {
  threadId?: string
  modelId?: string
  cacheDir?: string
}): Promise<number> {
  return await invoke('plugin:llamacpp|erase_thread_slot_state', {
    threadId: args.threadId,
    modelId: args.modelId,
    cacheDir: args.cacheDir,
  })
}

/**
 * Applies a regenerated preset to the running worker without restarting it.
 *
 * `modelsMax` is optional; omitting it keeps the worker's current value. Unlike
 * the router, the worker can be resized, so the embedding slot bonus changing
 * no longer forces a cold restart.
 */
export async function reloadEngineModels(
  presetPath: string,
  modelsMax?: number,
  slotCacheMib?: number,
  idleUnloadMinutes?: number
): Promise<ReloadReport> {
  return await invoke('plugin:llamacpp|reload_engine_models', {
    presetPath,
    modelsMax,
    slotCacheMib:
      slotCacheMib === undefined ? undefined : asI32(slotCacheMib),
    idleUnloadMinutes:
      idleUnloadMinutes === undefined ? undefined : asI32(idleUnloadMinutes),
  })
}

// GGUF commands
export async function sha256File(path: string): Promise<string> {
  return await invoke('plugin:llamacpp|sha256_file', { path })
}

export async function readGgufMetadata(path: string): Promise<GgufMetadata> {
  return await invoke('plugin:llamacpp|read_gguf_metadata', { path })
}

/**
 * Which of `names` exist as tensors in a gguf. Exact names, mirroring
 * llama.cpp's `gguf_find_tensor`: the facts worth knowing are yes/no ones
 * (`markov_w1.weight` marks a DSpark draft), and listing every tensor of a
 * large model to answer one would be far more data than the answer.
 */
export async function findGgufTensors(
  path: string,
  names: string[]
): Promise<string[]> {
  return await invoke('plugin:llamacpp|find_gguf_tensors', { path, names })
}

export async function isModelSupported(
  path: string,
  ctxSize?: number,
  cacheTypeK?: string,
  cacheTypeV?: string,
  noKvOffload?: boolean
): Promise<'RED' | 'YELLOW' | 'GREEN'> {
  return await invoke('plugin:llamacpp|is_model_supported', {
    path,
    ctxSize,
    cacheTypeK,
    cacheTypeV,
    noKvOffload,
  })
}

// Cleanup commands
export async function cleanupLlamaProcesses(): Promise<void> {
  return await invoke('plugin:llamacpp|cleanup_llama_processes')
}

export * from './types'

// ---------------------------------------------------------------------------
// Engine add-ons (the NVIDIA CUDA pack, src/engine/addon.rs). The shapes are
// declared by the caller (web-app/src/services/engineAddon.ts).

/** Eligibility, installed add-ons and whether the engine needs a restart. */
export async function engineAddonStatus<T = unknown>(): Promise<T> {
  return await invoke('plugin:llamacpp|engine_addon_status')
}

/** Reads this release's published, signed pack manifest (no pack download). */
export async function engineAddonCheck<T = unknown>(): Promise<T> {
  return await invoke('plugin:llamacpp|engine_addon_check')
}

/** Downloads, verifies and installs this release's pack. User-initiated only. */
export async function engineAddonDownload<T = unknown>(): Promise<T> {
  return await invoke('plugin:llamacpp|engine_addon_download')
}

export async function engineAddonCancel(): Promise<void> {
  return await invoke('plugin:llamacpp|engine_addon_cancel')
}

/** Installs a pack zip the user picked, with the same verification. */
export async function engineAddonInstallFile<T = unknown>(path: string): Promise<T> {
  return await invoke('plugin:llamacpp|engine_addon_install_file', { path })
}

export async function engineAddonRemove(): Promise<void> {
  return await invoke('plugin:llamacpp|engine_addon_remove')
}

/** Rehashes the installed add-on; a damaged one is removed. */
export async function engineAddonVerify(): Promise<boolean> {
  return await invoke('plugin:llamacpp|engine_addon_verify')
}

/** The running engine started with a different add-on than is installed now. */
export async function engineAddonRestartPending(): Promise<boolean> {
  return await invoke('plugin:llamacpp|engine_addon_restart_pending')
}
