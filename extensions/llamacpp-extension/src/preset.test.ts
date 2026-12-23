import { describe, it, expect, vi, beforeEach } from 'vitest'

const writtenFiles: Record<string, string> = {}
const modelYamls: Record<string, unknown> = {}
const existingPaths = new Set<string>()

vi.mock('@janhq/core', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  fs: {
    existsSync: vi.fn(
      async (p: string) =>
        p === '/p/models' || p in modelYamls || existingPaths.has(p)
    ),
    mkdir: vi.fn(async () => undefined),
    readdirSync: vi.fn(async (dir: string) => {
      if (dir === '/p/models') {
        const ids = new Set(
          Object.keys(modelYamls).map((k) =>
            k.slice('/p/models/'.length).split('/')[0]
          )
        )
        return Array.from(ids).map((id) => `/p/models/${id}`)
      }
      return []
    }),
    fileStat: vi.fn(async (p: string) => ({
      isDirectory: !p.endsWith('model.yml'),
    })),
    writeFileSync: vi.fn(async (p: string, body: string) => {
      writtenFiles[p] = body
    }),
    mv: vi.fn(async (from: string, to: string) => {
      writtenFiles[to] = writtenFiles[from]
      delete writtenFiles[from]
    }),
    rm: vi.fn(async () => undefined),
  },
  joinPath: vi.fn(async (parts: string[]) => parts.join('/')),
}))

const writtenYamls: Record<string, unknown> = {}
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: { path?: string; savePath?: string; data?: unknown }) => {
    if (cmd === 'write_yaml') {
      writtenYamls[args.savePath as string] = args.data
      return undefined
    }
    return modelYamls[args.path as string]
  }),
}))

const headers: Record<string, { metadata: Record<string, string> }> = {}
vi.mock('@janhq/tauri-plugin-llamacpp-api', () => ({
  readGgufMetadata: vi.fn(async (p: string) => {
    if (!(p in headers)) throw new Error('no header')
    return headers[p]
  }),
}))

import {
  generatePreset,
  threadCacheDir,
  extraArgsToIni,
  contextSizeToPersist,
  autoCacheRamMiB,
  defaultContextSize,
  CACHE_RAM_AUTO,
  toModelId,
  isSafePresetSectionId,
  lazyModeForRam,
} from './preset'

const CONFIG = {} as any

beforeEach(() => {
  for (const k of Object.keys(writtenFiles)) delete writtenFiles[k]
  for (const k of Object.keys(modelYamls)) delete modelYamls[k]
  existingPaths.clear()
  for (const k of Object.keys(writtenYamls)) delete writtenYamls[k]
  for (const k of Object.keys(headers)) delete headers[k]
})

function setupModel(id: string, yaml: Record<string, unknown>) {
  modelYamls[`/p/models/${id}/model.yml`] = {
    model_path: `models/${id}/model.gguf`,
    ...yaml,
  }
}

describe('generatePreset MTP emission', () => {
  it('emits spec-type = draft-mtp when mtp is on, layers > 0, and backend supports it', async () => {
    setupModel('glm', {
      mtp: true,
      mtp_layers: 1,
      spec_draft_n_max: 8,
      spec_draft_n_min: 0,
      spec_draft_p_min: 0.8,
    })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('spec-type = draft-mtp')
    expect(ini).toContain('spec-draft-n-max = 8')
    expect(ini).toContain('spec-draft-n-min = 0')
    expect(ini).toContain('spec-draft-p-min = 0.8')
  })

  it('lets the provider default context size apply to a speculative model too', async () => {
    setupModel('glm', { mtp: true, mtp_layers: 1 })
    await generatePreset('/p', '/jan', { ...CONFIG, ctx_size: 65536 } as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini.split('[glm]')[0]).toContain('ctx-size = 65536')
    expect(ini.split('[glm]')[1]).not.toContain('ctx-size = 32768')
  })

  it('emits spec-draft-sampling only for a valid value and never for DFlash', async () => {
    setupModel('prob', {
      mtp: true,
      mtp_layers: 1,
      spec_draft_sampling: 'probabilistic',
    })
    setupModel('bad', {
      mtp: true,
      mtp_layers: 1,
      spec_draft_sampling: 'sometimes',
    })
    setupModel('flash', {
      mtp: true,
      mtp_layers: 1,
      spec_type: 'draft-dflash',
      spec_draft_sampling: 'probabilistic',
    })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    const section = (id: string) =>
      ini.split(/\r?\n(?=\[)/).find((s) => s.startsWith(`[${id}]`)) ?? ''
    expect(section('prob')).toContain('spec-draft-sampling = probabilistic')
    expect(section('bad')).not.toContain('spec-draft-sampling')
    expect(section('flash')).toContain('spec-type = draft-dflash')
    expect(section('flash')).not.toContain('spec-draft-sampling')
  })

  it('omits MTP lines when model has no MTP heads (mtp_layers = 0)', async () => {
    setupModel('llama', { mtp: true, mtp_layers: 0 })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).not.toMatch(/spec-type = draft/)
  })

  it('omits MTP lines when mtp flag is off even if heads exist', async () => {
    setupModel('glm', { mtp: false, mtp_layers: 1 })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).not.toMatch(/spec-type = draft/)
  })

  it('emits spec-draft-model for a separate MTP gguf even when main reports 0 heads', async () => {
    setupModel('gemma', {
      mtp: true,
      mtp_layers: 0,
      mtp_model_path: 'models/gemma/mtp.gguf',
    })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('spec-type = draft-mtp')
    expect(ini).toContain('spec-draft-model = /jan/models/gemma/mtp.gguf')
  })

  it('does not emit spec-draft-model for embedded MTP (no draft path)', async () => {
    setupModel('glm', { mtp: true, mtp_layers: 1 })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('spec-type = draft-mtp')
    expect(ini).not.toContain('spec-draft-model')
  })

  // Values are chosen to differ from llama.cpp's defaults: an equal value is
  // deliberately skipped now, since emitting one suppresses the GGUF's own
  // sampling recommendations. The two penalties set no such bit and are always
  // emitted, so their defaults are fine here.
  it('emits per-model sampling values with CLI-style INI keys', async () => {
    setupModel('s', {
      temperature: 0,
      top_k: 20,
      top_p: 0.9,
      min_p: 0.1,
      repeat_last_n: 128,
      repeat_penalty: 1.1,
      presence_penalty: 0.5,
      frequency_penalty: 0.25,
    })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('temperature = 0')
    expect(ini).toContain('top-k = 20')
    expect(ini).toContain('top-p = 0.9')
    expect(ini).toContain('min-p = 0.1')
    expect(ini).toContain('repeat-last-n = 128')
    expect(ini).toContain('repeat-penalty = 1.1')
    expect(ini).toContain('presence-penalty = 0.5')
    expect(ini).toContain('frequency-penalty = 0.25')
  })

  it('omits sampling keys that are absent or non-numeric', async () => {
    setupModel('s', { temperature: 0.7 })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('temperature = 0.7')
    expect(ini).not.toContain('top-p')
    expect(ini).not.toContain('min-p')
  })

  it('skips out-of-range spec tunables', async () => {
    setupModel('glm', {
      mtp: true,
      mtp_layers: 1,
      spec_draft_n_max: -5,
      spec_draft_p_min: 1.5,
    })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('spec-type = draft-mtp')
    expect(ini).not.toContain('spec-draft-n-max')
    expect(ini).not.toContain('spec-draft-p-min')
  })
})

describe('generatePreset agent slots', () => {
  it('adds the agent slots on top of the reserved ones', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { parallel: 1, agent_slots: 3 } as any)
    expect(writtenFiles['/p/router.preset.ini']).toContain('parallel = 6')
  })

  it('adds none when agent_slots is 0', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { parallel: 1, agent_slots: 0 } as any)
    expect(writtenFiles['/p/router.preset.ini']).toContain('parallel = 3')
  })

  it('adds none when the reservation is off, so ids 3 and up never wrap onto chat', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', {
      parallel: 1,
      reserve_background_slots: false,
      agent_slots: 4,
    } as any)
    expect(writtenFiles['/p/router.preset.ini']).toContain('parallel = 1')
  })

  it('caps agent_slots', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { parallel: 1, agent_slots: 99 } as any)
    expect(writtenFiles['/p/router.preset.ini']).toContain('parallel = 11')
  })
})

describe('generatePreset parallel reservation', () => {
  it('runs exactly the configured slots when the reservation is off', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', {
      parallel: 1,
      reserve_background_slots: false,
    } as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('parallel = 1')
    expect(ini).not.toContain('parallel = 3')
  })

  it('applies the same to a per-model override', async () => {
    setupModel('llama', { parallel: 2 })
    await generatePreset('/p', '/jan', {
      reserve_background_slots: false,
    } as any)
    expect(writtenFiles['/p/router.preset.ini']).toContain('parallel = 2')
  })

  it('adds the reserved background slots on top of the global parallel value', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { parallel: 1 } as any, {
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('parallel = 5')
  })

  it('adds the reserved background slots on top of a per-model parallel override', async () => {
    setupModel('llama', { parallel: 3 })
    await generatePreset('/p', '/jan', {} as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('parallel = 7')
  })

  it('omits parallel when unset, leaving llama.cpp auto-default untouched', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', {} as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).not.toContain('parallel =')
  })

  // 0 is the setting's "let llama.cpp decide": omitting the key is what the
  // engine resolves to its own auto default (4 slots, unified KV), so a
  // reserved background slot must not be added on top of nothing.
  it('omits parallel when the setting is an explicit 0', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { parallel: 0 } as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).not.toContain('parallel =')
    expect(ini).not.toContain('kv-unified')
  })

  it('reserves no extra slot when reservedBackgroundSlots is 0 (global)', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { parallel: 1 } as any, {
      reservedBackgroundSlots: 0,
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('parallel = 1')
  })

  it('reserves no extra slot when reservedBackgroundSlots is 0 (per-model)', async () => {
    setupModel('llama', { parallel: 3 })
    await generatePreset('/p', '/jan', {} as any, {
      reservedBackgroundSlots: 0,
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('parallel = 3')
  })

  // The frontend pins background work to a fixed slot index 1
  // (BACKGROUND_SLOT_ID), and upstream wraps an out-of-range id_slot modulo the
  // slot count rather than rejecting it. So the reservation has to be
  // unconditional: every emitted `parallel` must be at least 2, or the pin
  // silently lands back on the chat slot 0.
  it('reserves the background slots by default, so slots 1 and 2 always exist', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { parallel: 1 } as any)
    expect(writtenFiles['/p/router.preset.ini']).toContain('parallel = 5')
  })

  it('reserves it in the per-model section too, which overrides [*]', async () => {
    setupModel('llama', { parallel: 1 })
    await generatePreset('/p', '/jan', { parallel: 4 } as any)
    const ini = writtenFiles['/p/router.preset.ini']
    // The provider-level value is what the old pin was computed from; the
    // section's own value is what llama.cpp actually applies.
    expect(ini).toContain('parallel = 8')
    expect(ini).toContain('parallel = 5')
  })
})

