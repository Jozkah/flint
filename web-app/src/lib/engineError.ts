import { i18n } from '@/i18n/react-i18next-compat'
import { LLAMA_CPP_ARCHITECTURES_TAG } from '@/lib/llamaArchitectures.generated'

/**
 * Mirrors `ErrorCode` in `tauri-plugin-llamacpp/src/error.rs`. The Rust side has
 * a test pinning these exact strings, since they cross the IPC boundary as the
 * contract this file matches on.
 */
export const ENGINE_ERROR_CODES = [
  'MODEL_LOAD_FAILED',
  'MODEL_ARCH_NOT_SUPPORTED',
  'MODEL_FORMAT_NOT_SUPPORTED',
  'MODEL_LOAD_TIMED_OUT',
  'MISSING_SHARED_LIBRARY',
  'GPU_DRIVER_TOO_OLD',
  'GPU_NOT_SUPPORTED',
  'CPU_NOT_SUPPORTED',
  'OS_VERSION_UNSUPPORTED',
  'MODEL_QUANT_NOT_SUPPORTED',
  'ENGINE_STOPPED',
  'OUT_OF_MEMORY',
  // Auto-fit could not place the model at any context it may choose: a
  // smaller model helps, a smaller context does not.
  'MODEL_DOES_NOT_FIT',
  // llama.cpp extension only: it refused the load before starting it, since
  // the model does not fit within the GPU memory limit setting.
  'MEMORY_LIMIT_EXCEEDED',
  // MLX only (`tauri-plugin-mlx/src/error.rs`): a running server died of a GPU
  // allocation failure on one prompt.
  'PROMPT_OUT_OF_MEMORY',
  'INVALID_ARGUMENT',
  'IO_ERROR',
  'INTERNAL_ERROR',
] as const

export type EngineErrorCode = (typeof ENGINE_ERROR_CODES)[number]

export interface EngineError {
  code: EngineErrorCode
  message?: string
  /** Raw engine output. Technical, shown only in a details area. */
  details?: string
  missingLibraries?: string[]
  /** `general.architecture` of the model, for MODEL_ARCH_NOT_SUPPORTED. */
  architecture?: string
  /** The llama.cpp release the engine was built from. */
  engineTag?: string
}

const KNOWN_CODES: ReadonlySet<string> = new Set(ENGINE_ERROR_CODES)

function readEngineErrorObject(value: unknown): EngineError | undefined {
  if (typeof value !== 'object' || value === null) return undefined

  const record = value as {
    code?: unknown
    message?: unknown
    details?: unknown
    missing_libraries?: unknown
    architecture?: unknown
    engine_tag?: unknown
  }
  if (typeof record.code !== 'string' || !KNOWN_CODES.has(record.code)) {
    return undefined
  }

  const missingLibraries = Array.isArray(record.missing_libraries)
    ? record.missing_libraries.filter(
        (lib): lib is string => typeof lib === 'string'
      )
    : undefined

  return {
    code: record.code as EngineErrorCode,
    ...(typeof record.message === 'string' ? { message: record.message } : {}),
    ...(typeof record.details === 'string' ? { details: record.details } : {}),
    ...(missingLibraries?.length ? { missingLibraries } : {}),
    ...(typeof record.architecture === 'string' && record.architecture.trim()
      ? { architecture: record.architecture.trim() }
      : {}),
    ...(typeof record.engine_tag === 'string' && record.engine_tag.trim()
      ? { engineTag: record.engine_tag.trim() }
      : {}),
  }
}

/** `Error.cause` is es2022; the app's lib target predates it. */
function causeOf(error: unknown): unknown {
  return error instanceof Error
    ? (error as Error & { cause?: unknown }).cause
    : undefined
}

/** Depth of `cause` chaining to follow; two wrappers is the deepest real case. */
const MAX_CAUSE_DEPTH = 4

/**
 * Recovers a structured engine error, including one that an intermediate layer
 * already stringified into an Error message or carried along as a `cause`.
 */
export function parseEngineError(
  error: unknown,
  depth = MAX_CAUSE_DEPTH
): EngineError | undefined {
  const direct = readEngineErrorObject(error)
  if (direct) return direct

  const cause = depth > 0 ? causeOf(error) : undefined
  if (cause !== undefined) {
    const fromCause = parseEngineError(cause, depth - 1)
    if (fromCause) return fromCause
  }

  const text =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : undefined
  if (!text) return undefined

  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) return undefined

  try {
    return readEngineErrorObject(JSON.parse(text.slice(start, end + 1)))
  } catch {
    return undefined
  }
}

/** Enough of the engine's output to name a cause, short enough for a toast. */
const MAX_DETAIL_LENGTH = 240

/**
 * The engine wraps every failed start as "could not start the llama.cpp engine:
 * failed to load model; <reason>". The reason is what tells one failure from
 * another, so it leads; the full text stays in the details and the logs. When
 * nothing follows the prefix, the text is kept as it is.
 */
const ENGINE_BOILERPLATE =
  /^(?:could not start the llama\.cpp engine:\s*)?(?:failed to load model\s*[;:]\s*)/i

function withoutBoilerplate(text: string): string {
  const rest = text.replace(ENGINE_BOILERPLATE, '').trim()
  return rest || text
}

/**
 * The engine's own words on one line. Untranslatable by nature, and the only
 * part that distinguishes one load failure from another, so it rides along
 * with the localized advice instead of being dropped.
 */
function engineDetail(engineError: EngineError): string | undefined {
  const flat = engineError.details?.replace(/\s+/g, ' ').trim()
  if (!flat) return undefined
  const raw = withoutBoilerplate(flat)
  return raw.length > MAX_DETAIL_LENGTH
    ? `${raw.slice(0, MAX_DETAIL_LENGTH).trimEnd()}...`
    : raw
}

/**
 * A localized, user-facing description of an engine failure. Replaces the raw
 * English the Rust layer produces, and the raw JSON a serialized error used to
 * turn into when it reached a template expecting an Error.
 */
export function describeEngineError(error: unknown): string {
  const engineError = parseEngineError(error)

  if (engineError) {
    // An unsupported architecture names itself and the engine it was tried on.
    const named =
      engineError.code === 'MODEL_ARCH_NOT_SUPPORTED' && engineError.architecture
    const parts = [
      named
        ? i18n.t('model-errors:engine.MODEL_ARCH_NOT_SUPPORTED_NAMED', {
            architecture: engineError.architecture,
            tag: engineError.engineTag ?? LLAMA_CPP_ARCHITECTURES_TAG,
          })
        : i18n.t(`model-errors:engine.${engineError.code}`),
    ]
    if (engineError.missingLibraries?.length) {
      parts.push(
        i18n.t('model-errors:engineMissingLibraries', {
          libraries: engineError.missingLibraries.join(', '),
        })
      )
    }
    const detail = engineDetail(engineError)
    if (detail) {
      parts.push(i18n.t('model-errors:engineReportedDetail', { detail }))
    }
    return parts.join(' ')
  }

  const fallback =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : ''

  return fallback.trim() || i18n.t('model-errors:engine.unknown')
}

/**
 * A localized wrapper that keeps the structured engine error reachable through
 * `cause`. An outer layer then describes the failure from its code once,
 * instead of nesting one localized sentence inside another.
 */
export function engineFailure(messageKey: string, error: unknown): Error {
  const wrapped = new Error(
    i18n.t(messageKey, { reason: describeEngineError(error) })
  ) as Error & { cause?: unknown }
  wrapped.cause = error
  return wrapped
}
