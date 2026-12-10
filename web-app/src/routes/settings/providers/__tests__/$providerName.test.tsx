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
    // The page selects over these to decide whether the engine is busy, so
    // the mock has to carry the real store's shape.
    currentStreamThreadId: undefined as string | undefined,
    abortControllers: {} as Record<string, unknown>,
    busyThreads: {} as Record<string, boolean>,
    loadingModels: {} as Record<string, boolean>,
    streamingContents: {} as Record<string, unknown>,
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
  const search: any = {}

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
    search,
  }
})

// -----------------------------------------------------------------------------
// Module mocks
// -----------------------------------------------------------------------------
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (cfg: any) => ({
    ...cfg,
    id: '/settings/providers/$providerName',
    // The page reads ?diagnose to preselect a device in the hardware check.
    useSearch: () => h.search ?? {},
  }),
  useParams: () => h.params,
  Link: ({ children, to, params }: any) => (
    <a
      href={Object.entries(params ?? {}).reduce(
        (path: string, [k, v]) => path.replace(`$${k}`, String(v)),
        to
      )}
    >
      {children}
    </a>
  ),
}))

vi.mock('sonner', () => ({
  toast: {
    success: (...a: any[]) => h.toastSuccess(...a),
    error: (...a: any[]) => h.toastError(...a),
    info: (...a: any[]) => h.toastInfo(...a),
  },
}))

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) =>
      o?.extension ? `${k}:${String(o.extension)}` : k,
  }),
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
  // Used by the llama.cpp panels this page renders; the diagnostics status
  // table reads these at module scope, so a missing one fails on import.
  IconCpu: () => <span />,
  IconExternalLink: () => <span />,
  IconStethoscope: () => <span />,
  IconChevronDown: () => <span />,
  IconLoader2: () => <span />,
  IconCheck: () => <span />,
  IconX: () => <span />,
  IconCircleDashed: () => <span />,
  IconHelpCircle: () => <span />,
  IconAlertTriangle: () => <span />,
}))

vi.mock('@/lib/utils', () => ({
  cn: (...a: any[]) => a.filter(Boolean).join(' '),
  getProviderTitle: (p: any) =>
    typeof p === 'string' ? `Title:${p}` : p.display_name || `Title:${p.provider}`,
  getModelDisplayName: (m: any) => m.name ?? m.id,
  basenameNoExt: (p: string) => p.split('/').pop() ?? p,
  isLocalProvider: (p: string) => p === 'llamacpp' || p === 'mlx',
  formatMegaBytes: (n: number) => `${n} MB`,
}))

vi.mock('@/constants/providers', () => ({
  predefinedProviders: [{ provider: 'openai' }],
}))