describe('generatePreset 0.4.0 keys', () => {
  it('emits n-cpu-ffn when set, and omits it at 0', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { n_cpu_ffn: 12 } as any)
    expect(writtenFiles['/p/router.preset.ini']).toContain('n-cpu-ffn = 12')

    await generatePreset('/p', '/jan', { n_cpu_ffn: 0 } as any)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('n-cpu-ffn')
  })

  it('emits a per-model n-cpu-ffn override', async () => {
    setupModel('llama', { n_cpu_ffn: 4 })
    await generatePreset('/p', '/jan', {} as any)
    expect(writtenFiles['/p/router.preset.ini']).toContain('n-cpu-ffn = 4')
  })

  it('emits a per-model reasoning default only for on/off', async () => {
    setupModel('llama', { reasoning: 'off' })
    await generatePreset('/p', '/jan', {} as any)
    expect(writtenFiles['/p/router.preset.ini']).toContain('reasoning = off')

    setupModel('llama', { reasoning: 'auto' })
    await generatePreset('/p', '/jan', {} as any)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('reasoning =')
  })

  it('emits per-model extra args after the global ones, dropping blocked options', async () => {
    setupModel('llama', {
      extra_args: '--cache-type-k turbo3 --port 1234',
    })
    await generatePreset('/p', '/jan', { extra_args: '--no-warmup' } as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('cache-type-k = turbo3')
    expect(ini).not.toContain('1234')
    expect(ini.indexOf('no-warmup')).toBeLessThan(ini.indexOf('cache-type-k = turbo3'))
  })

  // auto is upstream's own default, so naming it would pin a value that is
  // meant to track the engine.
  it('emits lazy-mode only when it is not auto', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { lazy_mode: 'auto' } as any)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('lazy-mode')

    await generatePreset('/p', '/jan', { lazy_mode: 'off' } as any)
    expect(writtenFiles['/p/router.preset.ini']).toContain('lazy-mode = off')

    await generatePreset('/p', '/jan', { lazy_mode: 'on' } as any)
    expect(writtenFiles['/p/router.preset.ini']).toContain('lazy-mode = on')
  })

  // fit is Flint's own value: never written to [*], decided per model from
  // its size against the RAM that was free at launch.
  it('resolves lazy-mode = fit per model from free RAM', async () => {
    setupModel('small', { size_bytes: 4 * 1024 ** 3 })
    setupModel('big', { size_bytes: 40 * 1024 ** 3 })
    await generatePreset('/p', '/jan', { lazy_mode: 'fit' } as any, {
      systemMemoryMiB: { total: 32768, free: 24576 },
    })
    const ini = writtenFiles['/p/router.preset.ini']
    const section = (id: string) =>
      ini.split(`[${id}]`)[1]?.split(/\r?\n\[/)[0] ?? ''
    expect(section('*')).not.toContain('lazy-mode')
    expect(section('small')).toContain('lazy-mode = off')
    expect(section('big')).toContain('lazy-mode = on')
  })

  it('leaves lazy-mode = fit to llama.cpp when free RAM is unknown', async () => {
    setupModel('small', { size_bytes: 4 * 1024 ** 3 })
    await generatePreset('/p', '/jan', { lazy_mode: 'fit' } as any)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('lazy-mode')
  })

  it('keeps 10% of RAM, at least 2 GiB, free when deciding lazy-mode = fit', () => {
    const GiB = 1024 ** 3
    // 16 GiB free, 64 GiB total: headroom 6.4 GiB
    expect(lazyModeForRam(9 * GiB, 16384, 65536)).toBe('off')
    expect(lazyModeForRam(10 * GiB, 16384, 65536)).toBe('on')
    // 8 GiB total: headroom is the 2 GiB floor
    expect(lazyModeForRam(6 * GiB, 8192, 8192)).toBe('off')
    expect(lazyModeForRam(6.5 * GiB, 8192, 8192)).toBe('on')
    expect(lazyModeForRam(0, 8192, 8192)).toBeUndefined()
    expect(lazyModeForRam(GiB, undefined, 8192)).toBeUndefined()
  })

  it('emits kv-unified-per-slot when set, and omits it at 0', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { kv_unified_per_slot: 4096 } as any)
    expect(writtenFiles['/p/router.preset.ini']).toContain(
      'kv-unified-per-slot = 4096'
    )

    await generatePreset('/p', '/jan', { kv_unified_per_slot: 0 } as any)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain(
      'kv-unified-per-slot'
    )
  })

  // Enabled is the engine's default since 0.4.0, so only the off case is
  // written; emitting `true` would be a no-op line that outlives the default.
  it('emits reasoning-preserve only to turn it off', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { reasoning_preserve: true } as any)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain(
      'reasoning-preserve'
    )

    await generatePreset('/p', '/jan', { reasoning_preserve: false } as any)
    expect(writtenFiles['/p/router.preset.ini']).toContain(
      'reasoning-preserve = false'
    )
  })
})

describe('generatePreset expert count backfill', () => {
  const section = (ini: string, id: string) => ini.split(`[${id}]`)[1]?.split(/\r?\n\[/)[0] ?? ''

  it('reads expert_count from the GGUF header when model.yml has none', async () => {
    setupModel('moe', { moe_cache_mib: 4096 })
    existingPaths.add('/jan/models/moe/model.gguf')
    headers['/jan/models/moe/model.gguf'] = {
      metadata: { 'general.architecture': 'qwen3moe', 'qwen3moe.expert_count': '128' },
    }
    await generatePreset('/p', '/jan', CONFIG)
    expect(section(writtenFiles['/p/router.preset.ini'], 'moe')).toContain('moe-cache-mib = 4096')
    // Kept, so the header is not read again on the next build.
    expect(writtenYamls['/p/models/moe/model.yml']).toMatchObject({ expert_count: 128, expert_check_v: 1 })
  })

  it('treats a dense model as dense and still records that', async () => {
    setupModel('dense', { moe_cache_mib: 4096 })
    existingPaths.add('/jan/models/dense/model.gguf')
    headers['/jan/models/dense/model.gguf'] = { metadata: { 'general.architecture': 'llama' } }
    await generatePreset('/p', '/jan', CONFIG)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('moe-cache-mib')
    expect(writtenYamls['/p/models/dense/model.yml']).toMatchObject({ expert_count: 0 })
  })

  it('does not read the header when the cache is not asked for or the count is known', async () => {
    const { readGgufMetadata } = await import('@janhq/tauri-plugin-llamacpp-api')
    vi.mocked(readGgufMetadata).mockClear()
    setupModel('off', {})
    setupModel('known', { moe_cache_mib: 4096, expert_count: 8 })
    existingPaths.add('/jan/models/off/model.gguf')
    existingPaths.add('/jan/models/known/model.gguf')
    await generatePreset('/p', '/jan', CONFIG)
    expect(readGgufMetadata).not.toHaveBeenCalled()
  })

  it('leaves the model as it was when the header cannot be read', async () => {
    setupModel('moe', { moe_cache_mib: 4096 })
    existingPaths.add('/jan/models/moe/model.gguf')
    await generatePreset('/p', '/jan', CONFIG)
    expect(writtenFiles['/p/router.preset.ini']).toContain('[moe]')
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('moe-cache-mib')
    expect(writtenYamls['/p/models/moe/model.yml']).toBeUndefined()
  })
})

describe('generatePreset moe-cache-mib', () => {
  // llama.cpp throws "MoE cache requires a MoE model" for any model without
  // experts, so an engine-wide key would break every dense and embedding model
  // the moment it was set. It is per-model only.
  it('never emits moe-cache-mib engine-wide', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { moe_cache_mib: 4096 } as any)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('moe-cache-mib')
  })

  it('emits moe-cache-mib only in the section of the model that set it', async () => {
    setupModel('dense', {})
    setupModel('moe', { moe_cache_mib: 4096, expert_count: 128 })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    const section = (id: string) =>
      ini.split(`[${id}]`)[1].split('load-on-startup')[0]
    expect(section('moe')).toContain('moe-cache-mib = 4096')
    expect(section('dense')).not.toContain('moe-cache-mib')
  })

  // The other two load-time throws in llama-moe-cache.cpp depend on engine-wide
  // settings the preset can see: tensor split mode, and no GPU at all.
  it('drops moe-cache-mib under configurations llama.cpp refuses it in', async () => {
    setupModel('moe', { moe_cache_mib: 4096, expert_count: 128 })
    await generatePreset('/p', '/jan', { split_mode: 'tensor' } as any)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('moe-cache-mib')

    await generatePreset('/p', '/jan', { device: 'none' } as any)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('moe-cache-mib')

    await generatePreset('/p', '/jan', { split_mode: 'row', device: 'CUDA0' } as any)
    expect(writtenFiles['/p/router.preset.ini']).toContain('moe-cache-mib = 4096')
  })

  // A per-model value can still be set on a dense model by mistake, and
  // llama.cpp then refuses to load it. Only a model whose GGUF declares
  // experts gets the key; an unknown count (not yet detected) is treated as
  // dense, since a false negative only loses the cache.
  it('omits moe-cache-mib for a model without experts, or with an unknown count', async () => {
    setupModel('dense', { moe_cache_mib: 4096, expert_count: 0 })
    setupModel('unknown', { moe_cache_mib: 4096 })
    await generatePreset('/p', '/jan', CONFIG)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('moe-cache-mib')
  })

  it('omits a per-model moe-cache-mib of 0 or below', async () => {
    setupModel('moe', { moe_cache_mib: 0, expert_count: 128 })
    setupModel('moe2', { moe_cache_mib: -5, expert_count: 128 })
    await generatePreset('/p', '/jan', CONFIG)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('moe-cache-mib')
  })
})

