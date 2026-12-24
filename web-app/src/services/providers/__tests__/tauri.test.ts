import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock all external dependencies before imports
vi.mock('@tauri-apps/plugin-http', () => ({
  fetch: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))

vi.mock('@/constants/providers', () => ({
  predefinedProviders: [
    {
      provider: 'openai',
      active: false,
      base_url: 'https://api.openai.com/v1',
      models: [{ id: 'gpt-4', name: 'GPT-4' }],
    },
  ],
}))

vi.mock('@/constants/models', () => ({
  providerModels: {
    openai: {
      models: ['gpt-4', 'gpt-3.5-turbo'],
    },
  },
}))

vi.mock('@janhq/core', () => ({
  EngineManager: {
    instance: vi.fn(),
  },
  SettingComponentProps: {},
}))

vi.mock('@/types/models', () => ({
  ModelCapabilities: {
    TOOLS: 'tools',
    EMBEDDINGS: 'embeddings',
  },
}))

vi.mock('@/lib/predefined', () => ({
  MLX_DEFAULT_CTX_LEN: 8192,
  modelSettings: {
    temperature: {
      key: 'temperature',
      controller_props: { value: 0.7 },
    },
    ctx_len: {
      key: 'ctx_len',
      controller_props: { value: 4096 },
    },
  },
}))

vi.mock('@/lib/models', () => ({
  getModelCapabilities: vi.fn().mockReturnValue([]),
}))

vi.mock('@/lib/provider-api-keys', () => ({
  providerRemoteApiKeyChain: vi.fn().mockReturnValue([]),
  API_KEY_FALLBACKS_SETTING_KEY: 'api-key-fallbacks',
}))

const hostMock = vi.hoisted(() => ({ providerFetch: vi.fn() }))
vi.mock('@/lib/extensions/host', () => ({
  getExtensionHost: () => hostMock,
}))

const platform = vi.hoisted(() => ({ mac: false }))
vi.mock('@/lib/shortcuts/platform', () => ({
  get isMac() {
    return platform.mac
  },
}))

import { fetch as fetchTauri } from '@tauri-apps/plugin-http'
import { invoke } from '@tauri-apps/api/core'
import { EngineManager } from '@janhq/core'
import { providerRemoteApiKeyChain } from '@/lib/provider-api-keys'
import { TauriProvidersService } from '../tauri'
import { ProviderUnreachableError } from '@/lib/provider-unreachable'

describe('TauriProvidersService', () => {
  let svc: TauriProvidersService

  beforeEach(() => {
    vi.clearAllMocks()
    svc = new TauriProvidersService()
  })

  describe('fetch', () => {
    it('returns Tauri fetch', () => {
      expect(svc.fetch()).toBe(fetchTauri)
    })
  })

  describe('getProviders', () => {
    it('returns builtin + runtime providers on success', async () => {
      const mockEngine = {
        list: vi.fn().mockResolvedValue([
          { id: 'local-model', name: 'Local', description: 'desc' },
        ]),
        getSettings: vi.fn().mockResolvedValue([]),
        isToolSupported: vi.fn().mockResolvedValue(false),
        inferenceUrl: 'http://localhost:1337/chat/completions',
      }
      vi.mocked(EngineManager.instance).mockReturnValue({
        engines: new Map([['llama.cpp', mockEngine]]),
      } as any)

      const result = await svc.getProviders()
      expect(result.length).toBeGreaterThan(0)
      // Runtime provider first, then builtins
      const llama = result.find((p: any) => p.provider === 'llama.cpp')
      expect(llama).toBeDefined()
      expect(llama!.models).toHaveLength(1)
    })

    // MLX has no auto-fit, so an empty context would drop --ctx-size and leave
    // the window to the mlx server; it keeps the old fixed default.
    it('seeds an empty ctx_len for llamacpp only, MLX keeps 8192', async () => {
      const engine = () => ({
        list: vi.fn().mockResolvedValue([{ id: 'm', name: 'M' }]),
        getSettings: vi.fn().mockResolvedValue([]),
        isToolSupported: vi.fn().mockResolvedValue(false),
      })
      vi.mocked(EngineManager.instance).mockReturnValue({
        engines: new Map([
          ['llamacpp', engine()],
          ['mlx', engine()],
        ]),
      } as any)

      const result = await svc.getProviders()
      const ctx = (name: string) =>
        result.find((p: any) => p.provider === name)!.models[0].settings!
          .ctx_len.controller_props.value
      expect(ctx('llamacpp')).toBe(4096)
      expect(ctx('mlx')).toBe(8192)
    })

    it('adds TOOLS capability when isToolSupported returns true', async () => {
      const mockEngine = {
        list: vi.fn().mockResolvedValue([{ id: 'm1', name: 'M1', description: '' }]),
        getSettings: vi.fn().mockResolvedValue([]),
        isToolSupported: vi.fn().mockResolvedValue(true),
        inferenceUrl: 'http://localhost:1337/chat/completions',
      }
      vi.mocked(EngineManager.instance).mockReturnValue({
        engines: new Map([['test-engine', mockEngine]]),
      } as any)

      const result = await svc.getProviders()
      const provider = result.find((p: any) => p.provider === 'test-engine')
      expect(provider!.models[0].capabilities).toContain('tools')
    })

    it('adds EMBEDDINGS capability for embedding models', async () => {
      const mockEngine = {
        list: vi.fn().mockResolvedValue([{ id: 'emb', name: 'Emb', description: '', embedding: true }]),
        getSettings: vi.fn().mockResolvedValue([]),
        isToolSupported: vi.fn().mockResolvedValue(false),
        inferenceUrl: 'http://localhost:1337/chat/completions',
      }
      vi.mocked(EngineManager.instance).mockReturnValue({
        engines: new Map([['emb-engine', mockEngine]]),
      } as any)

      const result = await svc.getProviders()
      const provider = result.find((p: any) => p.provider === 'emb-engine')
      expect(provider!.models[0].capabilities).toContain('embeddings')
    })

    it('warns but continues when isToolSupported throws', async () => {
      const mockEngine = {
        list: vi.fn().mockResolvedValue([{ id: 'm1', name: 'M1', description: '' }]),
        getSettings: vi.fn().mockResolvedValue([]),
        isToolSupported: vi.fn().mockRejectedValue(new Error('fail')),
        inferenceUrl: 'http://localhost:1337/chat/completions',
      }
      vi.mocked(EngineManager.instance).mockReturnValue({
        engines: new Map([['test-engine', mockEngine]]),
      } as any)

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const result = await svc.getProviders()
      expect(result.find((p: any) => p.provider === 'test-engine')).toBeDefined()
      expect(warnSpy).toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    it('returns empty array on top-level error', async () => {
      vi.mocked(EngineManager.instance).mockImplementation(() => {
        throw new Error('boom')
      })
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const result = await svc.getProviders()
      expect(result).toEqual([])
      errSpy.mockRestore()
    })

    it('maps engine settings correctly', async () => {
      const mockEngine = {
        list: vi.fn().mockResolvedValue([]),
        getSettings: vi.fn().mockResolvedValue([
          { key: 'api_key', title: 'API Key', description: 'Key', controllerType: 'input', controllerProps: {} },
        ]),
        inferenceUrl: 'http://localhost:1337/chat/completions',
      }
      vi.mocked(EngineManager.instance).mockReturnValue({
        engines: new Map([['test', mockEngine]]),
      } as any)

      const result = await svc.getProviders()
      const provider = result.find((p: any) => p.provider === 'test')
      expect(provider!.settings).toEqual([
        { key: 'api_key', title: 'API Key', description: 'Key', controller_type: 'input', controller_props: {} },
      ])
    })
  })

  describe('fetchModelContextWindows', () => {
    const vllm = {
      provider: 'vllm',
      base_url: 'http://localhost:8000/v1',
      active: true,
    } as any

    it("maps each listed model to the window it reports", async () => {
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({
          object: 'list',
          data: [
            { id: 'qwen', object: 'model', max_model_len: 131072 },
            { id: 'router', context_length: '200000' },
            { id: 'bare' },
          ],
        }),
      } as any)

      await expect(svc.fetchModelContextWindows(vllm)).resolves.toEqual({
        qwen: 131072,
        router: 200000,
      })
      expect(fetchTauri).toHaveBeenCalledWith(
        'http://localhost:8000/v1/models',
        expect.objectContaining({ method: 'GET' })
      )
    })

    it('reads a bare array listing', async () => {
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue([{ id: 'a', context_window: 8192 }]),
      } as any)

      await expect(svc.fetchModelContextWindows(vllm)).resolves.toEqual({
        a: 8192,
      })
    })

    it('is empty when the listing carries no windows', async () => {
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ models: ['a', 'b'] }),
      } as any)

      await expect(svc.fetchModelContextWindows(vllm)).resolves.toEqual({})
    })

    it('fails the way the model list does', async () => {
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
      } as any)

      await expect(svc.fetchModelContextWindows(vllm)).rejects.toThrow(
        'Authentication failed'
      )
    })
  })

  describe('fetchModelsFromProvider', () => {
    const baseProvider = {
      provider: 'test-provider',
      base_url: 'https://api.test.com/v1',
      active: false,
    } as any

    it("lists an extension provider's models only through its extension's fetch", async () => {
      const extensionFetch = vi.fn(
        async () =>
          new Response(JSON.stringify({ data: [{ id: 'hello-1' }] }), {
            status: 200,
          })
      )
      hostMock.providerFetch.mockReturnValue(extensionFetch)
      await expect(
        svc.fetchModelsFromProvider({
          ...baseProvider,
          base_url: 'http://127.0.0.1:11999/v1',
          source: { extensionId: 'acme.hello' },
        })
      ).resolves.toEqual(['hello-1'])
      expect(hostMock.providerFetch).toHaveBeenCalledWith('acme.hello', 'whole')
      expect(extensionFetch).toHaveBeenCalledWith(
        'http://127.0.0.1:11999/v1/models',
        expect.objectContaining({ method: 'GET' })
      )
      // It does not present itself as the app to a local server.
      const init = extensionFetch.mock.calls[0] as unknown as [string, RequestInit]
      expect(init[1].headers).not.toHaveProperty('Origin')
      expect(fetchTauri).not.toHaveBeenCalled()
    })

    it('refuses an extension provider whose extension has no network path', async () => {
      hostMock.providerFetch.mockReturnValue(undefined)
      await expect(
        svc.fetchModelsFromProvider({
          ...baseProvider,
          source: { extensionId: 'acme.dev' },
        })
      ).rejects.toThrow()
      expect(fetchTauri).not.toHaveBeenCalled()
    })

    it('throws if no base_url', async () => {
      await expect(svc.fetchModelsFromProvider({ ...baseProvider, base_url: '' }))
        .rejects.toThrow('Provider must have base_url configured')
    })

    it('returns model ids from data.data format', async () => {
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ data: [{ id: 'model-1' }, { id: 'model-2' }] }),
      } as any)

      const result = await svc.fetchModelsFromProvider(baseProvider)
      expect(result).toEqual(['model-1', 'model-2'])
    })

    it('returns model ids from array format', async () => {
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue([{ id: 'a' }, { id: 'b' }]),
      } as any)

      const result = await svc.fetchModelsFromProvider(baseProvider)
      expect(result).toEqual(['a', 'b'])
    })

    it('returns model ids from data.models format', async () => {
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ models: ['m1', 'm2'] }),
      } as any)

      const result = await svc.fetchModelsFromProvider(baseProvider)
      expect(result).toEqual(['m1', 'm2'])
    })

    it('returns empty for unexpected format', async () => {
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ unexpected: true }),
      } as any)

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const result = await svc.fetchModelsFromProvider(baseProvider)
      expect(result).toEqual([])
      warnSpy.mockRestore()
    })

    it('throws structured error on 401', async () => {
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
      } as any)

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await expect(svc.fetchModelsFromProvider(baseProvider))
        .rejects.toThrow('Authentication failed')
      errSpy.mockRestore()
    })

    it('does not tag an HTTP status error as unreachable', async () => {
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
      } as any)

      vi.spyOn(console, 'error').mockImplementation(() => {})
      const err = await svc.fetchModelsFromProvider(baseProvider).catch((e) => e)
      expect(err).not.toBeInstanceOf(ProviderUnreachableError)
    })

    it('throws structured error on 403', async () => {
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: false,
        status: 403,
        statusText: 'Forbidden',
      } as any)

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await expect(svc.fetchModelsFromProvider(baseProvider))
        .rejects.toThrow('Access forbidden')
      errSpy.mockRestore()
    })

    it('throws structured error on 404', async () => {
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      } as any)

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await expect(svc.fetchModelsFromProvider(baseProvider))
        .rejects.toThrow('Models endpoint not found')
      errSpy.mockRestore()
    })

    it('throws generic error on other status codes', async () => {
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Server Error',
      } as any)

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await expect(svc.fetchModelsFromProvider(baseProvider))
        .rejects.toThrow('Failed to fetch models from')
      errSpy.mockRestore()
    })

    it('throws connection error on fetch failure', async () => {
      vi.mocked(fetchTauri).mockRejectedValueOnce(new Error('fetch failed'))

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await expect(svc.fetchModelsFromProvider(baseProvider))
        .rejects.toThrow('Cannot connect to')
      errSpy.mockRestore()
    })

    it('throws generic fallback for non-fetch errors', async () => {
      vi.mocked(fetchTauri).mockRejectedValueOnce(new Error('something else'))

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await expect(svc.fetchModelsFromProvider(baseProvider))
        .rejects.toThrow('Unexpected error')
      errSpy.mockRestore()
    })

    // `@tauri-apps/plugin-http` rejects with a plain string, not an Error.
    describe('when the request cannot be sent', () => {
      const reject = (url: string) =>
        vi
          .mocked(fetchTauri)
          .mockRejectedValueOnce(`error sending request for url (${url})`)
      const lan = { ...baseProvider, base_url: 'http://10.1.0.211:11434/v1' }

      beforeEach(() => {
        platform.mac = false
        vi.spyOn(console, 'error').mockImplementation(() => {})
      })

      it('explains the failure instead of saying "Unknown error"', async () => {
        reject('https://api.test.com/v1/models')
        const err = await svc.fetchModelsFromProvider(baseProvider).catch((e) => e)
        expect(err).toBeInstanceOf(ProviderUnreachableError)
        expect(err.message).toMatch(/couldn't reach the provider/i)
        expect(err.message).toContain('https://api.test.com/v1/models')
        expect(err.message).not.toContain('Unknown error')
      })

      it('names the macOS Local Network setting for a LAN host', async () => {
        platform.mac = true
        reject('http://10.1.0.211:11434/v1/models')
        const err = await svc.fetchModelsFromProvider(lan).catch((e) => e)
        expect(err.message).toContain('Local Network')
      })

      it('does not mention it off macOS or for a public host', async () => {
        reject('http://10.1.0.211:11434/v1/models')
        const off = await svc.fetchModelsFromProvider(lan).catch((e) => e)
        expect(off.message).not.toContain('Local Network')

        platform.mac = true
        reject('https://api.test.com/v1/models')
        const pub = await svc.fetchModelsFromProvider(baseProvider).catch((e) => e)
        expect(pub.message).not.toContain('Local Network')
      })

      it('keeps the text of a non-Error rejection in the fallback', async () => {
        vi.mocked(fetchTauri).mockRejectedValueOnce('something odd')
        await expect(svc.fetchModelsFromProvider(baseProvider)).rejects.toThrow(
          'Unexpected error while fetching models from test-provider: something odd'
        )
      })
    })

    it('adds Origin header for localhost URLs', async () => {
      const localProvider = { ...baseProvider, base_url: 'http://localhost:1234' }
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ data: [] }),
      } as any)

      await svc.fetchModelsFromProvider(localProvider)
      expect(fetchTauri).toHaveBeenCalledWith(
        'http://localhost:1234/models',
        expect.objectContaining({
          headers: expect.objectContaining({ Origin: 'tauri://localhost' }),
        })
      )
    })

    it('adds auth headers when api key is available', async () => {
      vi.mocked(providerRemoteApiKeyChain).mockReturnValue(['sk-test'])
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ data: [] }),
      } as any)

      await svc.fetchModelsFromProvider(baseProvider)
      expect(fetchTauri).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            'x-api-key': 'sk-test',
            Authorization: 'Bearer sk-test',
          }),
        })
      )
    })

    it('adds default anthropic-version header for anthropic-shaped custom providers', async () => {
      const provider = {
        ...baseProvider,
        provider: 'anthropic_proxy',
        base_url: 'https://anthropic.example.com/v1',
      }
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ data: [] }),
      } as any)

      await svc.fetchModelsFromProvider(provider)
      expect(fetchTauri).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({ 'anthropic-version': '2023-06-01' }),
        })
      )
    })

    it('adds default anthropic-version header when api_type is anthropic despite non-anthropic name/host', async () => {
      const provider = {
        ...baseProvider,
        provider: 'my-gateway',
        base_url: 'https://gateway.corp.com/v1',
        api_type: 'anthropic',
      }
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ data: [] }),
      } as any)

      await svc.fetchModelsFromProvider(provider)
      expect(fetchTauri).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            'anthropic-version': '2023-06-01',
            'anthropic-dangerous-direct-browser-access': 'true',
          }),
        })
      )
    })

    it('does not add anthropic-version for non-anthropic providers', async () => {
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ data: [] }),
      } as any)

      await svc.fetchModelsFromProvider(baseProvider)
      const headers = vi.mocked(fetchTauri).mock.calls[0][1]?.headers as Record<
        string,
        string
      >
      expect(headers).not.toHaveProperty('anthropic-version')
      expect(headers).not.toHaveProperty(
        'anthropic-dangerous-direct-browser-access'
      )
    })

    it('does not override a caller-supplied anthropic-version', async () => {
      const provider = {
        ...baseProvider,
        provider: 'anthropic_proxy',
        custom_header: [{ header: 'anthropic-version', value: '2099-01-01' }],
      }
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ data: [] }),
      } as any)

      await svc.fetchModelsFromProvider(provider)
      expect(fetchTauri).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({ 'anthropic-version': '2099-01-01' }),
        })
      )
    })

    it('retries with next key on 401 and succeeds', async () => {
      vi.mocked(providerRemoteApiKeyChain).mockReturnValue(['bad-key', 'good-key'])
      vi.mocked(fetchTauri)
        .mockResolvedValueOnce({ ok: false, status: 401, statusText: 'Unauth' } as any)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: vi.fn().mockResolvedValue({ data: [{ id: 'x' }] }),
        } as any)

      const result = await svc.fetchModelsFromProvider(baseProvider)
      expect(result).toEqual(['x'])
      expect(fetchTauri).toHaveBeenCalledTimes(2)
    })

    it('applies custom headers from provider', async () => {
      const customProvider = {
        ...baseProvider,
        custom_header: [{ header: 'X-Custom', value: 'val' }],
      }
      vi.mocked(fetchTauri).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ data: [] }),
      } as any)

      await svc.fetchModelsFromProvider(customProvider)
      expect(fetchTauri).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({ 'X-Custom': 'val' }),
        })
      )
    })
  })

  describe('updateSettings', () => {
    it('delegates to engine updateSettings', async () => {
      const mockUpdate = vi.fn()
      vi.mocked(EngineManager.instance).mockReturnValue({
        get: vi.fn().mockReturnValue({ updateSettings: mockUpdate }),
      } as any)

      await svc.updateSettings('test', [
        { key: 'k', controller_type: 'input', controller_props: { value: 'v' } } as any,
      ])

      expect(mockUpdate).toHaveBeenCalledWith([
        expect.objectContaining({
          key: 'k',
          controllerType: 'input',
          controllerProps: { value: 'v' },
        }),
      ])
    })

    it('defaults value to empty string when undefined', async () => {
      const mockUpdate = vi.fn()
      vi.mocked(EngineManager.instance).mockReturnValue({
        get: vi.fn().mockReturnValue({ updateSettings: mockUpdate }),
      } as any)

      await svc.updateSettings('test', [
        { key: 'k', controller_type: 'input', controller_props: {} } as any,
      ])

      expect(mockUpdate).toHaveBeenCalledWith([
        expect.objectContaining({
          controllerProps: { value: '' },
        }),
      ])
    })

    it('blanks api-key and api-key-fallbacks so keys never reach settings.json', async () => {
      const mockUpdate = vi.fn()
      vi.mocked(EngineManager.instance).mockReturnValue({
        get: vi.fn().mockReturnValue({ updateSettings: mockUpdate }),
      } as any)

      await svc.updateSettings('openai', [
        { key: 'api-key', controller_type: 'input', controller_props: { value: 'sk-secret' } } as any,
        { key: 'api-key-fallbacks', controller_type: 'input', controller_props: { value: 'sk-a\nsk-b' } } as any,
        { key: 'base-url', controller_type: 'input', controller_props: { value: 'https://x' } } as any,
      ])

      const persisted = mockUpdate.mock.calls[0][0]
      expect(persisted.find((s: any) => s.key === 'api-key').controllerProps.value).toBe('')
      expect(persisted.find((s: any) => s.key === 'api-key-fallbacks').controllerProps.value).toBe('')
      expect(persisted.find((s: any) => s.key === 'base-url').controllerProps.value).toBe('https://x')
    })

    it('rethrows on error', async () => {
      vi.mocked(EngineManager.instance).mockReturnValue({
        get: vi.fn().mockReturnValue({
          updateSettings: vi.fn().mockRejectedValue(new Error('fail')),
        }),
      } as any)

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await expect(svc.updateSettings('test', [])).rejects.toThrow('fail')
      errSpy.mockRestore()
    })
  })

  describe('deleteProviderKeys', () => {
    it('invokes delete_provider_keys with the provider name', async () => {
      vi.mocked(invoke).mockResolvedValueOnce(undefined)
      await svc.deleteProviderKeys('openai')
      expect(invoke).toHaveBeenCalledWith('delete_provider_keys', {
        provider: 'openai',
      })
    })

    it('swallows and logs errors so a failed delete never throws', async () => {
      vi.mocked(invoke).mockRejectedValueOnce(new Error('keyring down'))
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await expect(svc.deleteProviderKeys('openai')).resolves.toBeUndefined()
      expect(errSpy).toHaveBeenCalled()
      errSpy.mockRestore()
    })
  })
})
