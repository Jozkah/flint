/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import '@testing-library/jest-dom'
import React from 'react'

// -----------------------------------------------------------------------------
// Hoisted shared state + mocks
// -----------------------------------------------------------------------------
const h = vi.hoisted(() => {
  const toastSuccess = vi.fn()
  const toastError = vi.fn()
  const toastInfo = vi.fn()

  const openaiProvider: any = {
    provider: 'openai',
    active: true,
    api_key: 'sk-primary',
    api_key_fallbacks: ['sk-fallback-1'],
    base_url: 'https://api.openai.com/v1',
    models: [
      { id: 'gpt-4', model: 'gpt-4', name: 'gpt-4', capabilities: ['completion'], version: '1' },
    ],
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description: 'The API key',
        controller_type: 'input',
        controller_props: { value: 'sk-primary', type: 'password' },
      },
      {
        key: 'base-url',
        title: 'Base URL',
        description: 'The base url',
        controller_type: 'input',
        controller_props: { value: 'https://api.openai.com/v1' },
      },
    ],
  }

  const llamacppProvider: any = {
    provider: 'llamacpp',
    active: true,
    models: [
      { id: 'local-model', model: 'local-model', name: 'local-model', capabilities: [], settings: { ctx_len: {} } },
    ],
    settings: [
      {
        key: 'ctx_size',
        title: 'Context Size',
        description: 'context window',
        controller_type: 'input',
        controller_props: { value: '4096' },
      },
      {
        key: 'device',
        title: 'Device',
        description: 'Device',
        controller_type: 'input',
        controller_props: { value: 'gpu0' },
      },
    ],
  }

  const providerMap: Record<string, any> = {
    openai: openaiProvider,
    llamacpp: llamacppProvider,
  }

  const updateProvider = vi.fn()
  const setProviders = vi.fn()
  const addDeletedModels = vi.fn()
  const getProviderByName = vi.fn((name: string) => providerMap[name])

  const modelProviderStore: any = {
    getProviderByName,
    setProviders,
    updateProvider,
    addDeletedModels,
  }

  const appState = {
    activeModels: [] as string[],
    setActiveModels: vi.fn(),
  }
  const useAppStateMock: any = (selector: any) => selector(appState)
  useAppStateMock.getState = () => appState

  const providersSvc = {
    getProviders: vi.fn().mockResolvedValue([]),
    updateSettings: vi.fn().mockResolvedValue(undefined),
    fetchModelsFromProvider: vi.fn().mockResolvedValue(['gpt-4', 'gpt-5']),
    fetch: vi.fn(() =>
      vi.fn().mockResolvedValue({ ok: true, status: 200, statusText: 'OK' })
    ),
  }
  const modelsSvc = {
    getActiveModels: vi.fn().mockResolvedValue([]),
    startModel: vi.fn().mockResolvedValue(undefined),
    stopModel: vi.fn().mockResolvedValue(undefined),
    stopAllModels: vi.fn().mockResolvedValue(undefined),
    checkMmprojExists: vi.fn().mockResolvedValue(false),
    // Null: the engine panel is the llamacpp page's own concern and has its
    // own test, so it renders nothing here.
    getEngineVersion: vi.fn().mockResolvedValue(null),
  }
  const dialogSvc = {
    open: vi.fn().mockResolvedValue(null),
  }
  const serviceHub = {
    providers: vi.fn(() => providersSvc),
    models: vi.fn(() => modelsSvc),
    dialog: vi.fn(() => dialogSvc),
  }

  const modelLoad = {
    setModelLoadError: vi.fn(),
  }

  const params: any = { providerName: 'openai' }

  return {
    toastSuccess,
    toastError,
    toastInfo,
    openaiProvider,
    llamacppProvider,
    providerMap,
    modelProviderStore,
    updateProvider,
    setProviders,
    getProviderByName,
    appState,
    useAppStateMock,
    serviceHub,
    providersSvc,
    modelsSvc,
    dialogSvc,
    modelLoad,
    params,
  }
})

// -----------------------------------------------------------------------------
// Module mocks
// -----------------------------------------------------------------------------
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (cfg: any) => ({ ...cfg, id: '/settings/providers/$providerName' }),
  useParams: () => h.params,
  Link: ({ children, to }: any) => <a href={to}>{children}</a>,
}))

vi.mock('sonner', () => ({
  toast: {
    success: (...a: any[]) => h.toastSuccess(...a),
    error: (...a: any[]) => h.toastError(...a),
    info: (...a: any[]) => h.toastInfo(...a),
  },
}))

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  // `describeEngineError` reads this directly; keep the interpolated detail
  // visible so a test can tell it was passed along.
  i18n: {
    t: (k: string, o?: { detail?: string }) =>
      o?.detail ? `${k}: ${o.detail}` : k,
  },
}))

vi.mock('@/containers/HeaderPage', () => ({
  default: ({ children }: any) => <div data-testid="header-page">{children}</div>,
}))

vi.mock('@/containers/SettingsMenu', () => ({
  default: () => <div data-testid="settings-menu" />,
}))

vi.mock('@/containers/Card', () => ({
  Card: ({ header, children }: any) => (
    <div data-testid="card">
      {header && <div>{header}</div>}
      {children}
    </div>
  ),
  CardItem: ({ title, description, actions }: any) => (
    <div data-testid="card-item">
      {title && <div data-testid="card-item-title">{title}</div>}
      {description && <div data-testid="card-item-desc">{description}</div>}
      {actions && <div data-testid="card-item-actions">{actions}</div>}
    </div>
  ),
}))

// Has its own switch, which the mocked Switch below would share a test id with.
vi.mock('@/containers/ProviderTlsTrust', () => ({
  ProviderTlsTrust: () => null,
}))

vi.mock('@/containers/Capabilities', () => ({
  default: ({ capabilities }: any) => (
    <div data-testid="capabilities">{(capabilities || []).join(',')}</div>
  ),
}))