describe('generatePreset 1.0.0 keys', () => {
  // llama.cpp reads the share only while building the MoE cache, so it rides
  // on the same gates as moe-cache-mib and means nothing without it.
  it('emits moe-cache-cpu-share beside moe-cache-mib', async () => {
    setupModel('moe', { moe_cache_mib: 4096, moe_cache_cpu_share: 0.25, expert_count: 128 })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    const section = ini.split('[moe]')[1].split('load-on-startup')[0]
    expect(section).toContain('moe-cache-mib = 4096')
    expect(section).toContain('moe-cache-cpu-share = 0.25')
  })

  it('omits moe-cache-cpu-share when no MoE cache is emitted', async () => {
    setupModel('nocache', { moe_cache_cpu_share: 0.5, expert_count: 128 })
    setupModel('dense', { moe_cache_mib: 4096, moe_cache_cpu_share: 0.5, expert_count: 0 })
    await generatePreset('/p', '/jan', CONFIG)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('moe-cache-cpu-share')

    setupModel('moe', { moe_cache_mib: 4096, moe_cache_cpu_share: 0.5, expert_count: 128 })
    await generatePreset('/p', '/jan', { split_mode: 'tensor' } as any)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('moe-cache-cpu-share')
  })

  // The arg parser throws outside [0, 1], which aborts the load; 0 is the
  // upstream default.
  it.each([0, -0.1, 1.5, Number.NaN])(
    'omits a moe-cache-cpu-share of %s',
    async (share) => {
      setupModel('moe', { moe_cache_mib: 4096, moe_cache_cpu_share: share, expert_count: 128 })
      await generatePreset('/p', '/jan', CONFIG)
      const ini = writtenFiles['/p/router.preset.ini']
      expect(ini).toContain('moe-cache-mib = 4096')
      expect(ini).not.toContain('moe-cache-cpu-share')
    }
  )

  it('emits a moe-cache-cpu-share of 1', async () => {
    setupModel('moe', { moe_cache_mib: 4096, moe_cache_cpu_share: 1, expert_count: 128 })
    await generatePreset('/p', '/jan', CONFIG)
    expect(writtenFiles['/p/router.preset.ini']).toContain('moe-cache-cpu-share = 1')
  })

  it('passes the f8_e4m3 KV cache type through, engine-wide and per model', async () => {
    setupModel('m', { cache_type_k: 'f8_e4m3', cache_type_v: 'f8_e4m3' })
    await generatePreset('/p', '/jan', { cache_type_k: 'f8_e4m3', cache_type_v: 'f8_e4m3' } as any)
    const ini = writtenFiles['/p/router.preset.ini']
    const [shared, model] = ini.split('[m]')
    for (const section of [shared, model]) {
      expect(section).toContain('cache-type-k = f8_e4m3')
      expect(section).toContain('cache-type-v = f8_e4m3')
    }
  })
})

// A slot of a hybrid model with speculative decoding holds (1 + n_max) rows
// of recurrent state, so auto's 4 slots overflow a 12 GB card.
describe('generatePreset parallel with speculative decoding', () => {
  const section = (ini: string, id: string) =>
    ini.split(`[${id}]`)[1].split('load-on-startup')[0]

  it('pins an embedded-MTP model to one slot without reserved ones on auto', async () => {
    setupModel('qwen', { mtp: true, mtp_layers: 1 })
    await generatePreset('/p', '/jan', { parallel: 0 } as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(section(ini, 'qwen')).toContain('parallel = 1')
    expect(section(ini, 'qwen')).toContain('kv-unified = true')
    expect(ini.split('[qwen]')[0]).not.toContain('parallel =')
  })

  it('pins a draft-companion model when parallel is unset', async () => {
    setupModel('qwen', {
      mtp: true,
      mtp_layers: 0,
      mtp_model_path: 'models/qwen/mtp.gguf',
    })
    await generatePreset('/p', '/jan', {} as any)
    expect(section(writtenFiles['/p/router.preset.ini'], 'qwen')).toContain(
      'parallel = 1'
    )
  })

  it('pins to exactly one slot when no background slots are reserved', async () => {
    setupModel('qwen', { mtp: true, mtp_layers: 1 })
    await generatePreset('/p', '/jan', {} as any, {
      reservedBackgroundSlots: 0,
    })
    expect(section(writtenFiles['/p/router.preset.ini'], 'qwen')).toContain(
      'parallel = 1'
    )
  })

  it('leaves models without speculative decoding on auto', async () => {
    setupModel('off', { mtp: false, mtp_layers: 1 })
    setupModel('plain', {})
    await generatePreset('/p', '/jan', { parallel: 0 } as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).not.toContain('parallel =')
    expect(ini).not.toContain('kv-unified')
  })

  it('keeps an explicit global parallel for an MTP model', async () => {
    setupModel('qwen', { mtp: true, mtp_layers: 1 })
    await generatePreset('/p', '/jan', { parallel: 2 } as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini.split('[qwen]')[0]).toContain('parallel = 6')
    expect(section(ini, 'qwen')).not.toContain('parallel =')
  })

  it('keeps an explicit per-model parallel for an MTP model', async () => {
    setupModel('qwen', { mtp: true, mtp_layers: 1, parallel: 2 })
    await generatePreset('/p', '/jan', {} as any)
    const qwen = section(writtenFiles['/p/router.preset.ini'], 'qwen')
    expect(qwen).toContain('parallel = 6')
    expect(qwen).not.toContain('parallel = 5')
  })

  it('respects an explicit kv-unified off', async () => {
    setupModel('qwen', { mtp: true, mtp_layers: 1 })
    await generatePreset('/p', '/jan', { kv_unified: 'off' } as any)
    const qwen = section(writtenFiles['/p/router.preset.ini'], 'qwen')
    expect(qwen).toContain('parallel = 1')
    expect(qwen).not.toContain('kv-unified = true')
  })

  // Shipped defaults: parallel = 1 globally, reserved slots on, fit on.
  it('overrides the default global 1 + reserved slots for an MTP model', async () => {
    setupModel('qwen', { mtp: true, mtp_layers: 1 })
    setupModel('plain', {})
    await generatePreset('/p', '/jan', { parallel: 1 } as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini.split('[plain]')[0]).toContain('parallel = 5')
    expect(section(ini, 'qwen')).toContain('parallel = 1')
    expect(section(ini, 'plain')).not.toContain('parallel =')
  })

  it('keeps a global parallel above one the user chose', async () => {
    setupModel('qwen', { mtp: true, mtp_layers: 1 })
    await generatePreset('/p', '/jan', { parallel: 2 } as any)
    expect(section(writtenFiles['/p/router.preset.ini'], 'qwen')).not.toContain(
      'parallel ='
    )
  })

  it('caps the context of an MTP model that sets none while fit is on', async () => {
    setupModel('qwen', { mtp: true, mtp_layers: 1 })
    setupModel('plain', {})
    await generatePreset('/p', '/jan', {} as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(section(ini, 'qwen')).toContain('ctx-size = 32768')
    expect(section(ini, 'plain')).not.toContain('ctx-size')
  })

  it('leaves an MTP model context the user set alone', async () => {
    setupModel('qwen', { mtp: true, mtp_layers: 1, ctx_size: 0 })
    await generatePreset('/p', '/jan', {} as any)
    const qwen = section(writtenFiles['/p/router.preset.ini'], 'qwen')
    expect(qwen).toContain('ctx-size = 0')
    expect(qwen).not.toContain('ctx-size = 32768')
  })

  it('does not cap an MTP model when fit is off (the global cap applies)', async () => {
    setupModel('qwen', { mtp: true, mtp_layers: 1 })
    await generatePreset('/p', '/jan', { fit: false } as any)
    expect(section(writtenFiles['/p/router.preset.ini'], 'qwen')).not.toContain(
      'ctx-size'
    )
  })
})

describe('generatePreset kv-unified', () => {
  it('enables unified KV on auto when an explicit parallel is emitted', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { parallel: 1 } as any, {
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('parallel = 5')
    expect(ini).toContain('kv-unified = true')
  })

  it('enables unified KV on auto when only a per-model parallel is emitted', async () => {
    setupModel('llama', { parallel: 3 })
    await generatePreset('/p', '/jan', {} as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('kv-unified = true')
  })

  it('omits kv-unified on auto when no explicit parallel is emitted', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', {} as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).not.toContain('kv-unified')
  })

  it('respects an explicit off even when parallel is emitted', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { parallel: 1, kv_unified: 'off' } as any, {
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('kv-unified = false')
  })

  it('respects an explicit on when no parallel is emitted', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { kv_unified: 'on' } as any, {
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('kv-unified = true')
  })
})

describe('generatePreset ctx-size default', () => {
  it('emits ctx-size = 8192 in [*] when fit is off and no ctx_size is set', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { fit: false } as any, {
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('ctx-size = 8192')
  })

  // The [*] value is the provider's Default context size, else an OOM guard;
  // a model's own ctx_len always wins over it.
  it('lets a per-model ctx_size win over the Default context size', async () => {
    setupModel('llama', { ctx_size: 4096 })
    await generatePreset('/p', '/jan', { ctx_size: 32768 } as any, {})
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini.slice(0, ini.indexOf('[llama]'))).toContain('ctx-size = 32768')
    const model = ini.slice(ini.indexOf('[llama]'))
    expect(model).toContain('ctx-size = 4096')
  })

  it('lets a model with no ctx_size inherit the Default context size', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { ctx_size: 32768 } as any, {})
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini.slice(ini.indexOf('[llama]'))).not.toContain('ctx-size')
    expect(ini.slice(0, ini.indexOf('[llama]'))).toContain('ctx-size = 32768')
  })

  it('uses the per-model ctx_size over the [*] guard', async () => {
    setupModel('llama', { ctx_size: 16384 })
    await generatePreset('/p', '/jan', { fit: false } as any, {
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('ctx-size = 16384')
  })

  it('omits ctx-size when auto-fit is enabled', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { fit: true } as any, {
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).not.toContain('ctx-size = 8192')
  })

  it('honors a per-model ctx_size = 0 override as native', async () => {
    setupModel('llama', { ctx_size: 0 })
    await generatePreset('/p', '/jan', { fit: false } as any, {
    })
    const ini = writtenFiles['/p/router.preset.ini']
    // [*] keeps the guard, but the per-model section overrides it to native.
    expect(ini).toContain('ctx-size = 8192')
    expect(ini).toContain('ctx-size = 0')
  })
})

