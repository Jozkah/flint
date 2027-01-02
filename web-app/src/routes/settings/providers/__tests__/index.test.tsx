/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, act, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import React from 'react'

const h = vi.hoisted(() => {
  const llamacpp: any = {
    provider: 'llamacpp',
    active: true,
    settings: [],
    models: [
      {
        id: 'qwen3-14b',
        name: 'Qwen3 14B',
        capabilities: ['tools'],
        settings: { ctx_len: { controller_props: { value: 32768 } } },
      },
      { id: 'gemma-3-4b-it:Q4_K_M', name: 'Gemma 3 4B', capabilities: [], settings: {} },
    ],
  }
  const openai: any = {
    provider: 'openai',
    active: true,
    api_key: 'sk-1',
    base_url: 'https://api.openai.com/v1',
    settings: [],
    models: [{ id: 'gpt-5', name: 'GPT-5', capabilities: ['vision'] }],
  }
  const mistral: any = {
    provider: 'mistral',
    active: false,
    settings: [],
    models: [],
  }
  const custom: any = {
    provider: 'Qwen 3.8 500k (8081)',
    active: true,
    api_key: 'x',
    base_url: 'http://localhost:8081/v1',
    settings: [],
    models: [
      { id: 'qwen-local', name: 'Qwen local', capabilities: [] },
      { id: 'qwen-b', name: 'Qwen B' },
    ],
  }
  const models = {
    getActiveModels: vi.fn().mockResolvedValue(['qwen3-14b']),
    fetchModels: vi
      .fn()
      .mockResolvedValue([
        { id: 'qwen3-14b', providerId: 'llamacpp', sizeBytes: 8 * 1024 ** 3 },
      ]),
    startModel: vi.fn().mockResolvedValue(undefined),
    stopModel: vi.fn().mockResolvedValue(undefined),
    stopAllModels: vi.fn().mockResolvedValue(undefined),
  }
  const appState: any = { activeModels: [], setActiveModels: vi.fn() }
  return {
    providers: [llamacpp, openai, mistral, custom],
    removeProvider: vi.fn().mockResolvedValue(undefined),
    updateProvider: vi.fn(),
    addProvider: vi.fn(),
    setProviders: vi.fn(),
    navigate: vi.fn(),
    models,
    appState,
  }
})

// The defaults card has its own tests; here it only has to be on its tab.
vi.mock('@/containers/ModelDefaultsCard', () => ({
  ModelDefaultsCard: () => <div data-testid="model-defaults-card" />,
}))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (config: any) => ({ ...config }),
  useNavigate: () => h.navigate,
}))

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (key: string, options?: any) =>
      options && typeof options === 'object'
        ? `${key}:${JSON.stringify(options)}`
        : key,
  }),
}))

vi.mock('@/containers/HeaderPage', () => ({
  default: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="header-page">{children}</div>
  ),
}))

vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: () => ({
    providers: h.providers,
    addProvider: h.addProvider,
    updateProvider: h.updateProvider,
    setProviders: h.setProviders,
  }),
}))

vi.mock('@/hooks/useServiceHub', () => {
  // One hub for the whole run, as the app's provider gives: effects keyed on
  // it must not re-run on every render.
  const hub = {
    models: () => h.models,
    providers: () => ({ getProviders: vi.fn().mockResolvedValue([]) }),
  }
  return { useServiceHub: () => hub }
})

vi.mock('@/hooks/useRemoveProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useRemoveProvider')>()),
  useRemoveProvider: () => h.removeProvider,
}))

vi.mock('@/hooks/useAppState', () => ({
  useAppState: (selector: any) => selector(h.appState),
}))

vi.mock('@/containers/dialogs/ImportLlamacppModelDialog', () => ({
  ImportLlamacppModelDialog: ({ trigger }: any) => (
    <div data-testid="import-gguf">{trigger}</div>
  ),
}))

vi.mock('@/containers/dialogs', () => ({
  AddProviderDialog: ({ children }: any) => (
    <div data-testid="add-provider-dialog">{children}</div>
  ),
}))

import { Route as ProvidersRoute } from '../index'