vi.mock('@/containers/dynamicControllerSetting', () => ({
  DynamicControllerSetting: ({ onChange, controllerProps }: any) => (
    <button
      data-testid="dynamic-ctrl"
      onClick={() => onChange('new-value')}
    >
      {String(controllerProps?.value ?? '')}
    </button>
  ),
}))

vi.mock('@/containers/RenderMarkdown', () => ({
  RenderMarkdown: ({ content }: any) => <div data-testid="md">{content}</div>,
}))

vi.mock('@/containers/dialogs/EditModel', () => ({
  DialogEditModel: ({ modelId }: any) => <div data-testid={`edit-${modelId}`} />,
}))

vi.mock('@/containers/dialogs/ImportLlamacppModelDialog', () => ({
  ImportLlamacppModelDialog: ({ trigger }: any) => (
    <div data-testid="import-vision">{trigger}</div>
  ),
}))

vi.mock('@/containers/dialogs/ImportMlxModelDialog', () => ({
  ImportMlxModelDialog: ({ trigger }: any) => (
    <div data-testid="import-mlx">{trigger}</div>
  ),
}))

vi.mock('@/containers/ModelSetting', () => ({
  ModelSetting: () => <div data-testid="model-setting" />,
}))

vi.mock('@/containers/dialogs/DeleteModel', () => ({
  DialogDeleteModel: ({ modelId }: any) => <div data-testid={`del-${modelId}`} />,
}))

vi.mock('@/containers/FavoriteModelAction', () => ({
  FavoriteModelAction: ({ model }: any) => <div data-testid={`fav-${model.id}`} />,
}))

vi.mock('@/containers/dialogs/DeleteProvider', () => ({
  default: ({ provider }: any) => (
    <div data-testid="delete-provider">{provider?.provider ?? 'none'}</div>
  ),
}))

vi.mock('@/containers/dialogs/AddModel', () => ({
  DialogAddModel: () => <div data-testid="add-model" />,
}))

vi.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick, disabled, ...rest }: any) => (
    <button onClick={onClick} disabled={disabled} {...rest}>
      {children}
    </button>
  ),
}))

vi.mock('@/components/ui/input', () => ({
  Input: (props: any) => <input {...props} />,
}))

vi.mock('@/components/ui/switch', () => ({
  Switch: ({ checked, onCheckedChange }: any) => (
    <input
      data-testid="provider-switch"
      type="checkbox"
      checked={!!checked}
      onChange={(e) => onCheckedChange?.(e.target.checked)}
    />
  ),
}))

vi.mock('@tabler/icons-react', () => ({
  IconFolderPlus: () => <span />,
  IconInfoCircle: () => <span />,
  IconLoader: () => <span />,
  IconRefresh: () => <span />,
  IconUpload: () => <span />,
  IconTrash: () => <span />,
  IconCircle: () => <span />,
  IconCircleCheck: () => <span />,
  IconEye: () => <span />,
  IconEyeOff: () => <span />,
  IconCopy: () => <span />,
  IconCopyCheck: () => <span />,
}))

vi.mock('@/lib/utils', () => ({
  cn: (...a: any[]) => a.filter(Boolean).join(' '),
  getProviderTitle: (name: string) => `Title:${name}`,
  getModelDisplayName: (m: any) => m.name ?? m.id,
  isLocalProvider: (p: string) => p === 'llamacpp' || p === 'mlx',
  formatBytes: (n: number) => `${n} B`,
}))

vi.mock('@/constants/providers', () => ({
  AZURE_BASE_URL_PLACEHOLDER: 'https://YOUR-RESOURCE-NAME.openai.azure.com/openai/v1',
  predefinedProviders: [{ provider: 'openai' }],
}))

vi.mock('@/constants/routes', () => ({
  route: { hub: { index: '/hub' }, settings: { providers: '/settings/providers' } },
}))

vi.mock('@/hooks/useModelProvider', () => {
  const hook: any = () => h.modelProviderStore
  hook.getState = () => h.modelProviderStore
  return { useModelProvider: hook }
})

vi.mock('@/hooks/useServiceHub', () => ({
  useServiceHub: () => h.serviceHub,
}))

vi.mock('@/hooks/useModelLoad', () => ({
  useModelLoad: () => h.modelLoad,
}))

vi.mock('@/hooks/useLlamacppDevices', () => {
  const hook: any = () => ({ fetchDevices: vi.fn() })
  hook.getState = () => ({ fetchDevices: vi.fn() })
  return { useLlamacppDevices: hook }
})

vi.mock('@/hooks/useAppState', () => ({ useAppState: h.useAppStateMock }))

vi.mock('zustand/shallow', () => ({
  useShallow: (fn: any) => fn,
}))

// Import AFTER mocks
import { Route } from '../$providerName'
import { useDefaultEmbeddingModel } from '@/hooks/useDefaultEmbeddingModel'
import { useModelLibrary } from '@/hooks/useModelLibrary'
import { recordListedCapabilities, resetListedCapabilities } from '@/lib/listedCapabilities'
import { markFirstModelFetch } from '@/lib/pendingFirstModelFetch'
import { useSettingsSearch } from '@/hooks/useSettingsSearch'
import { providerSettingAnchor } from '@/lib/settingsSearch'

const renderComponent = (tab?: string) => {
  const Component = Route.component as React.ComponentType
  const view = render(<Component />)
  // The API, connection and engine settings sit on the page's second tab.
  if (tab) fireEvent.click(screen.getByRole('radio', { name: tab }))
  return view
}
const CONNECTION_TAB = 'engine:provider.connection'
const ENGINE_TAB = 'common:shell.engine'