describe('generatePreset n-gpu-layers under fit', () => {
  // There is no engine-level n_gpu_layers setting either; offload is per-model.
  it('never emits an engine-level n-gpu-layers', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { fit: false } as any, {
    })
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('n-gpu-layers')
  })

  it('emits per-model n-gpu-layers when fit is off', async () => {
    setupModel('llama', { n_gpu_layers: 33 })
    await generatePreset('/p', '/jan', { fit: false } as any, {
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('n-gpu-layers = 33')
  })

  // janhq/jan#8894: fit defaults to on, so gating the override on `fit: false`
  // meant a user who set GPU Layers got no `-ngl` in the launch args at all and
  // kept running on CPU.
  it('emits per-model n-gpu-layers even when auto-fit is enabled', async () => {
    setupModel('llama', { n_gpu_layers: 33 })
    await generatePreset('/p', '/jan', { fit: true } as any, {
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('n-gpu-layers = 33')
  })

  it('emits nothing for a model the user never set GPU Layers on', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { fit: true } as any, {
    })
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('n-gpu-layers')
  })
})

describe('generatePreset context-shift', () => {
  it('emits context-shift = true when ctx_shift is enabled', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { ctx_shift: true } as any, {
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('context-shift = true')
  })

  it('omits context-shift when disabled, matching llama.cpp own default', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { ctx_shift: false } as any, {
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).not.toContain('context-shift')
  })
})

describe('generatePreset per-model context-shift', () => {
  const modelSection = () =>
    writtenFiles['/p/router.preset.ini'].split('[llama]')[1] ?? ''

  it('lets one model turn context shift on while the global stays off', async () => {
    setupModel('llama', { ctx_shift: true })
    await generatePreset('/p', '/jan', { ctx_shift: false } as any, {})
    expect(modelSection()).toContain('context-shift = true')
  })

  it('lets one model turn it off under a global on', async () => {
    setupModel('llama', { ctx_shift: false })
    await generatePreset('/p', '/jan', { ctx_shift: true } as any, {})
    expect(modelSection()).toContain('context-shift = false')
  })

  it('writes nothing for a model that agrees with the global setting', async () => {
    setupModel('llama', { ctx_shift: true })
    await generatePreset('/p', '/jan', { ctx_shift: true } as any, {})
    expect(modelSection()).not.toContain('context-shift')
  })
})

describe('generatePreset per-model seed', () => {
  it('writes a fixed seed into the model section', async () => {
    setupModel('llama', { seed: 42 })
    await generatePreset('/p', '/jan', {} as any, {})
    expect(writtenFiles['/p/router.preset.ini']).toContain('seed = 42')
  })

  it('writes nothing for the random default or a negative seed', async () => {
    setupModel('llama', { seed: -1 })
    await generatePreset('/p', '/jan', {} as any, {})
    expect(writtenFiles['/p/router.preset.ini']).not.toMatch(/^seed =/m)
  })

  it('keeps a seed of zero', async () => {
    setupModel('llama', { seed: 0 })
    await generatePreset('/p', '/jan', {} as any, {})
    expect(writtenFiles['/p/router.preset.ini']).toContain('seed = 0')
  })
})

describe('generatePreset CPU fallback', () => {
  it('pins a fallback model to the CPU backend and leaves others alone', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', {} as any, {
      cpuFallbackModels: new Set(['llama']),
    })
    expect(writtenFiles['/p/router.preset.ini']).toContain('device = none')
    await generatePreset('/p', '/jan', {} as any, {
      cpuFallbackModels: new Set(['other']),
    })
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('device = none')
  })
})

