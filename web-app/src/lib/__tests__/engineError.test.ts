import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockT } = vi.hoisted(() => ({
  mockT: vi.fn((key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}|${JSON.stringify(opts)}` : key
  ),
}))

vi.mock('@/i18n/react-i18next-compat', () => ({
  i18n: { t: mockT },
}))

import {
  parseEngineError,
  describeEngineError,
  engineFailure,
  ENGINE_ERROR_CODES,
} from '../engineError'

describe('parseEngineError', () => {
  it('reads a Tauri-serialized engine error', () => {
    const parsed = parseEngineError({
      code: 'MISSING_SHARED_LIBRARY',
      message: 'A library this backend depends on is missing.',
      details: 'libnccl.so.2: cannot open shared object file',
      missing_libraries: ['libnccl.so.2'],
    })

    expect(parsed).toEqual({
      code: 'MISSING_SHARED_LIBRARY',
      message: 'A library this backend depends on is missing.',
      details: 'libnccl.so.2: cannot open shared object file',
      missingLibraries: ['libnccl.so.2'],
    })
  })

  it('returns undefined for things that are not engine errors', () => {
    expect(parseEngineError(new Error('plain'))).toBeUndefined()
    expect(parseEngineError('string')).toBeUndefined()
    expect(parseEngineError(null)).toBeUndefined()
    expect(parseEngineError(undefined)).toBeUndefined()
    expect(parseEngineError({ message: 'no code' })).toBeUndefined()
  })

  // An unrecognized code from a newer engine must not be treated as a known one.
  it('rejects an unknown code', () => {
    expect(parseEngineError({ code: 'SOMETHING_NEW' })).toBeUndefined()
  })

  it('unwraps an engine error nested behind a message string', () => {
    const inner = JSON.stringify({
      code: 'OUT_OF_MEMORY',
      message: 'Out of memory.',
    })
    const parsed = parseEngineError(new Error(`Failed to start model: ${inner}`))

    expect(parsed?.code).toBe('OUT_OF_MEMORY')
  })

  it('tolerates a non-array missing_libraries', () => {
    const parsed = parseEngineError({
      code: 'MISSING_SHARED_LIBRARY',
      missing_libraries: 'libnccl.so.2',
    })

    expect(parsed?.missingLibraries).toBeUndefined()
  })
})

describe('describeEngineError', () => {
  beforeEach(() => {
    mockT.mockClear()
  })

  it('translates a known code instead of showing the Rust message', () => {
    const text = describeEngineError({
      code: 'GPU_DRIVER_TOO_OLD',
      message: 'The installed GPU driver is too old for this backend.',
    })

    expect(mockT).toHaveBeenCalledWith('model-errors:engine.GPU_DRIVER_TOO_OLD')
    expect(text).toBe('model-errors:engine.GPU_DRIVER_TOO_OLD')
    expect(text).not.toContain('backend')
  })

  it('explains an incompatible GGUF format while preserving engine detail', () => {
    const text = describeEngineError({
      code: 'MODEL_FORMAT_NOT_SUPPORTED',
      details: "gguf_init_from_reader: tensor 'output.weight' has invalid ggml type 142",
    })

    expect(mockT).toHaveBeenCalledWith('model-errors:engine.MODEL_FORMAT_NOT_SUPPORTED')
    expect(text).toContain('model-errors:engine.MODEL_FORMAT_NOT_SUPPORTED')
    expect(text).toContain('invalid ggml type 142')
  })

  it('names the architecture and engine tag of an unsupported model', () => {
    const text = describeEngineError({
      code: 'MODEL_ARCH_NOT_SUPPORTED',
      architecture: 'inkling',
      engine_tag: 'b12359',
    })

    expect(mockT).toHaveBeenCalledWith(
      'model-errors:engine.MODEL_ARCH_NOT_SUPPORTED_NAMED',
      { architecture: 'inkling', tag: 'b12359' }
    )
    expect(text).toContain('MODEL_ARCH_NOT_SUPPORTED_NAMED')
  })

  it('keeps the general text when the architecture is not known', () => {
    describeEngineError({ code: 'MODEL_ARCH_NOT_SUPPORTED' })
    expect(mockT).toHaveBeenCalledWith('model-errors:engine.MODEL_ARCH_NOT_SUPPORTED')
  })

  it('appends the missing library names, which are not translatable', () => {
    const text = describeEngineError({
      code: 'MISSING_SHARED_LIBRARY',
      missing_libraries: ['libnccl.so.2', 'libcublas.so.12'],
    })

    expect(mockT).toHaveBeenCalledWith('model-errors:engineMissingLibraries', {
      libraries: 'libnccl.so.2, libcublas.so.12',
    })
    expect(text).toContain('libnccl.so.2, libcublas.so.12')
  })

  // The localized sentence is advice; the engine's own text is the evidence.
  // Dropping it left an OOM indistinguishable from any other load failure.
  it('appends the engine reason so the cause is visible, not just the advice', () => {
    const text = describeEngineError({
      code: 'OUT_OF_MEMORY',
      message: 'Out of memory.',
      details:
        'could not start the llama.cpp engine: failed to load model; cudaMalloc failed: out of memory',
    })

    expect(mockT).toHaveBeenCalledWith('model-errors:engineReportedDetail', {
      detail: 'cudaMalloc failed: out of memory',
    })
    expect(text).toContain('cudaMalloc failed: out of memory')
    expect(text).not.toContain('could not start the llama.cpp engine')
  })

  // A model auto-fit could not place gets its own advice: a smaller model,
  // not the smaller context an out-of-memory error suggests.
  it('describes a model fit could not place as not fitting this device', () => {
    const parsed = parseEngineError({
      code: 'MODEL_DOES_NOT_FIT',
      message: 'The model does not fit on this device.',
      details: 'cudaMalloc failed: out of memory',
    })
    expect(parsed?.code).toBe('MODEL_DOES_NOT_FIT')
    describeEngineError(parsed)
    expect(mockT).toHaveBeenCalledWith('model-errors:engine.MODEL_DOES_NOT_FIT')
  })

  it('leads with the reason when only part of the boilerplate is present', () => {
    describeEngineError({
      code: 'MODEL_LOAD_FAILED',
      details: 'failed to load model; tensor token_embd.weight is missing',
    })

    expect(mockT).toHaveBeenCalledWith('model-errors:engineReportedDetail', {
      detail: 'tensor token_embd.weight is missing',
    })
  })

  it('keeps the text when the boilerplate is all there is', () => {
    describeEngineError({
      code: 'MODEL_LOAD_FAILED',
      details: 'could not start the llama.cpp engine: failed to load model',
    })

    expect(mockT).toHaveBeenCalledWith('model-errors:engineReportedDetail', {
      detail: 'could not start the llama.cpp engine: failed to load model',
    })
  })

  it('collapses whitespace and clips a log-sized detail', () => {
    const text = describeEngineError({
      code: 'MODEL_LOAD_FAILED',
      details: `line one\n   line two${' padding'.repeat(60)}`,
    })

    const detail = mockT.mock.calls.find(
      ([key]) => key === 'model-errors:engineReportedDetail'
    )?.[1]?.detail as string

    expect(detail).toContain('line one line two')
    expect(detail).not.toContain('\n')
    expect(detail.length).toBeLessThan(250)
    expect(detail.endsWith('...')).toBe(true)
  })

  it('omits the detail wrapper when there is no detail', () => {
    describeEngineError({ code: 'IO_ERROR' })

    expect(mockT).not.toHaveBeenCalledWith(
      'model-errors:engineReportedDetail',
      expect.anything()
    )
  })

  // The llama.cpp extension refuses a load over the GPU memory limit itself,
  // before the engine runs, so the driver is never pushed into a crash.
  it('describes a load refused by the GPU memory limit, with its numbers', () => {
    const text = describeEngineError({
      code: 'MEMORY_LIMIT_EXCEEDED',
      message: 'The model does not fit within the GPU memory limit.',
      details: 'm needs about 20.0 GiB',
    })
    expect(text).toContain('model-errors:engine.MEMORY_LIMIT_EXCEEDED')
    expect(text).toContain('m needs about 20.0 GiB')
  })

  it('has a key for every code the engine can emit', () => {
    for (const code of ENGINE_ERROR_CODES) {
      mockT.mockClear()
      describeEngineError({ code })
      expect(mockT).toHaveBeenCalledWith(`model-errors:engine.${code}`)
    }
  })

  // Never surface raw JSON, which is what the old path did for a plain object.
  it('falls back to a translated generic message for an unknown shape', () => {
    const text = describeEngineError({ weird: true })

    expect(text).toBe('model-errors:engine.unknown')
    expect(text).not.toContain('{')
  })

  it('keeps a plain Error message, which is already human-readable', () => {
    expect(describeEngineError(new Error('No running session found'))).toBe(
      'No running session found'
    )
  })

  it('keeps a plain string error', () => {
    expect(describeEngineError('something broke')).toBe('something broke')
  })

  it('never returns an empty string', () => {
    for (const input of [new Error(''), '', '   ', {}, null, undefined]) {
      expect(describeEngineError(input).trim().length).toBeGreaterThan(0)
    }
  })
})

describe('engineFailure', () => {
  beforeEach(() => {
    mockT.mockClear()
  })

  it('keeps the structured error reachable so an outer layer describes it once', () => {
    const engine = { code: 'OUT_OF_MEMORY', details: 'cudaMalloc failed' }
    const inner = engineFailure('model-errors:startModelFailed', engine)
    const outer = engineFailure('model-errors:createModelFailed', inner)

    expect(parseEngineError(outer)?.code).toBe('OUT_OF_MEMORY')
    expect(describeEngineError(outer)).toContain(
      'model-errors:engine.OUT_OF_MEMORY'
    )
    expect(describeEngineError(outer)).not.toContain(
      'model-errors:startModelFailed'
    )
  })

  it('describes a non-engine cause from its own message', () => {
    const wrapped = engineFailure(
      'model-errors:startModelFailed',
      new Error('GPU fail')
    )

    expect(wrapped.message).toContain('GPU fail')
  })
})
