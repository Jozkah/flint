import { beforeEach, describe, expect, it, vi } from 'vitest'

const store = vi.hoisted(() => ({
  provider: { provider: 'llamacpp', models: [] as unknown[], settings: [] as unknown[] },
}))
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: {
    getState: () => ({
      getProviderByName: (name: string) =>
        name === store.provider.provider ? store.provider : undefined,
      updateProvider: (_: string, patch: object) => {
        store.provider = { ...store.provider, ...patch }
      },
    }),
  },
}))

const running = vi.hoisted(() => vi.fn(async (): Promise<number | null> => null))
vi.mock('@/lib/runningWindow', () => ({ runningWindow: running }))

import { growContext } from '../growContext'

const model = (value?: number, max?: number) => ({
  id: 'qwen3-4b',
  settings: { ctx_len: { controller_props: { value, max } } },
})
const sizeNow = () =>
  (store.provider.models[0] as ReturnType<typeof model>).settings.ctx_len.controller_props.value
const updateModelSettings = vi.fn(async () => {})
const stopModel = vi.fn(async () => {})
const serviceHub = { models: () => ({ updateModelSettings, stopModel }) } as never
const grow = (atLeast?: number) =>
  growContext({ modelId: 'qwen3-4b', providerId: store.provider.provider, serviceHub, atLeast })

beforeEach(() => {
  vi.clearAllMocks()
  store.provider = { provider: 'llamacpp', models: [model(4096)], settings: [] }
})

describe('growContext', () => {
  it.each([
    [4096, 8192],
    [8192, 32768],
    [40000, 60000],
  ])('steps %i up to %i, for the next load', async (from, to) => {
    store.provider.models = [model(from)]
    expect(await grow()).toBe(true)
    expect(sizeNow()).toBe(to)
    expect(updateModelSettings).toHaveBeenCalledWith('qwen3-4b', { ctx_len: to })
  })

  it('goes straight to what the caller needs', async () => {
    expect(await grow(16384)).toBe(true)
    expect(sizeNow()).toBe(16384)
  })

  // An empty Context Size lets the engine choose, and it had chosen more than
  // the size this used to write.
  it('goes up from what the engine runs when no size is set', async () => {
    store.provider.models = [model()]
    store.provider.settings = [{ key: 'fit', controller_props: { value: true } }]
    running.mockResolvedValueOnce(40960)
    expect(await grow(16384)).toBe(true)
    expect(sizeNow()).toBe(61440)
  })

  it('stops at the most the model takes', async () => {
    store.provider.models = [model(8192, 8192)]
    expect(await grow()).toBe(false)
    expect(updateModelSettings).not.toHaveBeenCalled()
  })

  it('leaves the size alone when it cannot be saved', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    updateModelSettings.mockRejectedValueOnce(new Error('disk full'))
    expect(await grow()).toBe(false)
    expect(sizeNow()).toBe(4096)
  })

  it('unloads a model of the other engine, which reads its size when it loads', async () => {
    store.provider.provider = 'mlx'
    expect(await grow()).toBe(true)
    expect(stopModel).toHaveBeenCalledWith('qwen3-4b')
    expect(updateModelSettings).not.toHaveBeenCalled()
  })
})