beforeEach(() => {
  vi.clearAllMocks()
  h.params.providerName = 'openai'
  h.appState.activeModels = []
  h.openaiProvider.api_key = 'sk-primary'
  h.openaiProvider.api_key_fallbacks = ['sk-fallback-1']
  h.openaiProvider.active = true
  h.openaiProvider.models = [
    { id: 'gpt-4', model: 'gpt-4', name: 'gpt-4', capabilities: ['completion'], version: '1' },
  ]
  h.openaiProvider.settings = [
    {
      key: 'api-key',
      title: 'API Key',
      description: 'The API key',
      controller_type: 'input',
      controller_props: { value: 'sk-primary', type: 'password' },
    },
    {
      key: 'base-url',
      title: 'Base URL',
      description: 'The base url',
      controller_type: 'input',
      controller_props: { value: 'https://api.openai.com/v1' },
    },
  ]
  h.llamacppProvider.models = [
    { id: 'local-model', model: 'local-model', name: 'local-model', capabilities: [], settings: { ctx_len: {} } },
  ]
  h.providerMap.openai = h.openaiProvider
  h.providerMap.llamacpp = h.llamacppProvider

  // Reset services to default behavior
  h.providersSvc.getProviders = vi.fn().mockResolvedValue([])
  h.providersSvc.updateSettings = vi.fn().mockResolvedValue(undefined)
  h.providersSvc.fetchModelsFromProvider = vi.fn().mockResolvedValue(['gpt-4', 'gpt-5'])
  h.providersSvc.fetch = vi.fn(() =>
    vi.fn().mockResolvedValue({ ok: true, status: 200, statusText: 'OK' })
  )
  h.modelsSvc.getActiveModels = vi.fn().mockResolvedValue([])
  h.modelsSvc.startModel = vi.fn().mockResolvedValue(undefined)
  h.modelsSvc.stopModel = vi.fn().mockResolvedValue(undefined)
  h.modelsSvc.stopAllModels = vi.fn().mockResolvedValue(undefined)
  h.modelsSvc.checkMmprojExists = vi.fn().mockResolvedValue(false)
  h.dialogSvc.open = vi.fn().mockResolvedValue(null)
})