describe('generatePreset embedding ctx-size', () => {
  it('pins embedders to native ctx-size = 0 so they do not inherit the global 8192', async () => {
    setupModel('minilm', { embedding: true })
    await generatePreset('/p', '/jan', { fit: false } as any, {
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('embeddings = true')
    // global [*] still emits 8192, but the embedder section overrides to native.
    expect(ini).toContain('ctx-size = 8192')
    expect(ini).toContain('ctx-size = 0')
  })

  it('keeps a positive per-model embedder ctx-size instead of forcing native', async () => {
    setupModel('minilm', { embedding: true, ctx_size: 2048 })
    await generatePreset('/p', '/jan', { fit: false } as any, {
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('embeddings = true')
    expect(ini).toContain('ctx-size = 2048')
    // the embedder section must not additionally emit native 0.
    const embedderSection = ini.slice(ini.indexOf('[minilm]'))
    expect(embedderSection).not.toContain('ctx-size = 0')
  })
})

// AtomicBot-ai/Atomic-Chat#405: an embedder inheriting a multi-GPU split mode
// aborts in ggml ("unsupported mul_mat split states").
describe('generatePreset embedding split-mode', () => {
  const embedderSection = () => {
    const ini = writtenFiles['/p/router.preset.ini']
    return ini.slice(ini.indexOf('[minilm]'))
  }

  it.each([
    ['the split mode setting', { split_mode: 'tensor' }],
    ['the global extra args', { extra_args: '--split-mode row' }],
  ])('pins an embedder to one device despite %s', async (_, config) => {
    setupModel('minilm', { embedding: true })
    await generatePreset('/p', '/jan', config as any, {})
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini.slice(0, ini.indexOf('[minilm]'))).toMatch(/^split-mode = (tensor|row)$/m)
    expect(embedderSection()).toMatch(/^split-mode = none$/m)
  })

  it("lets the embedder's own extra_args choose a split mode after the pin", async () => {
    setupModel('minilm', { embedding: true, extra_args: '--split-mode layer' })
    await generatePreset('/p', '/jan', {} as any, {})
    const s = embedderSection()
    expect(s.indexOf('split-mode = layer')).toBeGreaterThan(s.indexOf('split-mode = none'))
  })

  it('leaves a chat model on the global split mode', async () => {
    setupModel('llama', {})
    await generatePreset('/p', '/jan', { split_mode: 'tensor' } as any, {})
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('split-mode = none')
  })
})

// The engine rounds a mean-pooling embedder's batch up to a multiple of the slot
// count without doing the same for its outputs, and aborts on the mismatch
// (GGML_ASSERT(ggml_can_mul_mat)). One slot is the count that always divides.
describe('generatePreset embedding slots', () => {
  // The engine keeps the last value a section gives.
  const slots = (id: string) => {
    const ini = writtenFiles['/p/router.preset.ini']
    const body = ini.split(`[${id}]`)[1].split(/\n\[/)[0]
    return [...body.matchAll(/^parallel = (\d+)$/gm)].at(-1)?.[1]
  }

  it('gives an embedder one slot on the shipped settings, not the five of [*]', async () => {
    const settings = (await import('../settings.json')).default as Array<{
      key: string
      controllerProps: { value: unknown }
    }>
    const shipped = Object.fromEntries(settings.map((s) => [s.key, s.controllerProps.value]))
    setupModel('minilm', { embedding: true })
    setupModel('llama', {})
    await generatePreset('/p', '/jan', shipped as any, {})
    expect(slots('*')).toBe('5')
    expect(slots('minilm')).toBe('1')
    expect(slots('llama')).toBeUndefined()
  })

  it("keeps one slot over the embedder's own Parallel Sequences", async () => {
    setupModel('minilm', { embedding: true, parallel: 2 })
    await generatePreset('/p', '/jan', {} as any, {})
    expect(slots('minilm')).toBe('1')
  })

  it("lets the embedder's own extra_args choose the slot count", async () => {
    setupModel('minilm', { embedding: true, extra_args: '--parallel 4' })
    await generatePreset('/p', '/jan', { parallel: 1 } as any, {})
    expect(slots('minilm')).toBe('4')
  })
})

describe('generatePreset global engine options', () => {
  const globalSection = () => {
    const ini = writtenFiles['/p/router.preset.ini']
    const end = ini.indexOf('\n[', ini.indexOf('[*]') + 1)
    return end === -1 ? ini : ini.slice(0, end)
  }

  // Only non-defaults are emitted, so the preset stays intent-revealing.
  it('omits every option left at its llama.cpp default', async () => {
    await generatePreset('/p', '/jan', {
      batch_size: 2048,
      ubatch_size: 512,
      n_cpu_moe: 0,
      no_kv_offload: false,
    } as any)
    const g = globalSection()
    expect(g).not.toContain('batch-size')
    expect(g).not.toContain('n-cpu-moe')
    expect(g).not.toContain('kv-offload')
  })

  // The shipped default is auto (0): [*] gets 1024, not llama.cpp's 512 (on an
  // RTX 5080 +11% prompt processing on CUDA, +31% on Vulkan for ~100 MiB of
  // compute buffer), and each model section refines it from VRAM.
  it('ships ubatch-size auto, which writes 1024 to [*]', async () => {
    const settings = (await import('../settings.json')).default as Array<{
      key: string
      controllerProps: { value: unknown }
    }>
    const ubatch = settings.find((s) => s.key === 'ubatch_size')!.controllerProps.value
    expect(ubatch).toBe(0)
    await generatePreset('/p', '/jan', { ubatch_size: ubatch } as any)
    expect(globalSection()).toContain('ubatch-size = 1024')
  })

  it('auto ubatch: 2048 when the weights spill, 512 when tight, 1024 otherwise', async () => {
    const GB = 1024 ** 3
    setupModel('spill', { size_bytes: 21 * GB })
    setupModel('tight', { size_bytes: 15 * GB })
    setupModel('roomy', { size_bytes: 5 * GB })
    setupModel('vision', { size_bytes: 14 * GB, mmproj_size_bytes: 1 * GB })
    setupModel('nosize', {})
    setupModel('emb', { size_bytes: 1e8, embedding: true })
    await generatePreset('/p', '/jan', { ubatch_size: 0 } as any, {
      gpuMemoryMiB: 16303,
    })
    const ini = writtenFiles['/p/router.preset.ini']
    const sec = (id: string) => {
      const start = ini.indexOf(`[${id}]`)
      const end = ini.indexOf('\n[', start + 1)
      return end === -1 ? ini.slice(start) : ini.slice(start, end)
    }
    expect(sec('spill')).toContain('ubatch-size = 2048')
    expect(sec('tight')).toContain('ubatch-size = 512')
    expect(sec('vision')).toContain('ubatch-size = 512')
    // 1024 is the [*] value already, so the section inherits it.
    expect(sec('roomy')).not.toContain('ubatch-size')
    expect(sec('nosize')).not.toContain('ubatch-size')
    expect(sec('emb')).toContain('ubatch-size = 2048')
    expect(sec('emb').match(/ubatch-size/g)).toHaveLength(1)
  })

  it('keeps the share of each GPU above the memory limit free through fit-target', async () => {
    // Default 85%: 15% of a 16 GiB card beats the 1024 MiB fit target.
    await generatePreset('/p', '/jan', {} as any, { gpuDeviceTotalsMiB: [16384] })
    expect(globalSection()).toContain('fit-target = 2458')
    // Per device, in engine order.
    await generatePreset('/p', '/jan', { gpu_memory_limit: 90 } as any, {
      gpuDeviceTotalsMiB: [8192, 24576],
    })
    expect(globalSection()).toContain('fit-target = 1024,2458')
    // A larger fit target of the user's own stays.
    await generatePreset('/p', '/jan', { fit_target: '4096' } as any, {
      gpuDeviceTotalsMiB: [16384],
    })
    expect(globalSection()).toContain('fit-target = 4096')
    // 100% turns the limit off: fit target as before.
    await generatePreset('/p', '/jan', { gpu_memory_limit: 100 } as any, {
      gpuDeviceTotalsMiB: [16384],
    })
    expect(globalSection()).not.toContain('fit-target')
  })

  it('auto ubatch leaves models alone without a known GPU', async () => {
    setupModel('m', { size_bytes: 21 * 1024 ** 3 })
    await generatePreset('/p', '/jan', { ubatch_size: 0 } as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini.match(/ubatch-size/g)).toHaveLength(1)
  })

  it('an explicit ubatch wins over auto, globally and per model', async () => {
    setupModel('a', { size_bytes: 21 * 1024 ** 3 })
    setupModel('b', { size_bytes: 21 * 1024 ** 3, ubatch_size: 512 })
    await generatePreset('/p', '/jan', { ubatch_size: 256 } as any, {
      gpuMemoryMiB: 16303,
    })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(globalSection()).toContain('ubatch-size = 256')
    const a = ini.slice(ini.indexOf('[a]'), ini.indexOf('[b]'))
    expect(a).not.toContain('ubatch-size')
    // 512 is llama.cpp's default but not what [*] holds, so it must be written.
    expect(ini.slice(ini.indexOf('[b]'))).toContain('ubatch-size = 512')
  })

  it('turns on ngram-mod speculative decoding by default', async () => {
    await generatePreset('/p', '/jan', {} as any)
    expect(globalSection()).toContain('spec-type = ngram-mod')
  })

  it('leaves ngram speculation off when the setting is off', async () => {
    await generatePreset('/p', '/jan', { ngram_speculation: false } as any)
    expect(globalSection()).not.toContain('spec-type')
  })

  it('ships ngram speculation on', async () => {
    const settings = (await import('../settings.json')).default as Array<{
      key: string
      controllerProps: { value: unknown }
    }>
    expect(
      settings.find((s) => s.key === 'ngram_speculation')!.controllerProps.value
    ).toBe(true)
  })

  it('an MTP model section replaces the global ngram spec-type', async () => {
    setupModel('glm', { mtp: true, mtp_layers: 1 })
    await generatePreset('/p', '/jan', {} as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini.slice(ini.indexOf('[glm]'))).toContain('spec-type = draft-mtp')
  })

  it('emits batch-size when it differs from the 2048 default', async () => {
    await generatePreset('/p', '/jan', { batch_size: 4096 } as any, {
    })
    expect(globalSection()).toContain('batch-size = 4096')
  })

  // ubatch-size was exposed without its logical counterpart, so a user could
  // set the physical batch but not the logical one it must not exceed.
  it('emits batch-size and ubatch-size independently', async () => {
    await generatePreset('/p', '/jan', {
      batch_size: 1024,
      ubatch_size: 256,
    } as any)
    const g = globalSection()
    expect(g).toContain('batch-size = 1024')
    expect(g).toContain('ubatch-size = 256')
  })

  it('emits n-cpu-moe only when at least one layer is pinned to the host', async () => {
    await generatePreset('/p', '/jan', { n_cpu_moe: 12 } as any, {
    })
    expect(globalSection()).toContain('n-cpu-moe = 12')
  })

  it('floors a fractional n-cpu-moe rather than emitting a non-integer', async () => {
    await generatePreset('/p', '/jan', { n_cpu_moe: 3.7 } as any, {
    })
    expect(globalSection()).toContain('n-cpu-moe = 3')
  })

  // Spelled as the negated half of llama.cpp's kv-offload pair; common_preset
  // inverts it, so `true` here really does disable offloading.
  it('emits no-kv-offload only when offloading is disabled', async () => {
    await generatePreset('/p', '/jan', { no_kv_offload: true } as any, {
    })
    expect(globalSection()).toContain('no-kv-offload = true')
  })
})

describe('generatePreset upstream-default skipping', () => {
  const globalSection = () => {
    const ini = writtenFiles['/p/router.preset.ini']
    const end = ini.indexOf('\n[', ini.indexOf('[*]') + 1)
    return end === -1 ? ini : ini.slice(0, end)
  }
  const modelSection = (id: string) => {
    const ini = writtenFiles['/p/router.preset.ini']
    const start = ini.indexOf(`[${id}]`)
    const end = ini.indexOf('\n[', start + 1)
    return end === -1 ? ini.slice(start) : ini.slice(start, end)
  }

  // Passing any of these sets a bit that suppresses the GGUF's own
  // general.sampling.* recommendations, so an identical-looking default
  // silently overrode what the model asked for.
  it('omits sampling values equal to llama.cpp defaults', async () => {
    setupModel('m', {
      temperature: 0.8,
      top_k: 40,
      top_p: 0.95,
      min_p: 0.05,
      repeat_last_n: 64,
      repeat_penalty: 1.0,
    })
    await generatePreset('/p', '/jan', {} as any)
    const sec = modelSection('m')
    for (const k of ['temperature', 'top-k', 'top-p', 'min-p', 'repeat-last-n', 'repeat-penalty']) {
      expect(sec, k).not.toContain(`${k} = `)
    }
  })

  it('still emits a sampling value that differs from the default', async () => {
    setupModel('m', { temperature: 0.6, top_k: 20 })
    await generatePreset('/p', '/jan', {} as any)
    const sec = modelSection('m')
    expect(sec).toContain('temperature = 0.6')
    expect(sec).toContain('top-k = 20')
  })

  // temperature 0 is greedy decoding, an explicit choice, not a default.
  it('emits temperature = 0', async () => {
    setupModel('m', { temperature: 0 })
    await generatePreset('/p', '/jan', {} as any)
    expect(modelSection('m')).toContain('temperature = 0')
  })

  // Upstream throws on a negative window rather than clamping, which aborts
  // the load; the old UI documented -1 as "full context".
  it('omits a negative repeat-last-n', async () => {
    setupModel('m', { repeat_last_n: -1 })
    await generatePreset('/p', '/jan', {} as any)
    expect(modelSection('m')).not.toContain('repeat-last-n')
  })

  // Upstream's fit leaves a user-set context alone, so gating this on fit was
  // why "Increase Context Size" did nothing while Fit was on.
  it('emits per-model ctx-size even when fit is enabled', async () => {
    setupModel('m', { ctx_size: 16384 })
    await generatePreset('/p', '/jan', { fit: true } as any)
    expect(modelSection('m')).toContain('ctx-size = 16384')
  })

  it('emits n-gpu-layers for auto (-1) and all (-2) but not below', async () => {
    setupModel('a', { n_gpu_layers: -1 })
    await generatePreset('/p', '/jan', { fit: false } as any)
    expect(modelSection('a')).toContain('n-gpu-layers = -1')

    setupModel('b', { n_gpu_layers: -2 })
    await generatePreset('/p', '/jan', { fit: false } as any)
    expect(modelSection('b')).toContain('n-gpu-layers = -2')

    setupModel('c', { n_gpu_layers: -3 })
    await generatePreset('/p', '/jan', { fit: false } as any)
    expect(modelSection('c')).not.toContain('n-gpu-layers')
  })

  // mlock and no_mmap were two aliases for one upstream field and are gone as of
  // 0.4.1; load-mode is the only key llama.cpp still accepts.
  it('derives a single load-mode and never emits mlock or no-mmap', async () => {
    const cases: Array<[boolean, boolean, string | null]> = [
      [false, false, null],
      [false, true, 'load-mode = none'],
      [true, false, 'load-mode = mmap+mlock'],
      [true, true, 'load-mode = mlock'],
    ]
    for (const [mlock, no_mmap, expected] of cases) {
      await generatePreset('/p', '/jan', { mlock, no_mmap } as any, {
        })
      const g = globalSection()
      expect(g, `mlock=${mlock} no_mmap=${no_mmap}`).not.toMatch(/^mlock = /m)
      expect(g).not.toMatch(/^no-mmap = /m)
      if (expected) expect(g).toContain(expected)
      else expect(g).not.toContain('load-mode')
    }
  })

  // Upstream's default is UNSPECIFIED, so treating 'none' as the default made
  // an explicit "disable scaling" impossible to express.
  it('emits rope-scaling for none but not for auto', async () => {
    await generatePreset('/p', '/jan', { rope_scaling: 'none' } as any, {
    })
    expect(globalSection()).toContain('rope-scaling = none')

    await generatePreset('/p', '/jan', { rope_scaling: 'auto' } as any, {
    })
    expect(globalSection()).not.toContain('rope-scaling')
  })

  // 1.0 is an explicit "force no scaling", not the default (which is 0).
  it('emits rope-freq-scale = 1 and omits it at 0', async () => {
    await generatePreset('/p', '/jan', { rope_freq_scale: 1 } as any, {
    })
    expect(globalSection()).toContain('rope-freq-scale = 1')

    await generatePreset('/p', '/jan', { rope_freq_scale: 0 } as any, {
    })
    expect(globalSection()).not.toContain('rope-freq-scale')
  })

  it('accepts numeric strings for checkpoint settings', async () => {
    await generatePreset('/p', '/jan', {
      ctx_checkpoints: '16',
      checkpoint_min_step: '4096',
    } as any)
    expect(globalSection()).toContain('ctx-checkpoints = 16')
    expect(globalSection()).toContain('checkpoint-min-step = 4096')
  })

  it('omits cache-ram at the upstream default and emits an explicit -1', async () => {
    await generatePreset('/p', '/jan', { cache_ram: 8192 } as any, {
    })
    expect(globalSection()).not.toContain('cache-ram')

    await generatePreset('/p', '/jan', { cache_ram: -1 } as any, {
    })
    expect(globalSection()).toContain('cache-ram = -1')
  })

  it('writes no quantized K cache when every model runs on the CPU', async () => {
    await generatePreset('/p', '/jan', { cache_type_k: 'auto' } as any, { cpuOnly: true })
    expect(globalSection()).not.toContain('cache-type-k')
    await generatePreset('/p', '/jan', { cache_type_k: 'auto' } as any, {})
    expect(globalSection()).toContain('cache-type-k = q8_0')
  })

  it('sizes an auto cache-ram from total and free RAM', async () => {
    expect(autoCacheRamMiB(undefined, undefined)).toBe(4096)
    expect(autoCacheRamMiB(8192, 6000)).toBe(1536)
    expect(autoCacheRamMiB(16384, 12000)).toBe(3072)
    expect(autoCacheRamMiB(32450, 20000)).toBe(6144)
    expect(autoCacheRamMiB(65536, 50000)).toBe(8192)
    // Half of what is free bounds it, but never below 1024.
    expect(autoCacheRamMiB(65536, 6000)).toBe(2560)
    expect(autoCacheRamMiB(16384, 500)).toBe(1024)

    await generatePreset('/p', '/jan', { cache_ram: CACHE_RAM_AUTO } as any, {
      systemMemoryMiB: { total: 32450, free: 20000 },
    })
    expect(globalSection()).toContain('cache-ram = 6144')

    await generatePreset('/p', '/jan', { cache_ram: CACHE_RAM_AUTO } as any, {})
    expect(globalSection()).toContain('cache-ram = 4096')

    await generatePreset('/p', '/jan', { cache_ram: CACHE_RAM_AUTO } as any, {
      systemMemoryMiB: { total: 131072, free: 100000 },
    })
    expect(globalSection()).not.toContain('cache-ram')
  })

  it('applies the Default context size to models without their own', async () => {
    await generatePreset('/p', '/jan', { ctx_size: 16384 } as any, {})
    expect(globalSection()).toContain('ctx-size = 16384')
    // Blank and 0 are auto: with fit on, no global ctx-size at all.
    for (const auto of ['', 0, '0', undefined]) {
      await generatePreset('/p', '/jan', { ctx_size: auto } as any, {})
      expect(globalSection()).not.toContain('ctx-size')
    }
    // Fit off and auto: the conservative guard as before.
    await generatePreset('/p', '/jan', { ctx_size: '', fit: false } as any, {})
    expect(globalSection()).toContain('ctx-size = 8192')
    await generatePreset('/p', '/jan', { ctx_size: 32768, fit: false } as any, {})
    expect(globalSection()).toContain('ctx-size = 32768')
  })

  it('validates the Default context size', () => {
    expect(defaultContextSize(65536)).toBe(65536)
    expect(defaultContextSize('8192')).toBe(8192)
    expect(defaultContextSize(100)).toBe(512)
    expect(defaultContextSize(0)).toBeUndefined()
    expect(defaultContextSize(-1)).toBeUndefined()
    expect(defaultContextSize('abc')).toBeUndefined()
    expect(defaultContextSize('  ')).toBeUndefined()
  })

  it('treats a blank cache-ram as auto, not as the llama.cpp 8192 default', async () => {
    for (const blank of ['', '  ', undefined, null]) {
      await generatePreset('/p', '/jan', { cache_ram: blank } as any, {
        systemMemoryMiB: { total: 32450, free: 20000 },
      })
      expect(globalSection()).toContain('cache-ram = 6144')
    }
    await generatePreset('/p', '/jan', { cache_ram: '0' } as any, {})
    expect(globalSection()).toContain('cache-ram = 0')
  })

  it('names a slot-save-path even when conversation persistence is off', async () => {
    // Absent by default in llama.cpp, and naming it is what enables the slot
    // save/restore routes at all -- so the default (unset) must still emit it.
    await generatePreset('/p', '/jan', {} as any)
    expect(globalSection()).toContain(
      `slot-save-path = ${threadCacheDir('/p')}`
    )

    // Off, the worker still needs the directory: it prunes what an earlier
    // session left there and erases a deleted thread's state out of it. The
    // zero budget is what stops it writing.
    await generatePreset('/p', '/jan', { persist_thread_cache: false } as any, {
    })
    expect(globalSection()).toContain(
      `slot-save-path = ${threadCacheDir('/p')}`
    )
  })

  it('puts the thread cache under the provider directory, not a temp dir', async () => {
    // A cache the user paid prefill time for has to survive a reboot, which is
    // the entire point of persisting it.
    expect(threadCacheDir('/p')).toBe('/p/thread-cache')
  })

  it('omits cont-batching when enabled and emits it only when turned off', async () => {
    await generatePreset('/p', '/jan', { cont_batching: true } as any, {
    })
    expect(globalSection()).not.toContain('cont-batching')

    await generatePreset('/p', '/jan', { cont_batching: false } as any, {
    })
    expect(globalSection()).toContain('cont-batching = false')
  })

  it('emits the newly exposed offload and checkpoint options only when set', async () => {
    await generatePreset('/p', '/jan', {} as any)
    let g = globalSection()
    expect(g).not.toContain('tensor-split')
    expect(g).not.toContain('no-op-offload')
    expect(g).not.toContain('ctx-checkpoints')
    expect(g).not.toContain('checkpoint-min-step')

    await generatePreset(
      '/p',
      '/jan',
      {
        tensor_split: ' 3,1 ',
        no_op_offload: true,
        ctx_checkpoints: 8,
        checkpoint_min_step: 4096,
      } as any,
    )
    g = globalSection()
    expect(g).toContain('tensor-split = 3,1')
    expect(g).toContain('no-op-offload = true')
    expect(g).toContain('ctx-checkpoints = 8')
    expect(g).toContain('checkpoint-min-step = 4096')
  })

  it('omits the checkpoint options at their upstream defaults', async () => {
    await generatePreset(
      '/p',
      '/jan',
      { ctx_checkpoints: 32, checkpoint_min_step: 8192 } as any,
    )
    const g = globalSection()
    expect(g).not.toContain('ctx-checkpoints')
    expect(g).not.toContain('checkpoint-min-step')
  })

  // Upstream documents 0 as "no minimum" and only rejects negatives
  // (common/arg.cpp), and settings.json puts no `min` on the field, so 0 is
  // reachable from the UI and has to reach the preset.
  it('emits an explicit checkpoint-min-step of 0, which means no minimum', async () => {
    await generatePreset(
      '/p',
      '/jan',
      { ctx_checkpoints: 0, checkpoint_min_step: 0 } as any,
    )
    const g = globalSection()
    expect(g).toContain('checkpoint-min-step = 0')
    expect(g).toContain('ctx-checkpoints = 0')
  })
})

// The ini value grammar ends a value at `#` or `;` and has no line
// continuation, so an inline template is truncated or flattened. Anything that
// is not a plain built-in name goes to a file instead.
describe('generatePreset chat template', () => {
  it('writes a multi-line template to a file and points the preset at it', async () => {
    const template = "{%- if x %}\n<|im_start|>\n{%- endif %}"
    setupModel('glm', { chat_template: template })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain(
      'chat-template-file = /p/models/glm/chat_template.jinja'
    )
    expect(ini).not.toContain('chat-template =')
    expect(writtenFiles['/p/models/glm/chat_template.jinja']).toBe(template)
  })

  it('preserves a template containing a comment marker verbatim', async () => {
    const template = "{# a comment #}{{ '#1' }}; done"
    setupModel('glm', { chat_template: template })
    await generatePreset('/p', '/jan', CONFIG)
    expect(writtenFiles['/p/models/glm/chat_template.jinja']).toBe(template)
    expect(writtenFiles['/p/router.preset.ini']).toContain(
      'chat-template-file = /p/models/glm/chat_template.jinja'
    )
  })

  // A built-in name is not a template body, and --chat-template-file would
  // try to read it as a path.
  it('keeps a built-in template name inline', async () => {
    setupModel('glm', { chat_template: 'chatml' })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('chat-template = chatml')
    expect(ini).not.toContain('chat-template-file')
    expect(writtenFiles['/p/models/glm/chat_template.jinja']).toBeUndefined()
  })

  it('emits nothing for a blank template', async () => {
    setupModel('glm', { chat_template: '   ' })
    await generatePreset('/p', '/jan', CONFIG)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('chat-template')
  })

  it('passes an absolute path to an existing file straight through', async () => {
    existingPaths.add('/home/u/templates/custom.jinja')
    setupModel('glm', { chat_template: '/home/u/templates/custom.jinja' })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('chat-template-file = /home/u/templates/custom.jinja')
    expect(writtenFiles['/p/models/glm/chat_template.jinja']).toBeUndefined()
  })

  // A path that resolves to nothing is not silently trusted; it falls back to
  // the inline-body path so the value still reaches llama.cpp somehow.
  it('treats an absolute path to a missing file as an inline body', async () => {
    setupModel('glm', { chat_template: '/nope/custom.jinja' })
    await generatePreset('/p', '/jan', CONFIG)
    expect(writtenFiles['/p/models/glm/chat_template.jinja']).toBe(
      '/nope/custom.jinja'
    )
    expect(writtenFiles['/p/router.preset.ini']).toContain(
      'chat-template-file = /p/models/glm/chat_template.jinja'
    )
  })
})

// GBNF uses `#` for comments, so an inline grammar can never survive the ini;
// it always reaches llama.cpp as a file.
describe('generatePreset grammar', () => {
  it('writes an inline grammar to a file and points the preset at it', async () => {
    const grammar = '# yes/no only\nroot ::= "yes" | "no"'
    setupModel('glm', { grammar })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('grammar-file = /p/models/glm/grammar.gbnf')
    expect(writtenFiles['/p/models/glm/grammar.gbnf']).toBe(grammar)
  })

  it('passes an absolute path to an existing file straight through', async () => {
    existingPaths.add('/home/u/grammars/json.gbnf')
    setupModel('glm', { grammar: '/home/u/grammars/json.gbnf' })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('grammar-file = /home/u/grammars/json.gbnf')
    expect(writtenFiles['/p/models/glm/grammar.gbnf']).toBeUndefined()
  })

  it('emits nothing for a blank grammar', async () => {
    setupModel('glm', { grammar: '   ' })
    await generatePreset('/p', '/jan', CONFIG)
    expect(writtenFiles['/p/router.preset.ini']).not.toContain('grammar')
  })
})

// The four draft flavours differ only in the `spec-type` value; a draft that
// cannot implement the type it is given fails the load with an unrelated
// message, so the type recorded at import is what must be emitted.
describe('generatePreset spec type', () => {
  it('emits the recorded spec type for a dflash draft', async () => {
    setupModel('dsv4', {
      mtp: true,
      mtp_layers: 1,
      mtp_model_path: 'models/dsv4/mtp.gguf',
      spec_type: 'draft-dflash',
    })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('spec-type = draft-dflash')
    expect(ini).toContain('spec-draft-model = /jan/models/dsv4/mtp.gguf')
    expect(ini).not.toContain('draft-mtp')
  })

  it('emits draft-dspark when that is what was detected', async () => {
    setupModel('dsv4', {
      mtp: true,
      mtp_layers: 1,
      mtp_model_path: 'models/dsv4/mtp.gguf',
      spec_type: 'draft-dspark',
    })
    await generatePreset('/p', '/jan', CONFIG)
    expect(writtenFiles['/p/router.preset.ini']).toContain(
      'spec-type = draft-dspark'
    )
  })

  // Models imported before the type was recorded, and every embedded-MTP
  // model, carry no spec_type.
  it('falls back to draft-mtp when no type was recorded', async () => {
    setupModel('glm', { mtp: true, mtp_layers: 1 })
    await generatePreset('/p', '/jan', CONFIG)
    expect(writtenFiles['/p/router.preset.ini']).toContain(
      'spec-type = draft-mtp'
    )
  })

  it('ignores a spec type that is not one llama.cpp accepts', async () => {
    setupModel('glm', {
      mtp: true,
      mtp_layers: 1,
      spec_type: 'draft-nonsense',
    })
    await generatePreset('/p', '/jan', CONFIG)
    expect(writtenFiles['/p/router.preset.ini']).toContain(
      'spec-type = draft-mtp'
    )
  })
})

describe('threadCacheDir separator handling', () => {
  const WIN_EXT = '\\\\?\\C:\\Users\\u\\AppData\\Roaming\\Jan-nightly\\data\\llamacpp'

  it('joins a POSIX path with a forward slash', () => {
    expect(threadCacheDir('/p')).toBe('/p/thread-cache')
    expect(threadCacheDir('/home/u/.local/share/Jan/data/llamacpp')).toBe(
      '/home/u/.local/share/Jan/data/llamacpp/thread-cache'
    )
  })

  it('joins a Windows extended path with a backslash', () => {
    // Win32 normalizes `/` to `\` for ordinary paths but not for `\\?\` ones,
    // where a `/` is a literal name character -- so create_dir_all fails with
    // ERROR_INVALID_NAME (os error 123) and the worker exits 7 before serving.
    expect(threadCacheDir(WIN_EXT)).toBe(`${WIN_EXT}\\thread-cache`)
    expect(threadCacheDir(WIN_EXT)).not.toContain('/')
  })

  it('joins a plain Windows path with a backslash', () => {
    expect(threadCacheDir('C:\\Users\\u\\llamacpp')).toBe(
      'C:\\Users\\u\\llamacpp\\thread-cache'
    )
  })

  it('does not read a backslash in a POSIX name as a Windows separator', () => {
    // `\` is a legal filename character on Linux, so the separator follows the
    // path's root rather than whether a backslash appears anywhere in it.
    expect(threadCacheDir('/home/u/od\\d/llamacpp')).toBe(
      '/home/u/od\\d/llamacpp/thread-cache'
    )
  })

  it('does not double an existing trailing separator', () => {
    expect(threadCacheDir('/p/')).toBe('/p/thread-cache')
    expect(threadCacheDir('C:\\p\\')).toBe('C:\\p\\thread-cache')
  })

  it('is the one definition the preset and the erase path both use', async () => {
    // index.ts's forgetThreadCache passes threadCacheDir(providerPath) as
    // cacheDir, and llama.cpp joins state file names onto slot-save-path, so a
    // preset that derived the directory differently would erase from a
    // directory the worker never wrote to.
    await generatePreset(WIN_EXT, 'C:\\jan', CONFIG)
    const ini = Object.entries(writtenFiles).find(([p]) =>
      p.endsWith('router.preset.ini')
    )?.[1] as string
    expect(ini).toContain(`slot-save-path = ${threadCacheDir(WIN_EXT)}`)
  })
})

describe('generatePreset KV cache and speculative guards', () => {
  it('keeps the V cache at f16 when flash attention is explicitly off', async () => {
    setupModel('m', {})
    await generatePreset(
      '/p',
      '/jan',
      { flash_attn: 'off', cache_type_k: 'q8_0', cache_type_v: 'q8_0' } as any
    )
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('cache-type-k = q8_0')
    expect(ini).not.toContain('cache-type-v')
  })

  it('emits the quantized V cache when flash attention is auto', async () => {
    setupModel('m', {})
    await generatePreset('/p', '/jan', { cache_type_v: 'q8_0' } as any)
    expect(writtenFiles['/p/router.preset.ini']).toContain('cache-type-v = q8_0')
  })

  it('overrides an inherited quantized V cache for a model that turns flash attention off', async () => {
    setupModel('m', { flash_attn: 'off' })
    await generatePreset('/p', '/jan', { cache_type_v: 'q8_0' } as any)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('cache-type-v = q8_0')
    expect(ini).toContain('cache-type-v = f16')
  })

  describe('auto KV cache default', () => {
    const section = (ini: string, id: string) =>
      ini.split(/\r?\n(?=\[)/).find((s) => s.startsWith(`[${id}]`)) ?? ''
    const AUTO = { cache_type_k: 'auto', cache_type_v: 'auto' }

    it('quantizes K only while flash attention is auto', async () => {
      setupModel('m', {})
      await generatePreset('/p', '/jan', { ...AUTO, flash_attn: 'auto' } as any)
      const ini = writtenFiles['/p/router.preset.ini']
      expect(ini).toContain('cache-type-k = q8_0')
      expect(ini).not.toContain('cache-type-v')
    })

    it('quantizes K and V when flash attention is on', async () => {
      setupModel('m', {})
      await generatePreset('/p', '/jan', { ...AUTO, flash_attn: 'on' } as any)
      const ini = writtenFiles['/p/router.preset.ini']
      expect(ini).toContain('cache-type-k = q8_0')
      expect(ini).toContain('cache-type-v = q8_0')
    })

    it('lets a model that turns flash attention on get a q8_0 V cache', async () => {
      setupModel('m', { flash_attn: 'on' })
      await generatePreset('/p', '/jan', { ...AUTO, flash_attn: 'auto' } as any)
      const ini = writtenFiles['/p/router.preset.ini']
      expect(section(ini, 'm')).toContain('cache-type-v = q8_0')
      expect(section(ini, 'm')).not.toContain('cache-type-k')
    })

    it('lets an explicit f16 win globally and per model', async () => {
      setupModel('m', { cache_type_k: 'f16' })
      await generatePreset('/p', '/jan', {
        ...AUTO,
        cache_type_v: 'f16',
        flash_attn: 'on',
      } as any)
      const ini = writtenFiles['/p/router.preset.ini']
      expect(section(ini, 'm')).toContain('cache-type-k = f16')
      expect(ini).not.toContain('cache-type-v')
    })

    it('writes f16 for a model in the fallback set', async () => {
      setupModel('m', {})
      await generatePreset(
        '/p',
        '/jan',
        { ...AUTO, flash_attn: 'on' } as any,
        { kvFallbackModels: new Set(['m']) }
      )
      const ini = writtenFiles['/p/router.preset.ini']
      expect(section(ini, 'm')).toContain('cache-type-k = f16')
      expect(section(ini, 'm')).toContain('cache-type-v = f16')
    })
  })

  it('defaults to greedy sampling for a DFlash draft', async () => {
    setupModel('qwen', {
      mtp: true,
      mtp_layers: 0,
      mtp_model_path: 'models/qwen/draft.gguf',
      spec_type: 'draft-dflash',
      temperature: 0.7,
    })
    await generatePreset('/p', '/jan', CONFIG)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('spec-type = draft-dflash')
    expect(ini).toContain('temperature = 0')
    expect(ini).not.toContain('temperature = 0.7')
  })
})

describe('extraArgsToIni', () => {
  it('turns long options into preset keys', () => {
    expect(
      extraArgsToIni('--rope-scaling yarn --no-warmup --yarn-orig-ctx=32768').lines
    ).toEqual(['rope-scaling = yarn', 'no-warmup = true', 'yarn-orig-ctx = 32768'])
  })

  it('keeps a quoted value with spaces and a Windows path intact', () => {
    expect(
      extraArgsToIni('--chat-template-file "C:\\My Models\\t.jinja" --alias \'a b\'')
        .lines
    ).toEqual([
      'chat-template-file = C:\\My Models\\t.jinja',
      'alias = a b',
    ])
  })

  it('drops options that would redirect the server, and says so', () => {
    const out = extraArgsToIni('--host 0.0.0.0 --api-key x --port 1 --threads 4')
    expect(out.lines).toEqual(['threads = 4'])
    expect(out.skipped).toEqual(['--host', '--api-key', '--port'])
  })

  it('ignores short flags and stray values', () => {
    const out = extraArgsToIni('-ngl 99 stray --threads 2')
    expect(out.lines).toEqual(['threads = 2'])
    expect(out.skipped).toEqual(['-ngl'])
  })

  it('returns nothing for empty or non-string input', () => {
    expect(extraArgsToIni('').lines).toEqual([])
    expect(extraArgsToIni(undefined).lines).toEqual([])
  })
})

describe('generatePreset extra_args', () => {
  it('writes the options at the end of the global section', async () => {
    setupModel('m', {})
    await generatePreset('/p', '/jan', { extra_args: '--rope-scaling yarn' } as any)
    const ini = writtenFiles['/p/router.preset.ini']
    const global = ini.slice(ini.indexOf('[*]'), ini.indexOf('[m]'))
    expect(global.trimEnd().endsWith('rope-scaling = yarn')).toBe(true)
  })
})

describe('extraArgsToIni negative values and blocking', () => {
  it('keeps negative numbers as values', () => {
    expect(
      extraArgsToIni('--seed -1 --temp -0.5 --n-gpu-layers -1').lines
    ).toEqual(['seed = -1', 'temp = -0.5', 'n-gpu-layers = -1'])
  })

  it('still treats a following long flag as a new flag', () => {
    expect(extraArgsToIni('--no-warmup --threads 4 --mlock').lines).toEqual([
      'no-warmup = true',
      'threads = 4',
      'mlock = true',
    ])
  })

  it('blocks sibling model and download options', () => {
    const keys = [
      'hf-repo-draft',
      'hf-repo-v',
      'hf-file-v',
      'mmproj-url',
      'mmproj',
      'model-draft',
      'model-vocoder',
      'no-webui',
      'no-models-autoload',
    ]
    const out = extraArgsToIni(keys.map((k) => `--${k} x`).join(' '))
    expect(out.lines).toEqual([])
    expect(out.skipped).toHaveLength(keys.length)
  })

  it('allows safe options', () => {
    const keys = ['alias', 'threads', 'ctx-size', 'mmproj-offload', 'no-mmproj-offload', 'rope-scaling', 'flash-attn']
    const out = extraArgsToIni(keys.map((k) => `--${k} 1`).join(' '))
    expect(out.skipped).toEqual([])
    expect(out.lines).toHaveLength(keys.length)
  })
})

describe('generatePreset GPU-aware defaults (text assembly only; no real GPU tested)', () => {
  const auto = { cache_type_k: 'auto', cache_type_v: 'auto', flash_attn: 'auto' } as any

  it('Turing: leaves flash-attn on auto and quantizes both KV caches', async () => {
    setupModel('m', {})
    await generatePreset('/p', '/jan', auto, { gpuComputeCapability: 7.5 })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).not.toContain('flash-attn')
    expect(ini).toContain('cache-type-k = q8_0')
    expect(ini).toContain('cache-type-v = q8_0')
  })

  it('without a detected GPU the V cache stays f16 as before', async () => {
    setupModel('m', {})
    await generatePreset('/p', '/jan', auto)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('cache-type-k = q8_0')
    expect(ini).not.toContain('cache-type-v')
  })

  it('a pre-Pascal GPU gets flash-attn = off and no quantized V', async () => {
    setupModel('m', {})
    await generatePreset('/p', '/jan', auto, { gpuComputeCapability: 5.2 })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('flash-attn = off')
    expect(ini).not.toContain('cache-type-v')
  })

  it('an explicit flash-attn on is respected on an old GPU', async () => {
    setupModel('m', {})
    await generatePreset('/p', '/jan', { ...auto, flash_attn: 'on' }, { gpuComputeCapability: 5.2 })
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('flash-attn = on')
    expect(ini).not.toContain('flash-attn = off')
  })

  it('a bf16 cache request is downgraded to f16 on Turing', async () => {
    setupModel('m', {})
    await generatePreset(
      '/p',
      '/jan',
      { ...auto, cache_type_k: 'bf16', cache_type_v: 'bf16', flash_attn: 'on' },
      { gpuComputeCapability: 7.5 }
    )
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).not.toContain('bf16')
  })
})

// T7-014/T7-123: the model settings showed Context 8,192 while the engine
// loaded the native 131072, because the shown value never reached model.yml.
// A positive context the app carries for a model is a cap the preset must
// pass; empty means auto.
describe('contextSizeToPersist', () => {
  it('returns the app-side context when model.yml does not hold it', () => {
    expect(contextSizeToPersist({ ctx_size: 8192 }, {})).toBe(8192)
    expect(contextSizeToPersist({ ctx_size: '16384' }, { ctx_size: 8192 })).toBe(16384)
  })
  it('leaves model.yml alone when it already agrees or the value is auto', () => {
    expect(contextSizeToPersist({ ctx_size: 8192 }, { ctx_size: 8192 })).toBeUndefined()
    expect(contextSizeToPersist({ ctx_size: '' }, {})).toBeUndefined()
    expect(contextSizeToPersist({ ctx_size: 0 }, {})).toBeUndefined()
    expect(contextSizeToPersist(undefined, {})).toBeUndefined()
    expect(contextSizeToPersist({}, { ctx_size: 8192 })).toBeUndefined()
  })
  // C043: a blank per-model field means "use the provider's Default context
  // size"; a ctx_size left in model.yml by an older load would override it.
  it('clears a stale model.yml context when the app-side value is blank', () => {
    expect(contextSizeToPersist({ ctx_size: '' }, { ctx_size: 8192 })).toBeNull()
    expect(contextSizeToPersist({ ctx_size: 0 }, { ctx_size: 8192 })).toBeNull()
  })
})

describe('generatePreset slots for a model fit has to trim', () => {
  const section = (ini: string, id: string) =>
    ini.split(`[${id}]`)[1].split('load-on-startup')[0]
  // Benchmark numbers: Qwen3.5-35B-A3B Q4_K_M, 21.2 GB, on a 16 GB RTX 5080.
  const MOE = { size_bytes: 21_169_117_248 }
  const GPU = { gpuMemoryMiB: 16303 }

  it('gives a spilling model one slot and an 8192 fit floor', async () => {
    setupModel('moe', MOE)
    await generatePreset('/p', '/jan', { parallel: 1 } as any, GPU)
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini.split('[moe]')[0]).toContain('parallel = 5')
    const moe = section(ini, 'moe')
    expect(moe).toContain('parallel = 1')
    expect(moe).toContain('kv-unified = true')
    expect(moe).toContain('fit-ctx = 8192')
  })

  it('leaves a model that fits on the shared slots', async () => {
    setupModel('small', { size_bytes: 5_000_000_000 })
    await generatePreset('/p', '/jan', { parallel: 1 } as any, GPU)
    const small = section(writtenFiles['/p/router.preset.ini'], 'small')
    expect(small).not.toContain('parallel =')
    expect(small).not.toContain('fit-ctx')
  })

  it('keeps the slots when the fit floor already gives each 8192', async () => {
    setupModel('moe', MOE)
    await generatePreset('/p', '/jan', { parallel: 1, fit_ctx: 40960 } as any, GPU)
    expect(section(writtenFiles['/p/router.preset.ini'], 'moe')).not.toContain(
      'parallel ='
    )
  })

  it('keeps a higher fit floor and only drops the slots', async () => {
    setupModel('moe', MOE)
    await generatePreset('/p', '/jan', { parallel: 1, fit_ctx: 16384 } as any, GPU)
    const moe = section(writtenFiles['/p/router.preset.ini'], 'moe')
    expect(moe).toContain('parallel = 1')
    expect(moe).not.toContain('fit-ctx')
  })

  it('respects explicit parallel, context, fit off and unknown VRAM', async () => {
    setupModel('moe', MOE)
    for (const [cfg, opts] of [
      [{ parallel: 2 }, GPU],
      [{ parallel: 1, ctx_size: 4096 }, GPU],
      [{ parallel: 1, fit: false }, GPU],
      [{ parallel: 1 }, {}],
    ] as const) {
      await generatePreset('/p', '/jan', cfg as any, opts)
      expect(section(writtenFiles['/p/router.preset.ini'], 'moe')).not.toContain(
        'parallel = 1'
      )
    }
    setupModel('moe', { ...MOE, ctx_size: 4096 })
    await generatePreset('/p', '/jan', { parallel: 1 } as any, GPU)
    expect(section(writtenFiles['/p/router.preset.ini'], 'moe')).not.toContain(
      'parallel = 1'
    )
  })
})

describe('toModelId', () => {
  it('toModelId_windows_backslash_to_slash', () => {
    expect(
      toModelId('C:\\data\\models', 'C:\\data\\models\\org\\name')
    ).toBe('org/name')
  })
  it('toModelId_posix_unchanged', () => {
    expect(toModelId('/d/models', '/d/models/org/name')).toBe('org/name')
    expect(toModelId('/d/models', '/d/models/flat')).toBe('flat')
  })
})

describe('isSafePresetSectionId', () => {
  it('preset_section_with_bracket_skipped', () => {
    for (const bad of ['a]b', 'a[b', 'a;b', 'a#b', 'a=b', 'a\nb', 'a\rb'])
      expect(isSafePresetSectionId(bad)).toBe(false)
  })
  it('ordinary_ids_are_safe', () => {
    for (const ok of ['org/name-1.2', 'My Model', 'C-drive_x'])
      expect(isSafePresetSectionId(ok)).toBe(true)
  })
})

// ENG-015 / O01-008: `#` and `;` start a comment in the preset and a value
// cannot be quoted, so a path holding either must not be written truncated.
describe('generatePreset paths with comment characters', () => {
  it('leaves out a model whose path holds # or ;', async () => {
    setupModel('ok', {})
    modelYamls['/p/models/bad/model.yml'] = {
      model_path: 'models #2/bad/model.gguf',
    }
    modelYamls['/p/models/semi/model.yml'] = { model_path: 'a;b/model.gguf' }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await generatePreset('/p', '/jan', CONFIG)
    warn.mockRestore()
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('[ok]')
    expect(ini).toContain('model = /jan/models/ok/model.gguf')
    expect(ini).not.toContain('[bad]')
    expect(ini).not.toContain('[semi]')
    expect(ini).not.toContain('#2')
    expect(ini).not.toContain('a;b')
  })

  it('keeps the model but drops an mmproj whose path holds #', async () => {
    setupModel('vis', { mmproj_path: 'models/vis/mm#1.gguf' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await generatePreset('/p', '/jan', CONFIG)
    warn.mockRestore()
    const ini = writtenFiles['/p/router.preset.ini']
    expect(ini).toContain('model = /jan/models/vis/model.gguf')
    expect(ini).not.toContain('mmproj')
  })
})