vi.mock('@/constants/routes', () => ({
  route: {
    hub: { index: '/hub' },
    settings: { extension: '/settings/extensions/$extensionId' },
  },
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

const renderComponent = () => {
  const Component = Route.component as React.ComponentType
  return render(<Component />)
}

beforeEach(() => {
  vi.clearAllMocks()
  h.params.providerName = 'openai'
  h.appState.activeModels = []
  h.openaiProvider.api_key = 'sk-primary'
  h.openaiProvider.api_key_fallbacks = ['sk-fallback-1']
  h.openaiProvider.custom_header = undefined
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

    it('validateSearch leaves a missing step out instead of the string "undefined"', () => {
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

    it('renders essentially empty tree for an unknown provider', () => {
      h.params.providerName = 'does-not-exist'
      renderComponent()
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
      renderComponent()
      await waitFor(() => expect(asked).toHaveBeenCalled())
    })
  })

  describe('Extension-owned provider', () => {
    const setupExtensionProvider = () => {
      h.providerMap['acme.llm/local'] = {
        provider: 'acme.llm/local',
        display_name: 'Acme Local',
        active: true,
        base_url: 'http://127.0.0.1:11999/v1',
        api_key: 'sk-ext',
        settings: [],
        models: [
          { id: 'm1', name: 'm1', capabilities: ['completion'] },
        ],
        source: { extensionId: 'acme.llm', extensionName: 'Acme LLM' },
      }
      h.params.providerName = 'acme.llm/local'
    }

    it('is titled with its display name, not the raw id', () => {
      setupExtensionProvider()
      renderComponent()
      expect(
        screen.getByRole('heading', { level: 1, name: 'Acme Local' })
      ).toBeInTheDocument()
      expect(screen.queryByText('Title:acme.llm/local')).not.toBeInTheDocument()
    })

    it('links to the settings page of the extension that provides it', () => {
      setupExtensionProvider()
      renderComponent()
      expect(
        screen.getByText('providers:extensionManaged:Acme LLM')
      ).toBeInTheDocument()
      expect(
        screen.getByText('providers:openExtensionSettings').closest('a')
      ).toHaveAttribute('href', '/settings/extensions/acme.llm')
    })

    it('offers no delete, API key, refresh, add or per-model delete controls', () => {
      setupExtensionProvider()
      renderComponent()
      expect(screen.queryByTestId('delete-provider')).not.toBeInTheDocument()
      expect(screen.queryByText('providers:apiKeys.title')).not.toBeInTheDocument()
      expect(screen.queryByTestId('dynamic-ctrl')).not.toBeInTheDocument()
      expect(screen.queryByTestId('add-model')).not.toBeInTheDocument()
      expect(screen.queryByTestId('del-m1')).not.toBeInTheDocument()
      expect(screen.queryByText('providers:limitedSupport')).not.toBeInTheDocument()
      // The models it lists still show.
      expect(screen.getByTestId('edit-m1')).toBeInTheDocument()
    })

    it('does not point at refresh or add buttons when it lists no models', () => {
      setupExtensionProvider()
      h.providerMap['acme.llm/local'].models = []
      renderComponent()
      expect(
        screen.getByText('providers:noModelFoundExtensionDesc')
      ).toBeInTheDocument()
      expect(
        screen.queryByText('providers:noModelFoundRemoteDesc')
      ).not.toBeInTheDocument()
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
      renderComponent()
      const primary = screen.getByPlaceholderText('providers:apiKeys.primaryPlaceholder') as HTMLInputElement
      expect(primary.value).toBe('sk-primary')
    })

    it('commits a changed primary key on blur', () => {
      renderComponent()
      const primary = screen.getByPlaceholderText('providers:apiKeys.primaryPlaceholder')
      fireEvent.change(primary, { target: { value: 'sk-new' } })
      fireEvent.blur(primary)
      expect(h.updateProvider).toHaveBeenCalledWith(
        'openai',
        expect.objectContaining({ api_key: 'sk-new', api_key_fallbacks: ['sk-fallback-1'] })
      )
    })

    it('does nothing on blur when unchanged', () => {
      renderComponent()
      const primary = screen.getByPlaceholderText('providers:apiKeys.primaryPlaceholder')
      fireEvent.blur(primary)
      // updateProvider should not have been called from commit
      expect(h.updateProvider).not.toHaveBeenCalled()
    })

    it('toggles advanced mode and reveals key rows + add button', () => {
      renderComponent()
      fireEvent.click(screen.getByText('providers:apiKeys.advanced'))
      expect(screen.getByText('providers:apiKeys.test')).toBeInTheDocument()
      expect(screen.getByText(/providers:apiKeys.addKey/)).toBeInTheDocument()
      // hide advanced
      fireEvent.click(screen.getByText('providers:apiKeys.hideAdvanced'))
      expect(screen.queryByText('providers:apiKeys.test')).not.toBeInTheDocument()
    })

    it('adds and removes key lines in advanced mode', () => {
      renderComponent()
      fireEvent.click(screen.getByText('providers:apiKeys.advanced'))
      // Password inputs outside the custom header editor are the key rows.
      const keyInputCount = () =>
        Array.from(document.querySelectorAll('input[type="password"]')).filter(
          (i) => !i.closest('[data-testid="custom-headers"]')
        ).length
      // current rows: primary + 1 fallback = 2 rows
      expect(keyInputCount()).toBe(2)
      fireEvent.click(screen.getByText(/providers:apiKeys.addKey/))
      expect(keyInputCount()).toBe(3)
      // Removal buttons are "-" for non-first rows
      const removeButtons = Array.from(document.querySelectorAll('button')).filter(
        (b) => b.textContent === '-' && !b.closest('[data-testid="custom-headers"]')
      )
      expect(removeButtons.length).toBeGreaterThan(0)
      fireEvent.click(removeButtons[0])
      expect(keyInputCount()).toBe(2)
    })

    it('runs handleTestApiKeys and shows OK status', async () => {
      renderComponent()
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
      renderComponent()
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
      renderComponent()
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
      renderComponent()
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

  describe('Custom request headers', () => {
    const nameInputs = () =>
      screen.getAllByPlaceholderText('providers:customHeaders.namePlaceholder')
    const valueInputs = () =>
      screen.getAllByPlaceholderText('providers:customHeaders.valuePlaceholder')
    const removeButtons = () =>
      screen.getAllByLabelText('providers:customHeaders.removeHeader')

    it('shows one blank row when the provider has no headers', () => {
      renderComponent()
      expect(screen.getByText('providers:customHeaders.title')).toBeInTheDocument()
      expect(nameInputs()).toHaveLength(1)
      expect(nameInputs()[0]).toHaveValue('')
      expect(valueInputs()[0]).toHaveValue('')
    })

    it('lists the stored headers', () => {
      h.openaiProvider.custom_header = [
        { header: 'x-portkey-api-key', value: 'pk-1' },
        { header: 'X-Team', value: 'research' },
      ]
      renderComponent()
      expect(nameInputs().map((i) => (i as HTMLInputElement).value)).toEqual([
        'x-portkey-api-key',
        'X-Team',
      ])
      expect(valueInputs().map((i) => (i as HTMLInputElement).value)).toEqual([
        'pk-1',
        'research',
      ])
    })

    it('saves a new header on blur, trimmed', () => {
      renderComponent()
      fireEvent.change(nameInputs()[0], { target: { value: ' Proxy-Authorization ' } })
      fireEvent.change(valueInputs()[0], { target: { value: 'Bearer proxy-token ' } })
      fireEvent.blur(valueInputs()[0])
      expect(h.updateProvider).toHaveBeenCalledWith(
        'openai',
        expect.objectContaining({
          custom_header: [
            { header: 'Proxy-Authorization', value: 'Bearer proxy-token' },
          ],
        })
      )
    })

    it('does not save on blur when nothing changed', () => {
      h.openaiProvider.custom_header = [{ header: 'X-A', value: '1' }]
      renderComponent()
      fireEvent.blur(nameInputs()[0])
      fireEvent.blur(valueInputs()[0])
      expect(h.updateProvider).not.toHaveBeenCalled()
    })

    it('flags an invalid header name and leaves it out of the saved headers', () => {
      h.openaiProvider.custom_header = [{ header: 'X-A', value: '1' }]
      renderComponent()
      fireEvent.click(screen.getByText(/providers:customHeaders.addHeader/))
      expect(nameInputs()).toHaveLength(2)
      fireEvent.change(nameInputs()[1], { target: { value: 'Bad Name' } })
      fireEvent.change(valueInputs()[1], { target: { value: 'v' } })
      expect(screen.getByText('providers:customHeaders.invalidName')).toBeInTheDocument()
      expect(nameInputs()[1]).toHaveAttribute('aria-invalid', 'true')
      fireEvent.blur(valueInputs()[1])
      // Stored headers are unchanged (X-A only), so no update is written.
      expect(h.updateProvider).not.toHaveBeenCalled()
    })

    it('keeps an in-progress row when a sibling header is saved', () => {
      h.openaiProvider.custom_header = [{ header: 'X-A', value: '1' }]
      h.updateProvider.mockImplementation((_name: string, data: any) => {
        h.openaiProvider.custom_header = data.custom_header
      })
      const { rerender } = renderComponent()
      fireEvent.click(screen.getByText(/providers:customHeaders.addHeader/))
      fireEvent.change(nameInputs()[1], { target: { value: 'X-B' } })
      // Save a change to the first row while the second has no value yet.
      fireEvent.change(valueInputs()[0], { target: { value: '2' } })
      fireEvent.blur(valueInputs()[0])
      expect(h.updateProvider).toHaveBeenCalledWith(
        'openai',
        expect.objectContaining({
          custom_header: [
            { header: 'X-A', value: '2' },
            { header: 'X-B', value: '' },
          ],
        })
      )
      const Component = Route.component as React.ComponentType
      rerender(<Component />)
      expect(nameInputs()).toHaveLength(2)
      expect(nameInputs()[1]).toHaveValue('X-B')
    })

    it('removes a header immediately and keeps one blank row', () => {
      h.openaiProvider.custom_header = [{ header: 'X-A', value: '1' }]
      renderComponent()
      fireEvent.click(removeButtons()[0])
      expect(h.updateProvider).toHaveBeenCalledWith(
        'openai',
        expect.objectContaining({ custom_header: [] })
      )
      expect(nameInputs()).toHaveLength(1)
      expect(nameInputs()[0]).toHaveValue('')
    })

    it('is not shown for local engines', () => {
      h.params.providerName = 'llamacpp'
      renderComponent()
      expect(screen.queryByText('providers:customHeaders.title')).not.toBeInTheDocument()
    })
  })

  describe('Refresh models', () => {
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
      h.providersSvc.fetch = vi.fn(() => vi.fn().mockRejectedValue(new Error('nope')))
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

    it('for a non-predefined provider, only the base-url dynamic control renders (api-key input is hidden)', () => {
      setupCustomProvider()
      renderComponent()
      expect(screen.getAllByTestId('dynamic-ctrl')).toHaveLength(1)
    })

    it('changing the base-url setting propagates to base_url and calls updateSettings', () => {
      setupCustomProvider()
      renderComponent()
      const dyn = screen.getByTestId('dynamic-ctrl')
      fireEvent.click(dyn)
      expect(h.providersSvc.updateSettings).toHaveBeenCalled()
      expect(h.updateProvider).toHaveBeenCalledWith(
        'custom-llm',
        expect.objectContaining({ base_url: 'new-value' })
      )
    })

    it('for llamacpp, changing a setting also stops all running models', async () => {
      h.params.providerName = 'llamacpp'
      renderComponent()
      const dyns = screen.getAllByTestId('dynamic-ctrl')
      await act(async () => {
        fireEvent.click(dyns[0])
      })
      expect(h.modelsSvc.stopAllModels).toHaveBeenCalled()
    })
  })
})