describe('ProviderDetail route', () => {
  describe('Route config', () => {
    it('validateSearch stringifies the step param', () => {
      const r = (Route as any).validateSearch({ step: 42 })
      expect(r.step).toBe('42')
    })

    it('validateSearch handles missing search', () => {
      const r = (Route as any).validateSearch({})
      expect(r).toEqual({})
      expect('step' in r).toBe(false)
    })
  })

  describe('Rendering', () => {
    it('renders the openai provider title and models (settings card is hidden for predefined)', () => {
      renderComponent()
      expect(screen.getByTestId('header-page')).toBeInTheDocument()
      expect(screen.getByText('Title:openai')).toBeInTheDocument()
      expect(screen.queryByTestId('delete-provider')).not.toBeInTheDocument()
      expect(screen.getByTestId('edit-gpt-4')).toBeInTheDocument()
      expect(screen.getByTestId('del-gpt-4')).toBeInTheDocument()
      expect(screen.getByTestId('add-model')).toBeInTheDocument()
    })

    it('hides favorite action for predefined provider with no api key', () => {
      h.openaiProvider.api_key = ''
      h.openaiProvider.api_key_fallbacks = []
      renderComponent()
      expect(screen.queryByTestId('fav-gpt-4')).not.toBeInTheDocument()
    })

    it('shows favorite action for predefined provider with api key', () => {
      renderComponent()
      expect(screen.getByTestId('fav-gpt-4')).toBeInTheDocument()
    })

    it('renders no-models placeholder when provider has empty models', () => {
      h.openaiProvider.models = []
      renderComponent()
      expect(screen.getByText('providers:noModelFound')).toBeInTheDocument()
    })

    it('keeps the model row responsive: container query, no forced min width', () => {
      h.openaiProvider.models = [
        {
          id: 'm-1',
          model: 'm-1',
          name: 'm-1',
          capabilities: ['completion'],
          version: '1',
        },
      ] as never
      renderComponent()
      const row = screen.getByTestId('model-row-m-1')
      // The two-line card layout kicks in from the table's own width, and
      // the table never forces a horizontal scrollbar.
      expect(row.className).toMatch(/@max-\[560px\]:flex/)
      expect(row.className).toMatch(/@max-\[560px\]:flex-wrap/)
      const tbox = row.closest('[data-slot="tbox"]') as HTMLElement
      expect(tbox.className).toContain('@container')
      expect(tbox.className).not.toMatch(/min-w-\[/)
    })

    it('keeps one grid cell per column when a model has no capabilities', () => {
      // Without a cell for the capability icons every later column slid one
      // place left: the status pill landed in the narrow context column and
      // "Available" was cut off beside the Start button.
      h.openaiProvider.models = [
        { id: 'plain', model: 'plain', name: 'plain', capabilities: [], version: '1' },
        {
          id: 'smart',
          model: 'smart',
          name: 'smart',
          capabilities: ['completion', 'tools'],
          version: '1',
        },
      ] as never
      renderComponent()
      const plain = screen.getByTestId('model-row-plain')
      const smart = screen.getByTestId('model-row-smart')
      expect(plain.children.length).toBe(smart.children.length)
      // mark, name, capabilities (an empty cell, not a missing one)
      expect(plain.children[2]).toHaveAttribute('data-testid', 'model-capabilities-cell')
      expect(plain.children[2].children.length).toBe(0)
      expect(smart.children[2].children.length).toBe(1)
      expect(plain.children[2].className).toMatch(/@max-\[560px\]:empty:hidden/)
    })

    it('keeps the local row seven cells wide with no capabilities, status in its own cell', () => {
      h.params.providerName = 'llamacpp'
      h.llamacppProvider.models = [
        { id: 'bare', model: 'bare', name: 'bare', capabilities: [], version: '1' },
      ] as never
      renderComponent()
      const row = screen.getByTestId('model-row-bare')
      // The line-break span is display:none in the table, so it holds no column.
      const cells = [...row.children].filter((c) => !c.className.includes('hidden h-0'))
      // mark, name, capabilities, size, context, status, actions
      expect(cells.length).toBe(7)
      expect(cells[2]).toHaveAttribute('data-testid', 'model-capabilities-cell')
      expect(cells[2].className).toMatch(/@max-\[880px\]:empty:hidden/)
      expect(cells[5].querySelector('[data-testid^="model-status-"]')).not.toBeNull()
      // C099: at 520px the pill was cut mid-word ("Available · not loade").
      const pill = cells[5].querySelector('[data-testid^="model-status-"]')!
      expect(pill.className).toMatch(/max-w-full/)
      expect(pill.querySelector('.truncate')).not.toBeNull()
    })

    it('shows the quant as a chip and cuts the file name in the middle', () => {
      h.params.providerName = 'llamacpp'
      const id = 'Qwen3.6-27B-Fable-Fus-711-UnHeretic-NM-Extra-Long-Name-IQ4_XS'
      h.llamacppProvider.models = [
        { id, model: id, name: id, capabilities: [], version: '1' },
      ] as never
      renderComponent()
      const row = screen.getByTestId(`model-row-${id}`)
      expect(row.querySelector('[data-testid="model-quant-chip"]')).toHaveTextContent(
        'IQ4_XS'
      )
      const line = row.querySelector('[data-testid="model-secondary-line"]')!
      // full name for readers, then the head (CSS ellipsis) and the tail
      // that always stays, drawn from attributes
      expect(line.children.length).toBe(3)
      expect(line.children[2]!.getAttribute('data-text')!.endsWith('IQ4_XS')).toBe(true)
      expect(line.textContent!.endsWith('IQ4_XS')).toBe(true)
      expect(line).toHaveAttribute('title', expect.stringContaining(id))
    })

    describe('long remote model lists', () => {
      const many = (n: number) =>
        Array.from({ length: n }, (_, i) => ({
          id: `model-${i}`,
          model: `model-${i}`,
          name: `model-${i}`,
          capabilities: ['completion'],
          version: '1',
        }))

      it('shows no filter box for a short list', () => {
        renderComponent()
        expect(screen.queryByRole('textbox', { name: /filterModels/ })).toBeNull()
      })

      it('shows every model of a list too short to page (13 to 20)', () => {
        h.openaiProvider.models = many(19)
        renderComponent()
        expect(screen.getAllByTestId(/^edit-model-/)).toHaveLength(19)
        expect(screen.queryByText('providers:showMoreModels')).toBeNull()
      })

      it('pages a long list and filters it by name', () => {
        h.openaiProvider.models = many(120)
        renderComponent()
        expect(screen.getAllByTestId(/^edit-model-/)).toHaveLength(12)
        fireEvent.click(screen.getByText('providers:showMoreModels'))
        expect(screen.getAllByTestId(/^edit-model-/)).toHaveLength(24)
        fireEvent.change(screen.getByRole('textbox', { name: /filterModels/ }), {
          target: { value: 'model-11' },
        })
        // model-11, model-110 .. model-119
        expect(screen.getAllByTestId(/^edit-model-/)).toHaveLength(11)
      })

      it('says nothing matches, rather than "0 of 0", when the filter finds none', () => {
        h.openaiProvider.models = many(120)
        renderComponent()
        fireEvent.change(screen.getByRole('textbox', { name: /filterModels/ }), {
          target: { value: 'zzz-nothing' },
        })
        expect(screen.queryAllByTestId(/^edit-model-/)).toHaveLength(0)
        expect(screen.getByTestId('models-no-match')).toHaveTextContent(
          'providers:noModelsMatch'
        )
        expect(screen.queryByText(/providers:modelsShown/)).toBeNull()
      })
    })

    describe('long local model lists', () => {
      const local = (family: string, n: number) =>
        Array.from({ length: n }, (_, i) => ({
          id: `${family}-${i}`,
          model: `${family}-${i}`,
          name: `${family}-${i}`,
          capabilities: ['completion'],
          version: '1',
        }))

      beforeEach(() => {
        useModelLibrary.setState({
          folders: [],
          filterQuery: {},
          expandedGroups: {},
        })
        h.params.providerName = 'llamacpp'
        h.llamacppProvider.models = [...local('qwen', 13), ...local('llama', 12)]
      })

      it('groups 25 models by family, collapsed, and opens one on click', () => {
        renderComponent()
        expect(screen.queryAllByTestId(/^edit-(qwen|llama)-/)).toHaveLength(0)
        expect(screen.getByText('qwen')).toBeInTheDocument()
        expect(screen.getByText('llama')).toBeInTheDocument()
        fireEvent.click(screen.getByText('llama'))
        expect(screen.getAllByTestId(/^edit-(qwen|llama)-/)).toHaveLength(12)
      })

      it('filters the local list and keeps the query across a remount', () => {
        const first = renderComponent()
        fireEvent.change(screen.getByRole('textbox', { name: /filterModels/ }), {
          target: { value: 'qwen-1' },
        })
        // qwen-1, qwen-10, qwen-11, qwen-12 (a query opens every group)
        expect(screen.getAllByTestId(/^edit-(qwen|llama)-/)).toHaveLength(4)
        first.unmount()
        renderComponent()
        expect(
          screen.getByRole('textbox', { name: /filterModels/ })
        ).toHaveValue('qwen-1')
      })
    })

    // janhq/jan#9821: once set, the default could only be moved to another
    // model, and with one embedding model installed it could not go at all.
    describe('default embedding model', () => {
      const chosen = () =>
        useDefaultEmbeddingModel.getState().getDefault('llamacpp')
      const mark = () =>
        screen.getByRole('button', { name: /providers:embeddingModel/ })

      beforeEach(() => {
        useDefaultEmbeddingModel.setState({ defaultByProvider: {} })
        h.params.providerName = 'llamacpp'
        h.llamacppProvider.models = [
          { id: 'embed-1', model: 'embed-1', name: 'embed-1', capabilities: [], embedding: true },
        ]
      })

      it('takes the only installed one until the user says otherwise', () => {
        renderComponent()
        expect(chosen()).toBe('embed-1')
        expect(mark()).toHaveAttribute('aria-pressed', 'true')
      })

      it('is cleared by a second click, stays cleared, and can be set again', () => {
        const first = renderComponent()
        fireEvent.click(mark())
        expect(chosen()).toBeFalsy()
        expect(mark()).toHaveAttribute('aria-pressed', 'false')

        first.unmount()
        renderComponent()
        expect(chosen()).toBeFalsy()
        expect(mark()).toHaveAttribute('aria-pressed', 'false')

        fireEvent.click(mark())
        expect(chosen()).toBe('embed-1')
      })
    })

    it('renders essentially empty tree for an unknown provider', () => {
      h.params.providerName = 'does-not-exist'
      renderComponent(CONNECTION_TAB)
      expect(screen.getByText('Title:does-not-exist')).toBeInTheDocument()
      // delete-provider renders "none" when provider is undefined
      expect(screen.getByTestId('delete-provider')).toHaveTextContent('none')
      // No edit-* / add-model for unknown provider
      expect(screen.queryByTestId('add-model')).not.toBeInTheDocument()
    })

    it('renders llamacpp-specific UI: import button', () => {
      h.params.providerName = 'llamacpp'
      renderComponent()
      expect(screen.getByTestId('import-vision')).toBeInTheDocument()
    })

    // The engine belongs to llamacpp alone: a remote provider runs no engine
    // of ours, so the panel must not follow the page.
    it('asks for the engine version only on the llamacpp page', async () => {
      const asked = h.serviceHub.models().getEngineVersion
      asked.mockClear()
      renderComponent()
      expect(asked).not.toHaveBeenCalled()

      h.params.providerName = 'llamacpp'
      renderComponent(ENGINE_TAB)
      await waitFor(() => expect(asked).toHaveBeenCalled())
    })
  })

  describe('Provider active toggle', () => {
    it('flipping the switch calls updateProvider with active=false', () => {
      renderComponent()
      const sw = screen.getByTestId('provider-switch') as HTMLInputElement
      expect(sw.checked).toBe(true)
      fireEvent.click(sw)
      expect(h.updateProvider).toHaveBeenCalledWith('openai', { active: false })
    })
  })

  describe('API key management', () => {
    it('seeds the primary key input from api_key', () => {
      renderComponent(CONNECTION_TAB)
      const primary = screen.getByPlaceholderText('providers:apiKeys.primaryPlaceholder') as HTMLInputElement
      expect(primary.value).toBe('sk-primary')
    })

    it('commits a changed primary key on blur', () => {
      renderComponent(CONNECTION_TAB)
      const primary = screen.getByPlaceholderText('providers:apiKeys.primaryPlaceholder')
      fireEvent.change(primary, { target: { value: 'sk-new' } })
      fireEvent.blur(primary)
      expect(h.updateProvider).toHaveBeenCalledWith(
        'openai',
        expect.objectContaining({ api_key: 'sk-new', api_key_fallbacks: ['sk-fallback-1'] })
      )
    })

    it('does nothing on blur when unchanged', () => {
      renderComponent(CONNECTION_TAB)
      const primary = screen.getByPlaceholderText('providers:apiKeys.primaryPlaceholder')
      fireEvent.blur(primary)
      // updateProvider should not have been called from commit
      expect(h.updateProvider).not.toHaveBeenCalled()
    })

    it('shows the Azure api-version field and saves it into the provider settings', () => {
      h.params.providerName = 'azure'
      h.providerMap.azure = {
        ...h.openaiProvider,
        provider: 'azure',
        settings: [
          {
            key: 'api-version',
            title: 'API version',
            description: '',
            controller_type: 'input',
            controller_props: { value: '' },
          },
        ],
      }
      renderComponent(CONNECTION_TAB)
      const field = screen.getByTestId('azure-api-version') as HTMLInputElement
      fireEvent.change(field, { target: { value: '2024-10-21' } })
      fireEvent.blur(field)
      expect(h.providersSvc.updateSettings).toHaveBeenCalledWith(
        'azure',
        [expect.objectContaining({ key: 'api-version', controller_props: { value: '2024-10-21' } })]
      )
      expect(h.updateProvider).toHaveBeenCalledWith(
        'azure',
        expect.objectContaining({
          settings: [expect.objectContaining({ key: 'api-version' })],
        })
      )
      delete h.providerMap.azure
    })

    it('renders Azure api-version as one control that follows the stored value', () => {
      h.params.providerName = 'azure'
      h.providerMap.azure = {
        ...h.openaiProvider,
        provider: 'azure',
        settings: [
          {
            key: 'api-version',
            title: 'Azure API version row',
            description: '',
            controller_type: 'input',
            controller_props: { value: '2024-10-21' },
          },
        ],
      }
      const view = renderComponent(CONNECTION_TAB)
      expect(screen.queryByText('Azure API version row')).not.toBeInTheDocument()
      expect(screen.getAllByDisplayValue('2024-10-21')).toHaveLength(1)
      // The stored value changes elsewhere: the draft follows it.
      h.providerMap.azure = {
        ...h.providerMap.azure,
        settings: [
          {
            ...h.providerMap.azure.settings[0],
            controller_props: { value: '2025-01-01' },
          },
        ],
      }
      const Component = Route.component as React.ComponentType
      view.rerender(<Component />)
      expect(
        (screen.getByTestId('azure-api-version') as HTMLInputElement).value
      ).toBe('2025-01-01')
      delete h.providerMap.azure
    })

    it('toggles advanced mode and reveals key rows + add button', () => {
      renderComponent(CONNECTION_TAB)
      fireEvent.click(screen.getByText('providers:apiKeys.advanced'))
      expect(screen.getByText('providers:apiKeys.test')).toBeInTheDocument()
      expect(screen.getByText(/providers:apiKeys.addKey/)).toBeInTheDocument()
      // hide advanced
      fireEvent.click(screen.getByText('providers:apiKeys.hideAdvanced'))
      expect(screen.queryByText('providers:apiKeys.test')).not.toBeInTheDocument()
    })

    it('adds and removes key lines in advanced mode', () => {
      renderComponent(CONNECTION_TAB)
      fireEvent.click(screen.getByText('providers:apiKeys.advanced'))
      // current rows: primary + 1 fallback = 2 rows
      const initialPwInputs = document.querySelectorAll('input[type="password"]').length
      expect(initialPwInputs).toBe(2)
      fireEvent.click(screen.getByText(/providers:apiKeys.addKey/))
      expect(document.querySelectorAll('input[type="password"]').length).toBe(3)
      // Removal buttons are "-" for non-first rows
      const removeButtons = Array.from(document.querySelectorAll('button')).filter(
        (b) => b.textContent === '-'
      )
      expect(removeButtons.length).toBeGreaterThan(0)
      fireEvent.click(removeButtons[0])
      expect(document.querySelectorAll('input[type="password"]').length).toBe(2)
    })

    it('runs handleTestApiKeys and shows OK status', async () => {
      renderComponent(CONNECTION_TAB)
      fireEvent.click(screen.getByText('providers:apiKeys.advanced'))
      await act(async () => {
        fireEvent.click(screen.getByText('providers:apiKeys.test'))
      })
      await waitFor(() => {
        expect(screen.getAllByText('OK').length).toBeGreaterThan(0)
      })
    })

    it('handleTestApiKeys shows error toast when base_url missing', async () => {
      h.openaiProvider.base_url = ''
      renderComponent(CONNECTION_TAB)
      fireEvent.click(screen.getByText('providers:apiKeys.advanced'))
      await act(async () => {
        fireEvent.click(screen.getByText('providers:apiKeys.test'))
      })
      expect(h.toastError).toHaveBeenCalled()
      // restore
      h.openaiProvider.base_url = 'https://api.openai.com/v1'
    })

    it('handleTestApiKeys shows error toast when no keys are filled', async () => {
      h.openaiProvider.api_key = ''
      h.openaiProvider.api_key_fallbacks = []
      renderComponent(CONNECTION_TAB)
      fireEvent.click(screen.getByText('providers:apiKeys.advanced'))
      await act(async () => {
        fireEvent.click(screen.getByText('providers:apiKeys.test'))
      })
      expect(h.toastError).toHaveBeenCalled()
    })

    it('maps unauthorized/forbidden/rate_limited/network_error correctly', async () => {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 401, statusText: 'Unauthorized' })
        .mockResolvedValueOnce({ ok: false, status: 403, statusText: 'Forbidden' })
      h.providersSvc.fetch = vi.fn(() => fetchImpl)
      renderComponent(CONNECTION_TAB)
      fireEvent.click(screen.getByText('providers:apiKeys.advanced'))
      await act(async () => {
        fireEvent.click(screen.getByText('providers:apiKeys.test'))
      })
      await waitFor(() => {
        expect(screen.getByText(/Invalid \/ revoked key/)).toBeInTheDocument()
      })
      expect(screen.getByText(/Forbidden \(403\)/)).toBeInTheDocument()
    })
  })

  describe('Refresh models', () => {
    it('fetches the model list once, unasked, for a provider just created', async () => {
      h.providersSvc.fetchModelsFromProvider = vi
        .fn()
        .mockResolvedValue(['gpt-4', 'gpt-5'])
      markFirstModelFetch('openai')
      renderComponent()
      await waitFor(() => {
        expect(h.providersSvc.fetchModelsFromProvider).toHaveBeenCalledTimes(1)
      })
      await waitFor(() => {
        expect(h.updateProvider).toHaveBeenCalled()
      })
    })

    it('does not fetch on a plain visit to a provider page', async () => {
      renderComponent()
      await act(async () => {})
      expect(h.providersSvc.fetchModelsFromProvider).not.toHaveBeenCalled()
    })

    it('refreshing adds newly fetched models and toasts success', async () => {
      h.providersSvc.fetch = vi.fn(() =>
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              data: [
                { id: 'gpt-4', created: 1 },
                { id: 'gpt-5', created: 2 },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        )
      )
      renderComponent()
      const addModel = screen.getByTestId('add-model')
      const refreshBtn = addModel.parentElement?.querySelector('button') as HTMLButtonElement
      expect(refreshBtn).toBeTruthy()
      await act(async () => {
        fireEvent.click(refreshBtn)
      })
      await waitFor(() => {
        expect(h.toastSuccess).toHaveBeenCalled()
      })
      expect(h.updateProvider).toHaveBeenCalledWith(
        'openai',
        expect.objectContaining({
          models: expect.arrayContaining([
            expect.objectContaining({ id: 'gpt-5' }),
          ]),
        })
      )
    })

    it('refreshing drops saved models the server no longer lists', async () => {
      // A base URL pointed at another server: its list replaces the old one.
      h.providersSvc.fetchModelsFromProvider = vi
        .fn()
        .mockResolvedValue(['other-server-model'])
      renderComponent()
      const addModel = screen.getByTestId('add-model')
      const refreshBtn = addModel.parentElement?.querySelector('button') as HTMLButtonElement
      await act(async () => {
        fireEvent.click(refreshBtn)
      })
      await waitFor(() => {
        expect(h.updateProvider).toHaveBeenCalled()
      })
      const saved = h.updateProvider.mock.calls.at(-1)?.[1].models as {
        id: string
      }[]
      expect(saved.map((m) => m.id)).toEqual(['other-server-model'])
    })

    it('refreshing teaches a saved model the efforts the server names', async () => {
      const levels = ['none', 'low', 'high']
      recordListedCapabilities(h.openaiProvider.base_url, {
        data: [{ id: 'gpt-4', reasoning_effort_levels: levels }],
      })
      h.providersSvc.fetchModelsFromProvider = vi.fn().mockResolvedValue(['gpt-4'])
      renderComponent()
      const addModel = screen.getByTestId('add-model')
      const refreshBtn = addModel.parentElement?.querySelector('button') as HTMLButtonElement
      await act(async () => {
        fireEvent.click(refreshBtn)
      })
      await waitFor(() => expect(h.updateProvider).toHaveBeenCalled())
      expect(h.updateProvider.mock.calls.at(-1)?.[1].models).toEqual([
        expect.objectContaining({ id: 'gpt-4', reasoningEfforts: ['low', 'high'] }),
      ])
      resetListedCapabilities()
    })

    it('refresh errors out when provider lacks api keys', async () => {
      h.openaiProvider.api_key = ''
      h.openaiProvider.api_key_fallbacks = []
      renderComponent()
      const addModel = screen.getByTestId('add-model')
      const refreshBtn = addModel.parentElement?.querySelector('button') as HTMLButtonElement
      await act(async () => {
        fireEvent.click(refreshBtn)
      })
      expect(h.toastError).toHaveBeenCalled()
    })

    it('refresh shows "no new models" toast when all models already exist', async () => {
      h.providersSvc.fetchModelsFromProvider = vi.fn().mockResolvedValue(['gpt-4'])
      renderComponent()
      const addModel = screen.getByTestId('add-model')
      const refreshBtn = addModel.parentElement?.querySelector('button') as HTMLButtonElement
      await act(async () => {
        fireEvent.click(refreshBtn)
      })
      await waitFor(() => {
        expect(h.toastSuccess).toHaveBeenCalledWith(
          'providers:models',
          expect.objectContaining({ description: 'providers:noNewModels' })
        )
      })
    })

    it('refresh toasts error on fetch failure', async () => {
      // Refresh now asks the provider itself for its model list; there is
      // no catalogue fetch behind it any more.
      h.providersSvc.fetchModelsFromProvider = vi
        .fn()
        .mockRejectedValue(new Error('nope'))
      renderComponent()
      const addModel = screen.getByTestId('add-model')
      const refreshBtn = addModel.parentElement?.querySelector('button') as HTMLButtonElement
      await act(async () => {
        fireEvent.click(refreshBtn)
      })
      await waitFor(() => {
        expect(h.toastError).toHaveBeenCalled()
      })
    })
  })

  describe('Model start/stop (llamacpp)', () => {
    beforeEach(() => {
      h.params.providerName = 'llamacpp'
    })

    it('renders Start button and triggers startModel', async () => {
      renderComponent()
      const start = screen.getByText('providers:start')
      await act(async () => {
        fireEvent.click(start)
      })
      await waitFor(() => {
        expect(h.modelsSvc.startModel).toHaveBeenCalled()
      })
    })

    it('renders Stop button when model is active, triggers stopModel', async () => {
      h.appState.activeModels = ['local-model']
      renderComponent()
      const stop = screen.getByText('providers:stop')
      await act(async () => {
        fireEvent.click(stop)
      })
      await waitFor(() => {
        expect(h.modelsSvc.stopModel).toHaveBeenCalledWith('local-model', 'llamacpp')
      })
    })

    it('says why the engine refused a model instead of only that it did', async () => {
      // What a damaged GGUF produces: a generic message, with the engine's own
      // words in `details`. The chat path shows both; this page showed neither.
      h.modelsSvc.startModel = vi.fn().mockRejectedValue({
        code: 'MODEL_LOAD_FAILED',
        message: 'The model could not be loaded.',
        details: 'gguf_init_from_reader: failed to read header',
      })
      renderComponent()
      await act(async () => {
        fireEvent.click(screen.getByText('providers:start'))
      })
      await waitFor(() => {
        expect(h.toastError).toHaveBeenCalled()
      })
      const [, options] = h.toastError.mock.calls[0]
      expect(options.description).toContain('model-errors:engine.MODEL_LOAD_FAILED')
      expect(options.description).toContain('failed to read header')
      expect(h.modelLoad.setModelLoadError).toHaveBeenCalledWith(
        expect.stringContaining('failed to read header')
      )
    })

    it('captures error via setModelLoadError when startModel rejects', async () => {
      h.modelsSvc.startModel = vi.fn().mockRejectedValue({ message: 'boom' })
      renderComponent()
      await act(async () => {
        fireEvent.click(screen.getByText('providers:start'))
      })
      await waitFor(() => {
        expect(h.modelLoad.setModelLoadError).toHaveBeenCalled()
      })
    })
  })

  describe('Dynamic setting changes', () => {
    const setupCustomProvider = () => {
      const custom: any = {
        provider: 'custom-llm',
        active: true,
        api_key: 'sk-x',
        base_url: 'https://example.com/v1',
        models: [],
        settings: [
          {
            key: 'api-key',
            title: 'API Key',
            description: 'd',
            controller_type: 'input',
            controller_props: { value: 'sk-x', type: 'password' },
          },
          {
            key: 'base-url',
            title: 'Base URL',
            description: 'd',
            controller_type: 'input',
            controller_props: { value: 'https://example.com/v1' },
          },
        ],
      }
      h.providerMap['custom-llm'] = custom
      h.params.providerName = 'custom-llm'
    }

    it('labels a LAN endpoint as on your network, not remote (T7-115)', () => {
      setupCustomProvider()
      h.providerMap['custom-llm'].base_url = 'http://192.168.1.20:8559/v1'
      renderComponent()
      expect(screen.getByTestId('provider-reach-note').textContent).toBe(
        'engine:provider.networkNote'
      )
    })

    it('labels a hosted endpoint as remote', () => {
      setupCustomProvider()
      renderComponent()
      expect(screen.getByTestId('provider-reach-note').textContent).toBe(
        'engine:provider.remoteNote'
      )
    })

    it('for a non-predefined provider, only the base-url dynamic control renders (api-key input is hidden)', () => {
      setupCustomProvider()
      renderComponent(CONNECTION_TAB)
      expect(screen.getAllByTestId('dynamic-ctrl')).toHaveLength(1)
    })

    it('changing the base-url setting propagates to base_url and calls updateSettings', () => {
      setupCustomProvider()
      renderComponent(CONNECTION_TAB)
      const dyn = screen.getByTestId('dynamic-ctrl')
      fireEvent.click(dyn)
      expect(h.providersSvc.updateSettings).toHaveBeenCalled()
      expect(h.updateProvider).toHaveBeenCalledWith(
        'custom-llm',
        expect.objectContaining({ base_url: 'new-value' })
      )
    })

    it('shows the engine settings localized, with an info tip and the per-model link', () => {
      h.params.providerName = 'llamacpp'
      renderComponent(ENGINE_TAB)
      // The test translator echoes keys: the title came from engineSettings.
      expect(screen.getByText('engineSettings:ctx_size.title')).toBeInTheDocument()
      expect(screen.getByTestId('engine-setting-info-ctx_size')).toHaveAttribute(
        'aria-label',
        'engineSettings:_ui.moreInfo'
      )
      expect(
        screen.getByText('engineSettings:_ui.perModelSettings').closest('a')
      ).toHaveAttribute('href', '/settings/providers')
    })

    it('for llamacpp, a setting change stops only its models, once typing pauses', async () => {
      vi.useFakeTimers()
      try {
        h.params.providerName = 'llamacpp'
        h.modelsSvc.getActiveModels = vi.fn().mockResolvedValue(['local-model'])
        renderComponent(ENGINE_TAB)
        const dyns = screen.getAllByTestId('dynamic-ctrl')
        await act(async () => {
          fireEvent.click(dyns[0])
          fireEvent.click(dyns[0])
        })
        expect(h.modelsSvc.stopModel).not.toHaveBeenCalled()
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000)
        })
        expect(h.modelsSvc.getActiveModels).toHaveBeenCalledWith('llamacpp')
        expect(h.modelsSvc.stopModel).toHaveBeenCalledTimes(1)
        expect(h.modelsSvc.stopModel).toHaveBeenCalledWith('local-model', 'llamacpp')
        expect(h.modelsSvc.stopAllModels).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    // Typing a remote provider's base URL used to unload every local model,
    // killing generations in flight.
    it('for a remote provider, a setting change leaves local models alone', async () => {
      vi.useFakeTimers()
      try {
        setupCustomProvider()
        renderComponent(CONNECTION_TAB)
        await act(async () => {
          fireEvent.click(screen.getByTestId('dynamic-ctrl'))
          await vi.advanceTimersByTimeAsync(1000)
        })
        expect(h.modelsSvc.stopModel).not.toHaveBeenCalled()
        expect(h.modelsSvc.stopAllModels).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('Tabs', () => {
    it('keeps the engine settings off the Models tab, basics open and the rest folded', () => {
      h.params.providerName = 'llamacpp'
      renderComponent()
      expect(screen.queryByTestId('dynamic-ctrl')).toBeNull()
      fireEvent.click(screen.getByRole('radio', { name: ENGINE_TAB }))
      // Context size is a basic; the device row sits in the folded Performance group.
      expect(screen.getAllByTestId('dynamic-ctrl')).toHaveLength(1)
      fireEvent.click(screen.getByTestId('engine-group-toggle-performance'))
      expect(screen.getAllByTestId('dynamic-ctrl')).toHaveLength(2)
    })

    it('opens the tab and the folded group that hold a search target', () => {
      h.params.providerName = 'llamacpp'
      useSettingsSearch.setState({
        pendingTarget: providerSettingAnchor('llamacpp', 'device'),
      })
      try {
        renderComponent()
        expect(screen.getAllByTestId('dynamic-ctrl')).toHaveLength(2)
      } finally {
        useSettingsSearch.setState({ pendingTarget: null })
      }
    })

    it('puts the API card and the danger zone on the Connection tab', () => {
      h.params.providerName = 'does-not-exist'
      renderComponent()
      expect(screen.queryByTestId('delete-provider')).toBeNull()
      fireEvent.click(screen.getByRole('radio', { name: CONNECTION_TAB }))
      expect(screen.getByTestId('delete-provider')).toBeInTheDocument()
    })
  })
})


// janhq/jan#8374. When the configured data folder could not be used this run,
// the local model list says so instead of looking empty.
describe('local model list when the data folder was unavailable', () => {
  const withUnavailable = (path: string | undefined) => {
    ;(h.serviceHub as any).app = vi.fn(() => ({
      getUnavailableJanDataFolder: vi.fn().mockResolvedValue(path),
    }))
  }

  it('explains the fallback on the llama.cpp page', async () => {
    withUnavailable('D:\JanData')
    h.params.providerName = 'llamacpp'
    renderComponent()
    await waitFor(() =>
      expect(screen.getByTestId('data-folder-unavailable-notice')).toBeInTheDocument()
    )
    delete (h.serviceHub as any).app
    h.params.providerName = 'openai'
  })

  it('says nothing when the configured folder was used', async () => {
    withUnavailable(undefined)
    h.params.providerName = 'llamacpp'
    renderComponent()
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByTestId('data-folder-unavailable-notice')).toBeNull()
    delete (h.serviceHub as any).app
    h.params.providerName = 'openai'
  })

  it('says nothing on a remote provider, whose models do not live there', async () => {
    withUnavailable('D:\JanData')
    h.params.providerName = 'openai'
    renderComponent()
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByTestId('data-folder-unavailable-notice')).toBeNull()
    delete (h.serviceHub as any).app
  })
})
