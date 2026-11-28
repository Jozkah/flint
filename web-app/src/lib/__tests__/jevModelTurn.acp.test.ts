import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ choose: vi.fn() }))
vi.mock('@/lib/jevModelRouting', async (orig) => ({
  ...(await orig<typeof import('@/lib/jevModelRouting')>()),
  chooseJevModel: h.choose,
}))

import { routeModelForTurn } from '@/lib/jevModelTurn'
import { useModelRouting } from '@/hooks/useModelRouting'
import { useJevSettings } from '@/hooks/useJevSettings'
import { useModelProvider } from '@/hooks/useModelProvider'

const agent = { id: 'claude-code', capabilities: ['tools'] } as Model
const model = { id: 'gpt', capabilities: ['tools'] } as Model

beforeEach(() => {
  h.choose.mockReset()
  h.choose.mockResolvedValue(null)
  useModelRouting.setState({
    mode: 'auto',
    pool: [
      { provider: 'acp', model: 'claude-code' },
      { provider: 'openai', model: 'gpt' },
    ],
  } as never)
  useJevSettings.setState({ skillMode: 'on' } as never)
  useModelProvider.setState({
    providers: [
      { provider: 'acp', active: true, settings: [], models: [agent] },
      { provider: 'openai', active: true, settings: [], models: [model], api_key: 'k' },
    ],
  } as never)
})

const route = (selectedProvider: string, selectedModel: Model) =>
  routeModelForTurn({
    message: 'refactor the parser and add tests for it',
    parts: [],
    current: { selectedProvider, selectedModel },
    temporary: false,
  })

describe('Jev model routing and external agents', () => {
  it('never routes away from an agent', async () => {
    expect(await route('acp', agent)).toBeNull()
    expect(h.choose).not.toHaveBeenCalled()
  })

  it('never offers an agent as a target', async () => {
    await route('openai', model)
    expect(h.choose).toHaveBeenCalledTimes(1)
    const pool = h.choose.mock.calls[0]?.[0]?.pool ?? []
    expect(pool.some((t: { provider: string }) => t.provider === 'acp')).toBe(false)
  })
})