const renderPage = async (tab?: RegExp) => {
  const Component = ProvidersRoute.component as React.ComponentType
  const utils = render(<Component />)
  await act(async () => {})
  // The provider cards and the installed models sit on their own tab.
  if (tab) fireEvent.click(screen.getByRole('radio', { name: tab }))
  return utils
}
const PROVIDERS_TAB = /^engine:tabs.providersAndModels/

describe('Models page (/settings/providers)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.appState.activeModels = ['qwen3-14b']
  })

  it('keeps the settings context bar and names the page', async () => {
    await renderPage()
    expect(screen.getByTestId('header-page')).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { level: 1, name: 'engine:models.title' })
    ).toBeInTheDocument()
  })

  it('shows KPI tiles from the providers, the loaded list and the files on disk', async () => {
    await renderPage()
    const installed = screen.getByText('engine:kpi.installed').closest('section')!
    // Installed counts the models on this device; the remote ones listed by
    // enabled providers are "available", not installed.
    expect(within(installed).getByText('2')).toBeInTheDocument()
    const loaded = screen.getByText('engine:kpi.loaded').closest('section')!
    expect(within(loaded).getByText('1')).toBeInTheDocument()
    const disk = screen.getByText('engine:kpi.disk').closest('section')!
    expect(within(disk).getByText(/8(\.0)? GB/)).toBeInTheDocument()
  })

  it('splits the page into Overview, Providers and models, and Defaults tabs', async () => {
    await renderPage()
    expect(screen.queryByTestId('provider-row-openai')).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: PROVIDERS_TAB }))
    expect(screen.getByTestId('provider-row-openai')).toBeInTheDocument()
    expect(screen.queryByText('engine:kpi.installed')).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: /^engine:tabs.defaults/ }))
    expect(screen.queryByTestId('provider-row-openai')).toBeNull()
    expect(screen.getByTestId('model-defaults-card')).toBeInTheDocument()
    // Strip reasoning moved to the Chat page: not on any tab here.
    expect(screen.queryByText('provider:stripReasoning')).toBeNull()
  })

  it('opens on the providers while there is no model yet', async () => {
    const on = h.providers.filter((p: { active: boolean }) => p.active)
    for (const p of on) p.active = false
    await renderPage()
    for (const p of on) p.active = true
    expect(screen.getByTestId('provider-row-openai')).toBeInTheDocument()
    expect(screen.queryByText('engine:kpi.installed')).toBeNull()
  })

  it('lists every provider as a tile with its switch and status', async () => {
    await renderPage(PROVIDERS_TAB)
    expect(screen.getByTestId('provider-row-llamacpp')).toHaveTextContent(
      'engine:status.running'
    )
    expect(screen.getByTestId('provider-row-openai')).toHaveTextContent(
      'engine:status.connected'
    )
    expect(screen.getByTestId('provider-row-mistral')).toHaveTextContent(
      'engine:status.off'
    )
    fireEvent.click(
      within(screen.getByTestId('provider-row-openai')).getByRole('switch')
    )
    expect(h.updateProvider).toHaveBeenCalledWith(
      'openai',
      expect.objectContaining({ active: false })
    )
  })

  it('says "No API key" for a switched-on remote provider without a key', async () => {
    const openai = h.providers.find((p: any) => p.provider === 'openai')
    openai.api_key = ''
    try {
      await renderPage(PROVIDERS_TAB)
      const tile = screen.getByTestId('provider-row-openai')
      expect(tile).toHaveTextContent('engine:status.noKey')
      expect(tile).not.toHaveTextContent('engine:status.connected')
      // A LAN/loopback custom endpoint and a local engine are not flagged.
      expect(screen.getByTestId('provider-row-llamacpp')).toHaveTextContent(
        'engine:status.running'
      )
    } finally {
      openai.api_key = 'sk-1'
    }
  })

  it('opens an enabled provider from its tile', async () => {
    await renderPage(PROVIDERS_TAB)
    fireEvent.click(
      screen.getByRole('button', {
        name: /providers:openProvider.*openai/i,
      })
    )
    expect(h.navigate).toHaveBeenCalledWith({
      to: '/settings/providers/$providerName',
      params: { providerName: 'openai' },
    })
  })

  it('filters the installed models between local and remote', async () => {
    await renderPage(PROVIDERS_TAB)
    expect(screen.getByTestId('models-row-qwen3-14b')).toBeInTheDocument()
    expect(screen.getByTestId('models-row-gpt-5')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'engine:filter.remote' }))
    expect(screen.queryByTestId('models-row-qwen3-14b')).not.toBeInTheDocument()
    expect(screen.getByTestId('models-row-gpt-5')).toBeInTheDocument()
  })

  it('names the provider, not the quantization, in the Provider column', async () => {
    await renderPage(PROVIDERS_TAB)
    const cell = within(
      screen.getByTestId('models-row-gemma-3-4b-it:Q4_K_M')
    ).getByTestId('models-provider-cell')
    expect(cell).not.toHaveTextContent('Q4_K_M')
    expect(cell).toHaveTextContent(/llama/i)
  })

  it('names the provider, not the quantization, on a loaded model card', async () => {
    h.appState.activeModels = ['gemma-3-4b-it:Q4_K_M']
    await renderPage().finally(() => {
      h.appState.activeModels = []
    })
    const row = await screen.findByTestId('loaded-row-gemma-3-4b-it:Q4_K_M')
    expect(row).not.toHaveTextContent('Q4_K_M')
    expect(row).toHaveTextContent(/llama/i)
  })

  // C147/C150: the loaded card's bar had no label and no progressbar role.
  it('labels the loaded model speed bar as a progressbar', async () => {
    const { useEngineActivity } = await import('@/stores/engine-activity-store')
    useEngineActivity.setState({
      generations: [{ model: 'gemma-3-4b-it:Q4_K_M', tps: 120, at: 1 } as never],
    })
    h.appState.activeModels = ['gemma-3-4b-it:Q4_K_M']
    await renderPage().finally(() => {
      h.appState.activeModels = []
    })
    const row = await screen.findByTestId('loaded-row-gemma-3-4b-it:Q4_K_M')
    const bar = within(row).getByRole('progressbar')
    expect(bar).toHaveAttribute('aria-label', 'engine:loaded.speedBar')
    expect(bar).toHaveAttribute('aria-valuenow', '120')
    useEngineActivity.setState({ generations: [] })
  })

  it("opens a real menu from a model row's three dots", async () => {
    const user = userEvent.setup()
    await renderPage(PROVIDERS_TAB)
    const row = screen.getByTestId('models-row-qwen3-14b')
    await user.click(
      within(row).getByRole('button', { name: /engine:menu.modelActions/ })
    )
    const unload = await screen.findByRole('menuitem', {
      name: 'engine:menu.stop',
    })
    await user.click(unload)
    expect(h.models.stopModel).toHaveBeenCalledWith('qwen3-14b', 'llamacpp')
  })

  it('offers adding a provider from the frame and the custom tile', async () => {
    await renderPage(PROVIDERS_TAB)
    expect(screen.getAllByTestId('add-provider-dialog')).toHaveLength(2)
    expect(screen.getByTestId('import-gguf')).toBeInTheDocument()
  })

  const openCardMenu = async (
    user: ReturnType<typeof userEvent.setup>,
    provider: string
  ) => {
    const card = screen.getByTestId(`provider-row-${provider}`)
    fireEvent.contextMenu(card)
    return screen.findByRole('menu')
  }

  it('offers removing a provider the user added from its right-click menu', async () => {
    const user = userEvent.setup()
    await renderPage(PROVIDERS_TAB)
    const menu = await openCardMenu(user, 'Qwen 3.8 500k (8081)')
    const items = within(menu)
      .getAllByRole('menuitem')
      .map((i) => i.textContent)
    expect(items).toEqual([
      'providers:cardMenu.edit',
      'providers:cardMenu.rename',
      'providers:cardMenu.disable',
      'providers:cardMenu.remove',
    ])
  })

  it.each(['openai', 'llamacpp'])(
    'never offers removing the built-in provider %s',
    async (provider) => {
      const user = userEvent.setup()
      await renderPage(PROVIDERS_TAB)
      const menu = await openCardMenu(user, provider)
      const items = within(menu)
        .getAllByRole('menuitem')
        .map((i) => i.textContent)
      expect(items).toEqual([
        'providers:cardMenu.edit',
        'providers:cardMenu.rename',
        'providers:cardMenu.disable',
      ])
    }
  )

  it('offers the same menu from the card three dots button', async () => {
    const user = userEvent.setup()
    await renderPage(PROVIDERS_TAB)
    await user.click(
      within(screen.getByTestId('provider-row-mistral')).getByRole('button', {
        name: /providers:cardMenu.actions/,
      })
    )
    const enable = await screen.findByRole('menuitem', {
      name: 'providers:cardMenu.enable',
    })
    await user.click(enable)
    expect(h.updateProvider).toHaveBeenCalledWith(
      'mistral',
      expect.objectContaining({ active: true })
    )
  })

  it('confirms removal naming the provider and its model count, then removes it', async () => {
    const user = userEvent.setup()
    await renderPage(PROVIDERS_TAB)
    await openCardMenu(user, 'Qwen 3.8 500k (8081)')
    await user.click(
      await screen.findByRole('menuitem', { name: 'providers:cardMenu.remove' })
    )
    const dialog = await screen.findByTestId('remove-provider-dialog')
    expect(dialog).toHaveTextContent('Qwen 3.8 500k (8081)')
    expect(dialog).toHaveTextContent('"count":2')
    expect(dialog).toHaveTextContent('providers:removeProvider.keepsHistory')
    expect(h.removeProvider).not.toHaveBeenCalled()
    await user.click(
      within(dialog).getByRole('button', {
        name: 'providers:removeProvider.remove',
      })
    )
    expect(h.removeProvider).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'Qwen 3.8 500k (8081)' })
    )
  })

  it('lays every installed-model row, and the header, on one column template', async () => {
    await renderPage(PROVIDERS_TAB)
    const withCaps = screen.getByTestId('models-row-gpt-5')
    const noCaps = screen.getByTestId('models-row-qwen-b')
    const emptyCaps = screen.getByTestId('models-row-qwen-local')
    const tbox = withCaps.closest('[data-slot="tbox"]') as HTMLElement
    expect(tbox.style.getPropertyValue('--tbox-cols')).toMatch(/\S/)
    // Same cell count on every row, so no column shifts.
    const counts = [withCaps, noCaps, emptyCaps].map((r) => r.children.length)
    expect(new Set(counts).size).toBe(1)
    for (const row of [withCaps, noCaps, emptyCaps]) {
      expect(row.className).toContain('grid-cols-[var(--tbox-cols)]')
      expect(row.querySelector('[data-slot="caps-cell"]')).not.toBeNull()
    }
    const head = tbox.firstElementChild as HTMLElement
    expect(head.children.length).toBe(counts[0])
    expect(head.className).toContain('grid-cols-[var(--tbox-cols)]')
    // Fits the frame: no forced minimum width that makes it scroll sideways.
    expect(tbox.className).not.toMatch(/min-w-\[/)
  })

  it('never lets the model name column collapse to nothing (T7-003, T7-089)', async () => {
    await renderPage(PROVIDERS_TAB)
    const tbox = screen.getByTestId('models-row-gpt-5').closest('[data-slot="tbox"]') as HTMLElement
    const nameTrack = tbox.style.getPropertyValue('--tbox-cols').trim().split(/\s+(?![^(]*\))/)[1]
    expect(nameTrack).toMatch(/^minmax\((\d+)px,\s*1fr\)$/)
    expect(Number(/\d+/.exec(nameTrack)![0])).toBeGreaterThanOrEqual(120)
    // Columns that no longer fit scroll sideways instead of being cut off.
    expect(tbox.className).toContain('overflow-x-auto')
  })

  it('renames a provider for display only, keeping its internal key', async () => {
    const user = userEvent.setup()
    await renderPage(PROVIDERS_TAB)
    await openCardMenu(user, 'Qwen 3.8 500k (8081)')
    await user.click(
      await screen.findByRole('menuitem', { name: 'providers:cardMenu.rename' })
    )
    const dialog = await screen.findByTestId('rename-provider-dialog')
    const input = within(dialog).getByRole('textbox', {
      name: 'providers:renameProvider.label',
    })
    await user.clear(input)
    await user.type(input, 'Home Qwen')
    await user.click(
      within(dialog).getByRole('button', { name: 'providers:renameProvider.save' })
    )
    expect(h.updateProvider).toHaveBeenCalledWith('Qwen 3.8 500k (8081)', {
      displayName: 'Home Qwen',
    })
  })
})
