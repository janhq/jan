import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import llamacpp_extension from '../index'
import { hostServices, loopbackFetch, newExtension } from './host'
import { fs, getJanDataFolderPath, joinPath } from '@janhq/core'
import {
  readGgufMetadata,
  reloadEngineModels,
  startEngine,
} from '@janhq/tauri-plugin-llamacpp-api'
import type {
  ReloadReport,
  SessionInfo,
} from '@janhq/tauri-plugin-llamacpp-api'
import * as api from '@janhq/tauri-plugin-llamacpp-api'
import { generatePreset } from '../preset'
import * as store from '../settings-store'

import { getBackendSetting, setBackendSetting } from '../backend-settings'

vi.mock('../backend-settings')

// Mock fetch globally
global.fetch = vi.fn()


// Mock tauri-plugin-llamacpp-api (partial mock)
vi.mock('@janhq/tauri-plugin-llamacpp-api', async () => {
  const actual = await vi.importActual<
    typeof import('@janhq/tauri-plugin-llamacpp-api')
  >('@janhq/tauri-plugin-llamacpp-api')

  return {
    ...actual,
    mapOldBackendToNew: vi.fn(),
    removeOldBackendVersions: vi.fn(),
    readGgufMetadata: vi.fn().mockResolvedValue({
      version: 3,
      tensor_count: 1,
      metadata: { 'general.architecture': 'llama' },
    }),
    loadLlamaModel: vi.fn(),
    unloadLlamaModel: vi.fn(),
    startEngine: vi.fn().mockResolvedValue({
      port: 39271,
      api_key: 'k',
      pid: 1234,
      models: [],
    }),
    stopEngine: vi.fn(),
    getEngineInfo: vi.fn(),
    reloadEngineModels: vi.fn().mockResolvedValue({
      added: [],
      changed: [],
      removed: [],
      kept: [],
      models_max: 1,
    }),
    engineDevices: vi.fn().mockResolvedValue([]),
    beginEngineRestart: vi.fn().mockResolvedValue(true),
    endEngineRestart: vi.fn().mockResolvedValue(undefined),
    eraseThreadSlotState: vi.fn().mockResolvedValue(0),
  }
})

vi.mock('../preset', async () => {
  const actual = await vi.importActual<typeof import('../preset')>('../preset')
  return { ...actual, generatePreset: vi.fn() }
})
describe('llamacpp_extension', () => {
  let extension: llamacpp_extension

  beforeEach(async () => {
    vi.clearAllMocks()
    // Re-armed per test: afterEach's restoreAllMocks strips implementations
    // set in the vi.mock factories.
    const { startEngine, getEngineInfo } = await import(
      '@janhq/tauri-plugin-llamacpp-api'
    )
    vi.mocked(startEngine).mockResolvedValue({
      port: 39271,
      api_key: 'k',
      pid: 1234,
      models: [],
    })
    vi.mocked(getEngineInfo).mockResolvedValue({
      port: 39271,
      api_key: 'k',
      pid: 1234,
      models: [],
    })
    extension = newExtension()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('constructor', () => {
    it('should initialize with correct default values', () => {
      expect(extension.provider).toBe('llamacpp')
      expect(extension.providerId).toBe('llamacpp')
      // autoUnload was removed in Phase 2 — replaced by `models_max` setting
      // applied at router start time.
      expect(extension.timeout).toBe(600)
    })
  })

  describe('resolveThreadCacheBudget', () => {
    const budget = (cfg: Record<string, unknown>): number => {
      // `config` is populated by onLoad, which is not run here.
      ; (extension as any).config = { ...((extension as any).config ?? {}), ...cfg }
      return (extension as any).resolveThreadCacheBudget()
    }

    it('reports the configured size when persistence is on', () => {
      expect(
        budget({ persist_thread_cache: true, thread_cache_size: 4096 })
      ).toBe(4096)
    })

    // 0 is the worker's off switch, so the toggle and the size collapse into
    // one number rather than being forwarded separately.
    it('reports 0 when the toggle is off, whatever the size says', () => {
      expect(
        budget({ persist_thread_cache: false, thread_cache_size: 4096 })
      ).toBe(0)
    })

    it('treats an unusable size as off rather than passing it through', () => {
      for (const thread_cache_size of [0, -1, NaN, undefined, 'lots']) {
        expect(
          budget({ persist_thread_cache: true, thread_cache_size })
        ).toBe(0)
      }
    })

    it('truncates a fractional size, since the flag is an integer of MiB', () => {
      expect(
        budget({ persist_thread_cache: true, thread_cache_size: 2048.7 })
      ).toBe(2048)
    })
  })

  describe('getProviderPath', () => {
    it('should return correct provider path', async () => {
      const { getJanDataFolderPath, joinPath } = await import('@janhq/core')

      vi.mocked(getJanDataFolderPath).mockResolvedValue('/path/to/jan')
      vi.mocked(joinPath).mockResolvedValue('/path/to/jan/llamacpp')

      const result = await extension.getProviderPath()

      expect(result).toBe('/path/to/jan/llamacpp')
    })
  })

  describe('list', () => {
    it('should return empty array when models directory does not exist', async () => {
      const { getJanDataFolderPath, joinPath, fs } = await import('@janhq/core')

      vi.mocked(getJanDataFolderPath).mockResolvedValue('/path/to/jan')
      vi.mocked(joinPath).mockResolvedValue('/path/to/jan/llamacpp/models')
      vi.mocked(fs.existsSync)
        .mockResolvedValueOnce(false) // models directory doesn't exist initially
        .mockResolvedValue(false) // no model.yml files exist
      vi.mocked(fs.mkdir).mockResolvedValue(undefined)
      vi.mocked(fs.readdirSync).mockResolvedValue([]) // empty directory after creation

      const result = await extension.list()

      expect(result).toEqual([])
    })

    it('should return model list when models exist', async () => {
      const { getJanDataFolderPath, joinPath, fs } = await import('@janhq/core')

      // Set up providerPath first
      extension['providerPath'] = '/path/to/jan/llamacpp'

      const modelsDir = '/path/to/jan/llamacpp/models'

      vi.mocked(getJanDataFolderPath).mockResolvedValue('/path/to/jan')

      // Mock joinPath to handle the directory traversal logic
      vi.mocked(joinPath).mockImplementation((paths) => {
        if (paths.length === 1) {
          return Promise.resolve(paths[0])
        }
        return Promise.resolve(paths.join('/'))
      })

      vi.mocked(fs.existsSync)
        .mockResolvedValueOnce(true) // modelsDir exists
        .mockResolvedValueOnce(false) // model.yml doesn't exist at modelsDir level
        .mockResolvedValueOnce(true) // model.yml exists in test-model dir

      vi.mocked(fs.readdirSync).mockResolvedValue(['test-model'])
      vi.mocked(fs.fileStat).mockResolvedValue({ isDirectory: true, size: 1000 })

      vi.mocked(fs.readYaml).mockResolvedValue({
        model_path: 'test-model/model.gguf',
        name: 'Test Model',
        size_bytes: 1000000
      })

      const result = await extension.list()

      // Note: There's a bug in the original code where it pushes just the child name
      // instead of the full path, causing the model ID to be empty
      expect(result).toEqual([
        {
          id: '',
          name: 'Test Model',
          quant_type: undefined,
          providerId: 'llamacpp',
          port: 0,
          sizeBytes: 1000000,
          embedding: false,
          imported: false,
          capabilities: undefined,
          template_kwargs: [],
        }
      ])
    })
  })

  describe('import', () => {
    it('should throw error for invalid modelId', async () => {
      await expect(extension.import('invalid/model/../id', { modelPath: '/path/to/model' }))
        .rejects.toThrow('Invalid modelId')
    })

    it('should throw error if model already exists', async () => {
      const { getJanDataFolderPath, joinPath, fs } = await import('@janhq/core')

      vi.mocked(getJanDataFolderPath).mockResolvedValue('/path/to/jan')
      vi.mocked(joinPath).mockResolvedValue('/path/to/jan/llamacpp/models/test-model/model.yml')
      vi.mocked(fs.existsSync).mockResolvedValue(true)

      await expect(extension.import('test-model', { modelPath: '/path/to/model' }))
        .rejects.toThrow('Model test-model already exists')
    })

    it('should import model from URL', async () => {
      const { getJanDataFolderPath, joinPath, fs } = await import('@janhq/core')
      const apiModule = await import('@janhq/tauri-plugin-llamacpp-api')
      vi.mocked(apiModule.readGgufMetadata).mockResolvedValue({
        version: 3,
        tensor_count: 1,
        metadata: { 'general.architecture': 'llama' },
      } as any)

      const mockDownloadManager = {
        downloadFiles: vi.fn().mockResolvedValue(undefined)
      }

      const { ServiceKeys } = await import('@janhq/core')
      const getService = vi.fn().mockReturnValue(mockDownloadManager)
      hostServices.get = getService

      vi.mocked(getJanDataFolderPath).mockResolvedValue('/path/to/jan')
      vi.mocked(joinPath).mockImplementation((paths) => Promise.resolve(paths.join('/')))
      vi.mocked(fs.existsSync).mockResolvedValue(false)
      vi.mocked(fs.fileStat).mockResolvedValue({ size: 1000000 })
      vi.mocked(fs.mkdir).mockResolvedValue(undefined)
      vi.mocked(fs.writeYaml).mockResolvedValue(undefined)

      await extension.import('test-model', {
        modelPath: 'https://example.com/model.gguf'
      })

      expect(getService).toHaveBeenCalledWith(ServiceKeys.Downloads)
      expect(mockDownloadManager.downloadFiles).toHaveBeenCalled()
      expect(fs.mkdir).toHaveBeenCalled()
      expect(fs.writeYaml).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Object)
      )
    })
  })

  describe('pauseImport / abortImport', () => {
    const downloads = () => ({
      pauseDownload: vi.fn().mockResolvedValue(undefined),
      cancelDownload: vi.fn().mockResolvedValue(undefined),
    })

    it('pauses the task through the host Downloads service', async () => {
      const { ServiceKeys } = await import('@janhq/core')
      const service = downloads()
      const getService = vi.fn().mockReturnValue(service)
      hostServices.get = getService

      await extension.pauseImport('m1')

      expect(getService).toHaveBeenCalledWith(ServiceKeys.Downloads)
      expect(service.pauseDownload).toHaveBeenCalledWith('llamacpp/m1')
    })

    it('cancels the task through the host Downloads service', async () => {
      const { fs, joinPath } = await import('@janhq/core')
      vi.mocked(joinPath).mockImplementation((paths) =>
        Promise.resolve(paths.join('/'))
      )
      vi.mocked(fs.existsSync).mockResolvedValue(false)
      const service = downloads()
      hostServices.get = vi.fn().mockReturnValue(service)

      await extension.abortImport('m1')

      expect(service.cancelDownload).toHaveBeenCalledWith('llamacpp/m1')
    })

    it('fails the import loudly when no Downloads service is provided', async () => {
      hostServices.get = vi.fn().mockReturnValue(undefined)
      await expect(extension.pauseImport('m1')).rejects.toThrow(
        'Downloads service is not available'
      )
    })
  })

  describe('load', () => {
    it('should throw error if model is already loaded', async () => {
      const { invoke } = await import('@tauri-apps/api/core')
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === 'plugin:llamacpp|find_session_by_model') {
          return {
            model_id: 'test-model',
            pid: 123,
            port: 3000,
            api_key: 'test-key',
          }
        }
        return undefined
      })

      await expect(extension.load('test-model')).rejects.toThrow('Model already loaded!!')
    })

    it('should load model successfully', async () => {
      const { getJanDataFolderPath, joinPath, fs } = await import('@janhq/core')
      const { invoke } = await import('@tauri-apps/api/core')

      vi.mocked(fs.existsSync).mockResolvedValue(true)

      extension['config'] = {
        version_backend: 'v1.0.0/win-avx2-x64',
        ctx_size: 2048,
        n_gpu_layers: 10,
        threads: 4,
        chat_template: '',
        threads_batch: 0,
        n_predict: 0,
        batch_size: 0,
        ubatch_size: 0,
        device: '',
        split_mode: '',
        main_gpu: 0,
        flash_attn: false,
        cont_batching: false,
        load_mode: 'auto',
        no_kv_offload: false,
        cache_type_k: 'f16',
        cache_type_v: 'f16',
        defrag_thold: 0.1,
        rope_scaling: 'linear',
        rope_scale: 1.0,
        rope_freq_base: 10000,
        rope_freq_scale: 1.0,
        reasoning_budget: 0,
        auto_update_engine: false,
        auto_unload: true
      }

      // Set up providerPath
      extension['providerPath'] = '/path/to/jan/llamacpp'

      vi.mocked(getJanDataFolderPath).mockResolvedValue('/path/to/jan')
      vi.mocked(joinPath).mockImplementation((paths) => Promise.resolve(paths.join('/')))

      const expectedSession = {
        model_id: 'test-model',
        pid: 123,
        port: 3000,
        api_key: 'test-api-key',
      }

      const apiModule = await import('@janhq/tauri-plugin-llamacpp-api')
      vi.mocked(apiModule.loadLlamaModel).mockResolvedValue(expectedSession as any)

      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        switch (cmd) {
          case 'plugin:llamacpp|find_session_by_model':
            return null
          case 'plugin:llamacpp|get_router_info':
            return { port: 4000, api_key: 'router-key', pid: 999 }
          case 'plugin:llamacpp|load_llama_model':
            return expectedSession
          default:
            return undefined
        }
      })

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({ status: 'ok' }),
      })

      const result = await extension.load('test-model')

      expect(result).toEqual(expectedSession)
    })
  })

  describe('unload', () => {
    it('should throw error if no active session found', async () => {
      const { invoke } = await import('@tauri-apps/api/core')
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === 'plugin:llamacpp|find_session_by_model') {
          throw new Error('No active session found')
        }
        return undefined
      })
      await expect(extension.unload('nonexistent-model')).rejects.toThrow('No active session found')
    })

    it('should unload model successfully', async () => {
      const { invoke } = await import('@tauri-apps/api/core')
      const apiModule = await import('@janhq/tauri-plugin-llamacpp-api')

      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === 'plugin:llamacpp|find_session_by_model') {
          return {
            model_id: 'test-model',
            pid: 123,
            port: 3000,
            api_key: 'test-key',
          }
        }
        return undefined
      })
      vi.mocked(apiModule.unloadLlamaModel).mockResolvedValue({
        success: true,
        error: null,
      } as any)

      const result = await extension.unload('test-model')

      expect(result).toEqual({
        success: true,
        error: null,
      })
    })
  })

  describe('chat', () => {
    it('should throw error if no active session found', async () => {
      const { invoke } = await import('@tauri-apps/api/core')
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === 'plugin:llamacpp|ensure_session_ready') {
          throw new Error('No active session found')
        }
        return undefined
      })

      const request = {
        model: 'nonexistent-model',
        messages: [{ role: 'user', content: 'Hello' }]
      }

      await expect(extension.chat(request)).rejects.toThrow('No active session found')
    })

    it('should handle non-streaming chat request', async () => {
      const { invoke } = await import('@tauri-apps/api/core')

      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === 'plugin:llamacpp|ensure_session_ready') {
          return {
            model_id: 'test-model',
            pid: 123,
            port: 3000,
            api_key: 'test-key',
          }
        }
        return true
      })

      const mockResponse = {
        id: 'test-id',
        object: 'chat.completion',
        created: Date.now(),
        model: 'test-model',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'Hello!' },
          finish_reason: 'stop'
        }]
      }

      loopbackFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve(mockResponse)
      })

      const request = {
        model: 'test-model',
        messages: [{ role: 'user', content: 'Hello' }],
        stream: false
      }

      const result = await extension.chat(request)

      expect(result).toEqual(mockResponse)
      expect(loopbackFetch).toHaveBeenCalledWith(
        'http://localhost:3000/v1/chat/completions',
        expect.objectContaining({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer test-key'
          }
        })
      )
    })
  })

  describe('delete', () => {
    it('should throw error if model does not exist', async () => {
      const { getJanDataFolderPath, joinPath, fs } = await import('@janhq/core')

      vi.mocked(getJanDataFolderPath).mockResolvedValue('/path/to/jan')
      vi.mocked(joinPath).mockImplementation((paths) => Promise.resolve(paths.join('/')))
      vi.mocked(fs.existsSync).mockResolvedValue(false)

      await expect(extension.delete('nonexistent-model')).rejects.toThrow('Model nonexistent-model does not exist')
    })

    it('should delete model successfully', async () => {
      const { getJanDataFolderPath, joinPath, fs } = await import('@janhq/core')

      vi.mocked(getJanDataFolderPath).mockResolvedValue('/path/to/jan')
      vi.mocked(joinPath).mockImplementation((paths) => Promise.resolve(paths.join('/')))
      vi.mocked(fs.existsSync).mockResolvedValue(true)
      vi.mocked(fs.rm).mockResolvedValue(undefined)

      await extension.delete('test-model')

      expect(fs.rm).toHaveBeenCalledWith('/path/to/jan/llamacpp/models/test-model')
    })
  })

  // Existing installs keep their stored fit value: the settings file has no
  // record of who set it, so an untouched off and an explicit off look alike.
  describe('fit migration', () => {
    it('no longer forces fit off at load', () => {
      expect((extension as any).migrateFitOff).toBeUndefined()
    })
  })

  describe('migrateSeededCtxSize', () => {
    const yamls: Record<string, Record<string, unknown>> = {}

    beforeEach(async () => {
      const { fs, joinPath, getJanDataFolderPath } = await import('@janhq/core')
      vi.mocked(getBackendSetting).mockResolvedValue(null)
      vi.mocked(getJanDataFolderPath).mockResolvedValue('/jan')
      vi.mocked(joinPath).mockImplementation((p) => Promise.resolve(p.join('/')))
      // A Hub download is nested one level deeper, under its author.
      yamls['/jan/llamacpp/models/seeded/model.yml'] = { name: 's', ctx_size: 8192 }
      yamls['/jan/llamacpp/models/custom/model.yml'] = { name: 'c', ctx_size: 32768 }
      yamls['/jan/llamacpp/models/author/hub/model.yml'] = { name: 'h', ctx_size: 8192 }
      const tree: Record<string, string[]> = {
        '/jan/llamacpp/models': [
          '/jan/llamacpp/models/seeded',
          '/jan/llamacpp/models/custom',
          '/jan/llamacpp/models/author',
        ],
        '/jan/llamacpp/models/author': ['/jan/llamacpp/models/author/hub'],
      }
      vi.mocked(fs.existsSync).mockImplementation(
        async (p: string) => p === '/jan/llamacpp/models' || p in yamls
      )
      vi.mocked(fs.readdirSync).mockImplementation(async (p: string) => tree[p] ?? [])
      vi.mocked(fs.fileStat).mockResolvedValue({ isDirectory: true, size: 0 })
      ;(fs as any).readYaml = vi.fn((path: string) =>
        Promise.resolve(structuredClone(yamls[path]))
      )
      ;(fs as any).writeYaml = vi.fn((path: string, data: Record<string, unknown>) => {
        yamls[path] = data
        return Promise.resolve()
      })
    })

    it('drops the seeded 8192 so fit can size the context, and keeps a chosen one', async () => {
      await (extension as any).migrateSeededCtxSize()

      expect(yamls['/jan/llamacpp/models/seeded/model.yml']).toEqual({ name: 's' })
      expect(yamls['/jan/llamacpp/models/author/hub/model.yml']).toEqual({ name: 'h' })
      expect(yamls['/jan/llamacpp/models/custom/model.yml'].ctx_size).toBe(32768)
      expect(setBackendSetting).toHaveBeenCalledWith('llamacpp_seeded_ctx_cleared_v1', '1')
    })

    it('runs once', async () => {
      vi.mocked(getBackendSetting).mockResolvedValue('1')

      await (extension as any).migrateSeededCtxSize()

      expect(yamls['/jan/llamacpp/models/seeded/model.yml'].ctx_size).toBe(8192)
    })

    // Installs that already ran the settings backfill still need the nested
    // folders swept, so the ngl sweep has its own key.
    it('sweeps the legacy n_gpu_layers stamp under its own key', async () => {
      yamls['/jan/llamacpp/models/author/hub/model.yml'] = { name: 'h', n_gpu_layers: 100 }
      yamls['/jan/llamacpp/models/custom/model.yml'] = { name: 'c', n_gpu_layers: 20 }
      vi.mocked(getBackendSetting).mockImplementation(async (key: string) =>
        key === 'llamacpp_model_yaml_backfill_v2' ? '1' : null
      )

      await (extension as any).migrateLegacyNgl()

      expect(yamls['/jan/llamacpp/models/author/hub/model.yml']).toEqual({ name: 'h' })
      expect(yamls['/jan/llamacpp/models/custom/model.yml'].n_gpu_layers).toBe(20)
      expect(setBackendSetting).toHaveBeenCalledWith('llamacpp_legacy_ngl_swept_v1', '1')
    })
  })

  describe('migrateParallelToDefault', () => {
    beforeEach(() => {
      vi.mocked(getBackendSetting).mockResolvedValue(null)
    })

    it('should skip migration if already migrated', async () => {
      vi.mocked(getBackendSetting).mockResolvedValue('1')
      extension['config'] = { parallel: 1 } as any
      extension['getSettings'] = vi.fn()

      await extension['migrateParallelToDefault']()

      expect(extension['getSettings']).not.toHaveBeenCalled()
    })

    it('should move the old default of 1 to 0', async () => {
      extension['config'] = { parallel: 1 } as any
      extension['getSettings'] = vi.fn().mockResolvedValue([
        { key: 'parallel', controllerProps: { value: 1 } },
        { key: 'ctx_size', controllerProps: { value: 2048 } },
      ])
      extension['updateSettings'] = vi.fn().mockResolvedValue(undefined)

      await extension['migrateParallelToDefault']()

      const updated = vi.mocked(extension['updateSettings']).mock.calls[0][0]
      expect(
        updated.find((s: any) => s.key === 'parallel').controllerProps.value
      ).toBe(0)
      expect(
        updated.find((s: any) => s.key === 'ctx_size').controllerProps.value
      ).toBe(2048)
      expect(extension['config'].parallel).toBe(0)
      expect(setBackendSetting).toHaveBeenCalledWith(
        'llamacpp_parallel_default_v1',
        '1'
      )
    })

    it('should leave a deliberately raised value alone', async () => {
      extension['config'] = { parallel: 4 } as any
      extension['getSettings'] = vi.fn()
      extension['updateSettings'] = vi.fn()

      await extension['migrateParallelToDefault']()

      expect(extension['updateSettings']).not.toHaveBeenCalled()
      expect(extension['config'].parallel).toBe(4)
      expect(setBackendSetting).toHaveBeenCalledWith(
        'llamacpp_parallel_default_v1',
        '1'
      )
    })

    it('should leave an already-default 0 alone', async () => {
      extension['config'] = { parallel: 0 } as any
      extension['updateSettings'] = vi.fn()

      await extension['migrateParallelToDefault']()

      expect(extension['updateSettings']).not.toHaveBeenCalled()
      expect(extension['config'].parallel).toBe(0)
    })
  })

  describe('registerSettings load_mode migration', () => {
    const stored = (key: string, value: unknown) => ({
      key,
      title: key,
      description: '',
      controllerType: 'checkbox' as const,
      controllerProps: { value },
    })

    // Drives the real merge so the legacy keys are shown to be consumed, then
    // written back without them (which is what makes a rerun a no-op).
    const register = async (previous: ReturnType<typeof stored>[]) => {
      let written: { key: string; controllerProps: { value?: unknown } }[] = []
      vi.spyOn(store, 'readSettingsFile').mockResolvedValue(
        previous as never
      )
      vi.spyOn(store, 'writeSettingsFile').mockImplementation(async (s) => {
        written = s as typeof written
      })
      const shipped = [
        {
          key: 'load_mode',
          title: 'Load Mode',
          description: '',
          controllerType: 'dropdown' as const,
          controllerProps: {
            value: 'auto',
            options: ['auto', 'none', 'mmap', 'mlock', 'mmap+mlock', 'dio'].map(
              (value) => ({ value, name: value })
            ),
          },
        },
      ]
      await (extension as any).registerSettings(shipped)
      return written
    }
    const loadMode = (w: Awaited<ReturnType<typeof register>>) =>
      w.find((s) => s.key === 'load_mode')?.controllerProps.value

    it.each([
      [false, false, 'auto'],
      [false, true, 'none'],
      [true, false, 'mmap+mlock'],
      [true, true, 'mlock'],
    ])('converts mlock=%s no_mmap=%s to %s', async (mlock, noMmap, expected) => {
      const written = await register([
        stored('no_mmap', noMmap),
        stored('mlock', mlock),
      ])
      expect(loadMode(written)).toBe(expected)
      expect(written.map((s) => s.key)).toEqual(['load_mode'])
    })

    it('is idempotent: its own output converts to itself', async () => {
      const first = await register([stored('no_mmap', true)])
      const second = await register(first as never)
      expect(loadMode(second)).toBe('none')
    })

    it('does not clobber a load_mode the user already chose', async () => {
      const written = await register([
        stored('no_mmap', true),
        stored('mlock', true),
        stored('load_mode', 'dio'),
      ])
      expect(loadMode(written)).toBe('dio')
    })
  })

  describe('getLoadedModels', () => {
    it('should return list of loaded models', async () => {
      const { invoke } = await import('@tauri-apps/api/core')
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === 'plugin:llamacpp|get_loaded_models') {
          return ['model1', 'model2']
        }
        return undefined
      })

      const result = await extension.getLoadedModels()

      expect(result).toEqual(['model1', 'model2'])
    })
  })

  it('reads the architecture-specific context limit without inventing an unknown limit', async () => {
    vi.mocked(getJanDataFolderPath).mockResolvedValue('/jan')
    vi.mocked(joinPath).mockImplementation(async (parts) => parts.join('/'))
    vi.mocked(fs.readYaml).mockResolvedValue({ model_path: 'model.gguf' })
    vi.mocked(readGgufMetadata).mockResolvedValueOnce({
      version: 3, tensor_count: 1,
      metadata: { 'general.architecture': 'qwen3', 'qwen3.context_length': '65536' },
    })
    expect(await extension.getModelContextLimit('model')).toBe(65536)
    vi.mocked(readGgufMetadata).mockResolvedValueOnce({
      version: 3, tensor_count: 1, metadata: {},
    })
    expect(await extension.getModelContextLimit('model')).toBeUndefined()
  })

  describe('settings application', () => {
    const fitSetting = {
      key: 'fit',
      title: 'Fit',
      description: '',
      controllerType: 'checkbox' as const,
      controllerProps: { value: false },
    }
    let savedSettings = [structuredClone(fitSetting)]

    beforeEach(() => {
      vi.useFakeTimers()
      savedSettings = [structuredClone(fitSetting)]
      vi.spyOn(store, 'readSettingsFile').mockImplementation(async () =>
        structuredClone(savedSettings)
      )
      vi.spyOn(store, 'writeSettingsFile').mockImplementation(async (settings) => {
        savedSettings = settings.map((setting) => ({
          ...fitSetting,
          controllerProps: { value: setting.controllerProps.value === true },
        }))
      })
      vi.mocked(generatePreset).mockResolvedValue({
        path: '/jan/llamacpp/router.preset.ini',
        embeddingCount: 0,
      })
      vi.mocked(getJanDataFolderPath).mockResolvedValue('/jan')
      vi.mocked(joinPath).mockImplementation(async (parts) => parts.join('/'))
      extension['config'] = { ...extension['config'], fit: false }
      extension['backgroundInit'] = Promise.resolve()
    })

    afterEach(() => {
      vi.clearAllTimers()
      vi.useRealTimers()
    })

    it('keeps the save pending until the engine has applied fit', async () => {
      const reload = Promise.withResolvers<ReloadReport>()
      vi.mocked(reloadEngineModels).mockReturnValueOnce(reload.promise)
      let completed = false
      const save = extension.updateSettings([{
        ...fitSetting,
        controllerProps: { value: true },
      }]).then(() => { completed = true })

      await vi.waitFor(() => expect(reloadEngineModels).toHaveBeenCalled())
      expect(completed).toBe(false)
      reload.resolve({ added: [], changed: ['model'], removed: [], kept: [], models_max: 1 })
      await save
      expect((await extension.getSettings())[0].controllerProps.value).toBe(true)
    })

    it('rejects a failed fit application and restores the saved value', async () => {
      vi.mocked(reloadEngineModels).mockRejectedValueOnce(new Error('reload failed'))
      vi.mocked(startEngine).mockRejectedValueOnce(new Error('engine unavailable'))

      await expect(extension.updateSettings([{
        ...fitSetting,
        controllerProps: { value: true },
      }])).rejects.toThrow('engine unavailable')
      expect((await extension.getSettings())[0].controllerProps.value).toBe(false)
      expect(extension['config'].fit).toBe(false)
    })

    it('leaves startup migrations to the initial engine load', async () => {
      extension['backgroundInit'] = undefined
      await extension.updateSettings([{
        ...fitSetting,
        controllerProps: { value: true },
      }])
      await vi.advanceTimersByTimeAsync(600)

      expect(reloadEngineModels).not.toHaveBeenCalled()
      expect(startEngine).not.toHaveBeenCalled()
      expect((await extension.getSettings())[0].controllerProps.value).toBe(true)
    })

    describe('per-model load_mode', () => {
      let savedModel: Record<string, unknown>
      const persist = (value: unknown) =>
        extension.updateModelSettings('model', {
          load_mode: value as string,
        })

      beforeEach(() => {
        savedModel = { ctx_size: 4096 }
        vi.mocked(fs.existsSync).mockResolvedValue(true)
        vi.mocked(fs.readYaml).mockImplementation(async () =>
          structuredClone(savedModel)
        )
        vi.mocked(fs.writeYaml).mockImplementation(async (_path, data) => {
          savedModel = structuredClone(data as Record<string, unknown>)
        })
      })

      it.each(['auto', 'none', 'mmap', 'mlock', 'mmap+mlock', 'dio'])(
        'persists %s to model.yml',
        async (mode) => {
          await persist(mode)
          expect(savedModel.load_mode).toBe(mode)
        }
      )

      // The empty option is "inherit global": no key, so no line in the preset.
      it('removes the key when the user goes back to inheriting', async () => {
        savedModel = { ctx_size: 4096, load_mode: 'mlock' }
        await persist('')
        expect(savedModel).toEqual({ ctx_size: 4096 })
      })

      it('does not persist a value llama.cpp would reject', async () => {
        await persist('bogus')
        expect(savedModel).toEqual({ ctx_size: 4096 })
        expect(fs.writeYaml).not.toHaveBeenCalled()
      })
    })

    it('rejects a failed context application and restores model.yml', async () => {
      let savedModel: Record<string, unknown> = { ctx_size: 4096 }
      vi.mocked(fs.existsSync).mockResolvedValue(true)
      vi.mocked(fs.readYaml).mockImplementation(async () =>
        structuredClone(savedModel)
      )
      vi.mocked(fs.writeYaml).mockImplementation(async (_path, data) => {
        savedModel = structuredClone(data as Record<string, unknown>)
      })
      vi.mocked(reloadEngineModels).mockRejectedValueOnce(new Error('reload failed'))
      vi.mocked(startEngine).mockRejectedValueOnce(new Error('engine unavailable'))

      await expect(extension.updateModelSettings('model', { ctx_len: 8192 }))
        .rejects.toThrow('engine unavailable')
      expect(savedModel.ctx_size).toBe(4096)
    })
  })

})

// The worker is a separate process precisely so a GGML_ASSERT or an OOM kill
// costs the model rather than the app, which only pays off if Jan notices the
// death and respawns. get_engine_info is where that is noticed.
describe('a dead worker is noticed rather than cached', () => {
  let extension: llamacpp_extension

  beforeEach(async () => {
    vi.clearAllMocks()
    extension = newExtension()
  })

  it('re-asks the command even after a successful answer', async () => {
    const { getEngineInfo } = await import('@janhq/tauri-plugin-llamacpp-api')
    vi.mocked(getEngineInfo).mockResolvedValue({
      port: 39271,
      api_key: 'k',
      pid: 1234,
      models: [],
    })
    expect(await extension.getEngineInfo()).toEqual({
      port: 39271,
      apiKey: 'k',
    })

    // The worker died: the command reaps the handle and reports nothing.
    vi.mocked(getEngineInfo).mockResolvedValue(null as never)
    expect(await extension.getEngineInfo()).toBeNull()
    expect(vi.mocked(getEngineInfo)).toHaveBeenCalledTimes(2)
  })

  it('respawns instead of handing out the closed port', async () => {
    const { getEngineInfo } = await import('@janhq/tauri-plugin-llamacpp-api')
    vi.mocked(getEngineInfo).mockResolvedValue({
      port: 39271,
      api_key: 'k',
      pid: 1234,
      models: [],
    })
    await extension.getEngineInfo()

    vi.mocked(getEngineInfo).mockResolvedValue(null as never)
    vi.spyOn(extension as never, 'ensureProvisioned' as never).mockResolvedValue(
      undefined as never
    )
    const spawn = vi
      .spyOn(extension as never, 'startEngine' as never)
      .mockResolvedValue(undefined as never)
    await extension['ensureEngineReady']()
    expect(spawn).toHaveBeenCalled()
  })
})

describe('refreshEnginePreset embedding slot reservation', () => {
  let extension: llamacpp_extension

  const setupRunningEngine = (opts: {
    userModelsMax: number
    embeddingCount: number
  }) => {
    extension = newExtension()
    extension['config'] = { models_max: opts.userModelsMax } as never
    return (async () => {
      // A running worker is what get_engine_info reports, not what the
      // extension last cached: that command is where a worker that died is
      // noticed, so getEngineInfo() always asks it.
      const { getEngineInfo } = await import('@janhq/tauri-plugin-llamacpp-api')
      vi.mocked(getEngineInfo).mockResolvedValue({
        port: 12345,
        api_key: 'key',
        pid: 1234,
        models: [],
      })
      const { generatePreset } = await import('../preset')
      vi.mocked(generatePreset).mockResolvedValue({
        path: '/p/router.preset.ini',
        embeddingCount: opts.embeddingCount,
      })
      const { getJanDataFolderPath } = await import('@janhq/core')
      vi.mocked(getJanDataFolderPath).mockResolvedValue('/jan')
      vi.spyOn(extension, 'getProviderPath').mockResolvedValue('/jan/llamacpp')
      const startEngine = vi
        .spyOn(extension as never, 'startEngine' as never)
        .mockResolvedValue(undefined as never)
      const { reloadEngineModels } = await import(
        '@janhq/tauri-plugin-llamacpp-api'
      )
      vi.mocked(reloadEngineModels).mockResolvedValue({
        added: [],
        changed: [],
        removed: [],
        kept: [],
        models_max: 1,
      })
      return { startEngine, reloadEngineModels: vi.mocked(reloadEngineModels) }
    })()
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  // The router fixed models_max at spawn, so this case had to cold-restart and
  // evict the model the user was talking to. The worker resizes in place.
  it('reloads rather than restarting when an embedder appears', async () => {
    const { startEngine, reloadEngineModels } = await setupRunningEngine({
      userModelsMax: 1,
      embeddingCount: 1,
    })
    await extension['refreshEnginePreset']()
    expect(startEngine).not.toHaveBeenCalled()
    expect(reloadEngineModels).toHaveBeenCalledWith(
      '/p/router.preset.ini',
      2,
      expect.any(Number)
    )
  })

  it('reloads when the embedding bonus is unchanged', async () => {
    const { startEngine, reloadEngineModels } = await setupRunningEngine({
      userModelsMax: 1,
      embeddingCount: 0,
    })
    await extension['refreshEnginePreset']()
    expect(startEngine).not.toHaveBeenCalled()
    expect(reloadEngineModels).toHaveBeenCalledWith(
      '/p/router.preset.ini',
      1,
      expect.any(Number)
    )
  })

  // 0 means unlimited, so the +1 bonus must not turn it into a cap of 1.
  it('keeps models_max unlimited rather than adding the bonus to it', async () => {
    const { reloadEngineModels } = await setupRunningEngine({
      userModelsMax: 0,
      embeddingCount: 1,
    })
    await extension['refreshEnginePreset']()
    expect(reloadEngineModels).toHaveBeenCalledWith(
      '/p/router.preset.ini',
      0,
      expect.any(Number)
    )
  })

  it('falls back to a restart when the live reload fails', async () => {
    const { startEngine, reloadEngineModels } = await setupRunningEngine({
      userModelsMax: 1,
      embeddingCount: 1,
    })
    reloadEngineModels.mockRejectedValue(new Error('worker gone'))
    await extension['refreshEnginePreset']()
    expect(startEngine).toHaveBeenCalledTimes(1)
  })
})

// The setup screen has been answered, the embedder bootstrap has not run.
const withSetupConsent = () =>
  vi
    .mocked(getBackendSetting)
    .mockImplementation(async (key: string) =>
      key === 'llamacpp-first-run-setup-started' ? 'true' : null
    )

describe('bootstrapDefaultEmbedder', () => {
  let extension: llamacpp_extension

  beforeEach(() => {
    vi.clearAllMocks()
    extension = newExtension()
  })

  it('imports the fallback embedder when none is installed, then marks the bootstrap done', async () => {
    withSetupConsent()
    // The install is confirmed by re-listing, so the second call has to reflect
    // the import having landed.
    const list = vi
      .spyOn(extension, 'list')
      .mockResolvedValueOnce([{ id: 'chat-model', embedding: false }] as never)
      .mockResolvedValue([
        { id: 'chat-model', embedding: false },
        { id: 'sentence-transformer-mini', embedding: true },
      ] as never)
    const importSpy = vi
      .spyOn(extension, 'import')
      .mockResolvedValue(undefined as never)

    await extension['bootstrapDefaultEmbedder']()

    expect(list).toHaveBeenCalled()
    expect(importSpy).toHaveBeenCalledWith(
      'sentence-transformer-mini',
      expect.objectContaining({ modelPath: expect.stringContaining('MiniLM') })
    )
    expect(setBackendSetting).toHaveBeenCalledWith(
      'llamacpp-embedder-bootstrapped',
      'true'
    )
  })

  it('skips the download when an embedder is already installed but still marks done', async () => {
    withSetupConsent()
    vi.spyOn(extension, 'list').mockResolvedValue([
      { id: 'custom-embedder', embedding: true },
    ] as never)
    const importSpy = vi.spyOn(extension, 'import')

    await extension['bootstrapDefaultEmbedder']()

    expect(importSpy).not.toHaveBeenCalled()
    expect(setBackendSetting).toHaveBeenCalledWith(
      'llamacpp-embedder-bootstrapped',
      'true'
    )
  })

  it('does nothing when the bootstrap already ran (respects user deletion)', async () => {
    vi.mocked(getBackendSetting).mockResolvedValue('true')
    const list = vi.spyOn(extension, 'list')

    await extension['bootstrapDefaultEmbedder']()

    expect(list).not.toHaveBeenCalled()
    expect(setBackendSetting).not.toHaveBeenCalled()
  })

  it('does not mark done when the download fails, so it retries next launch', async () => {
    withSetupConsent()
    vi.spyOn(extension, 'list').mockResolvedValue([] as never)
    vi.spyOn(extension, 'import').mockRejectedValue(new Error('offline'))

    await expect(
      extension['bootstrapDefaultEmbedder']()
    ).resolves.toBeUndefined()
    expect(setBackendSetting).not.toHaveBeenCalled()
  })

  it('waits for setup consent before downloading the fallback embedder', async () => {
    vi.mocked(getBackendSetting).mockResolvedValue(null)
    const list = vi.spyOn(extension, 'list').mockResolvedValue([] as never)
    const importSpy = vi.spyOn(extension, 'import')

    await extension['bootstrapDefaultEmbedder']()

    expect(list).not.toHaveBeenCalled()
    expect(importSpy).not.toHaveBeenCalled()
    // Not marked done: it has to run once the user consents.
    expect(setBackendSetting).not.toHaveBeenCalled()
  })

  it('downloads it once the setup screen consents, after startup skipped it', async () => {
    const settings = new Map<string, string>()
    vi.mocked(getBackendSetting).mockImplementation(
      async (key: string) => settings.get(key) ?? null
    )
    vi.mocked(setBackendSetting).mockImplementation(
      async (key: string, value: string) => {
        settings.set(key, value)
      }
    )
    vi.spyOn(extension as never, 'startEngine' as never).mockResolvedValue(
      undefined as never
    )
    let installed = false
    vi.spyOn(extension, 'list').mockImplementation(
      async () =>
        (installed
          ? [{ id: 'sentence-transformer-mini', embedding: true }]
          : []) as never
    )
    const importSpy = vi
      .spyOn(extension, 'import')
      .mockImplementation(async () => {
        installed = true
      })

    // Startup provisioning, before the user has answered the setup screen.
    await extension['ensureProvisioned']()
    expect(importSpy).not.toHaveBeenCalled()

    await extension.startFirstRunSetup()

    expect(importSpy).toHaveBeenCalledTimes(1)
    expect(settings.get('llamacpp-embedder-bootstrapped')).toBe('true')
  })
})

describe('verifyEmbeddingModel', () => {
  let extension: llamacpp_extension

  beforeEach(() => {
    vi.clearAllMocks()
    extension = newExtension()
    // The probe is gated on a configured backend, since the router it needs
    // cannot exist before one is selected.
    extension.config = {
      ...(extension.config ?? {}),
      version_backend: 'b6099/linux-cuda-12-common_cpus-x64',
    } as never
    vi.spyOn(extension as never, 'ensureEmbeddingModelLoaded').mockResolvedValue(
      { model_id: 'sentence-transformer-mini', port: 1234 } as never
    )
  })

  const armEmbed = (embedding: unknown) =>
    vi
      .spyOn(extension, 'embed')
      .mockResolvedValue({ data: [{ embedding, index: 0 }] } as never)

  // The startup install failing is the specific, actionable cause; the load
  // error it produces downstream is not.
  it('prefers the bootstrap error over the downstream load error', async () => {
    vi.spyOn(extension as never, 'getEmbedderBootstrapError').mockReturnValue(
      'download failed: HTTP 403' as never
    )
    vi.spyOn(extension as never, 'ensureEmbeddingModelLoaded').mockRejectedValue(
      new Error('model not found in router preset') as never
    )

    const result = await extension.verifyEmbeddingModel()

    expect(result.status).toBe('warning')
    expect(result.error).toBe('download failed: HTTP 403')
  })

  it('reports the model id and dimension of a healthy embedder', async () => {
    armEmbed([0.1, 0.2, 0.3])

    const result = await extension.verifyEmbeddingModel()

    expect(result.status).toBe('ok')
    expect(result.modelId).toBe('sentence-transformer-mini')
    expect(result.dimension).toBe(3)
  })

  it('actually sends a probe request rather than trusting the install', async () => {
    const embed = armEmbed([0.1])

    await extension.verifyEmbeddingModel()

    expect(embed).toHaveBeenCalledTimes(1)
    expect(embed.mock.calls[0][0]).toHaveLength(1)
  })

  it('warns on a degenerate vector that would break cosine similarity', async () => {
    armEmbed([0, 0, 0])

    const result = await extension.verifyEmbeddingModel()

    expect(result.status).toBe('warning')
    expect(result.problem).toBe('degenerate')
  })

  it('warns when the embedder returns no vector at all', async () => {
    armEmbed(undefined)

    const result = await extension.verifyEmbeddingModel()

    expect(result.status).toBe('warning')
    expect(result.problem).toBe('missing')
  })

  // Warn-never-block: a failed probe must not reject and strand onboarding.
  it('reports a load failure as a warning instead of throwing', async () => {
    vi.spyOn(extension as never, 'ensureEmbeddingModelLoaded').mockRejectedValue(
      new Error('router is not running')
    )

    const result = await extension.verifyEmbeddingModel()

    expect(result.status).toBe('warning')
    expect(result.error).toContain('router is not running')
  })

  it('reports a failed embed request as a warning', async () => {
    vi.spyOn(extension, 'embed').mockRejectedValue(new Error('HTTP 400'))

    const result = await extension.verifyEmbeddingModel()

    expect(result.status).toBe('warning')
    expect(result.error).toContain('HTTP 400')
  })
})

describe('verifyGpuOffload', () => {
  let extension: llamacpp_extension

  const arm = async (devices: unknown[], gpus: unknown[] | undefined) => {
    extension = newExtension()
    extension['config'] = {} as never
    vi.spyOn(extension, 'getDevices').mockResolvedValue(devices as never)
    const { getSystemInfo } = await import('@janhq/tauri-plugin-hardware-api')
    vi.mocked(getSystemInfo).mockResolvedValue(
      (gpus === undefined ? undefined : { gpus }) as never
    )
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  // The backend is now read off the device the engine enumerated rather than a
  // setting, so it reports what actually loaded instead of what was chosen.
  it('names the backend from the enumerated device', async () => {
    await arm([{ id: 'CUDA0', name: 'RTX 4090', mem: 24576, free: 24000 }], [{}])
    const result = await extension.verifyGpuOffload()
    expect(result.status).toBe('ok')
    expect(result.backend).toBe('cuda')
    expect(result.gpuExpected).toBe(true)
    expect(result.engineDeviceCount).toBe(1)
  })

  // Metal is implicit on Apple Silicon; it enumerates as a device like any
  // other, so it no longer needs a special case upstream of this.
  it('names metal from an Apple device', async () => {
    await arm([{ id: 'Metal0', name: 'M3 Pro', mem: 1, free: 1 }], [{}])
    expect((await extension.verifyGpuOffload()).backend).toBe('metal')
  })

  it('passes a machine with no GPU at all', async () => {
    await arm([], [])
    const result = await extension.verifyGpuOffload()
    expect(result.status).toBe('ok')
    expect(result.gpuExpected).toBe(false)
    expect(result.backend).toBe('')
    expect(result.reason).toBeUndefined()
  })

  // A host device is not where layers run: an engine that lists only BLAS next
  // to a present GPU has not loaded the GPU, so the offload check must warn
  // instead of counting BLAS as a device.
  it('warns when the engine lists only a host device next to a GPU', async () => {
    await arm([{ id: 'BLAS', name: 'Accelerate', mem: 0, free: 0 }], [{}])
    const result = await extension.verifyGpuOffload()
    expect(result.status).toBe('warning')
    expect(result.reason).toBe('runtimeUnreachable')
    expect(result.engineDeviceCount).toBe(0)
  })

  it('counts only the accelerators when host devices are listed too', async () => {
    await arm(
      [
        { id: 'BLAS', name: 'Accelerate', mem: 0, free: 0 },
        { id: 'MTL0', name: 'M3 Pro', mem: 1, free: 1 },
      ],
      [{}]
    )
    const result = await extension.verifyGpuOffload()
    expect(result.status).toBe('ok')
    expect(result.engineDeviceCount).toBe(1)
  })

  // The one actionable failure: the GPU is there but the engine cannot see it.
  it('warns when a present GPU is invisible to the engine', async () => {
    await arm([], [{}])
    const result = await extension.verifyGpuOffload()
    expect(result.status).toBe('warning')
    expect(result.reason).toBe('runtimeUnreachable')
  })

  it('survives hardware detection returning nothing', async () => {
    await arm([], undefined)
    const result = await extension.verifyGpuOffload()
    expect(result.status).toBe('ok')
    expect(result.gpuExpected).toBe(false)
  })

  // Without a device list there is no basis for a reason code, so the raw cause
  // is reported rather than a guess between "no GPU" and "unreachable GPU".
  it('reports the raw error when the device probe throws', async () => {
    extension = newExtension()
    extension['config'] = {} as never
    vi.spyOn(extension, 'getDevices').mockRejectedValue(new Error('no worker'))
    const result = await extension.verifyGpuOffload()
    expect(result.status).toBe('warning')
    expect(result.error).toContain('no worker')
    expect(result.reason).toBeUndefined()
  })
})

describe('bootstrapDefaultEmbedder failure reporting', () => {
  let extension: llamacpp_extension

  beforeEach(() => {
    vi.clearAllMocks()
    extension = newExtension()
  })

  it('records why the bootstrap failed instead of only logging it', async () => {
    withSetupConsent()
    vi.spyOn(extension, 'list').mockResolvedValue([] as never)
    vi.spyOn(extension, 'import').mockRejectedValue(new Error('offline'))

    await extension['bootstrapDefaultEmbedder']()

    expect(extension.getEmbedderBootstrapError()).toContain('offline')
  })

  it('leaves no error recorded on success', async () => {
    withSetupConsent()
    vi.spyOn(extension, 'list').mockResolvedValue([
      { id: 'e', embedding: true },
    ] as never)

    await extension['bootstrapDefaultEmbedder']()

    expect(extension.getEmbedderBootstrapError()).toBeUndefined()
  })

  it('clears a previous error once a later attempt succeeds', async () => {
    withSetupConsent()
    vi.spyOn(extension, 'list').mockResolvedValue([] as never)
    vi.spyOn(extension, 'import').mockRejectedValue(new Error('offline'))
    await extension['bootstrapDefaultEmbedder']()
    expect(extension.getEmbedderBootstrapError()).toBeDefined()

    vi.spyOn(extension, 'import').mockResolvedValue(undefined as never)
    vi.spyOn(extension, 'list').mockResolvedValue([
      { id: 'sentence-transformer-mini', embedding: true },
    ] as never)
    await extension['bootstrapDefaultEmbedder']()

    expect(extension.getEmbedderBootstrapError()).toBeUndefined()
  })

  // A cancelled download resolves without throwing. Trusting that resolution
  // marked the one-shot bootstrap done for a model that was never installed, so
  // it never retried and the embedder stayed permanently missing.
  it('does not mark done when the import resolves without installing anything', async () => {
    withSetupConsent()
    vi.spyOn(extension, 'list').mockResolvedValue([] as never)
    const importSpy = vi
      .spyOn(extension, 'import')
      .mockResolvedValue(undefined as never)

    await extension['bootstrapDefaultEmbedder']()

    expect(importSpy).toHaveBeenCalled()
    expect(setBackendSetting).not.toHaveBeenCalled()
    expect(extension.getEmbedderBootstrapError()).toContain('did not complete')
  })
})

describe('reportMissingLibrariesFromError', () => {
  let extension: llamacpp_extension

  beforeEach(() => {
    vi.clearAllMocks()
    extension = newExtension()
    extension['config'] = {
      version_backend: 'b9145/linux-cuda-12-common_cpus-x64',
    } as never
  })

  const emitted = async () => {
    const { events } = await import('@janhq/core')
    return vi.mocked(events.emit)
  }

  // Reuses the dependency dialog a failed static verification raises, instead
  // of leaving the user with a generic process error.
  it('raises the dependency dialog for a launch-time missing library', async () => {
    extension['reportMissingLibrariesFromError']({
      code: 'MISSING_SHARED_LIBRARY',
      missing_libraries: ['libcudart.so.12'],
    })

    // There is no selected variant to name any more, so the backend is
    // inferred from the library that failed to resolve.
    expect(await emitted()).toHaveBeenCalledWith(
      'onBackendVerificationFailed',
      {
        backend: 'cuda',
        missingLibraries: ['libcudart.so.12'],
      }
    )
  })

  it('infers vulkan from a vulkan loader failure', async () => {
    extension['reportMissingLibrariesFromError']({
      code: 'MISSING_SHARED_LIBRARY',
      missing_libraries: ['libvulkan.so.1'],
    })

    expect(await emitted()).toHaveBeenCalledWith(
      'onBackendVerificationFailed',
      { backend: 'vulkan', missingLibraries: ['libvulkan.so.1'] }
    )
  })

  // An unrecognised library still raises the dialog: the library name is the
  // actionable part, and withholding it would leave the user with nothing.
  it('still reports a library it cannot attribute to a backend', async () => {
    extension['reportMissingLibrariesFromError']({
      code: 'MISSING_SHARED_LIBRARY',
      missing_libraries: ['libsomething.so.3'],
    })

    expect(await emitted()).toHaveBeenCalledWith(
      'onBackendVerificationFailed',
      { backend: '', missingLibraries: ['libsomething.so.3'] }
    )
  })

  it('ignores unrelated launch failures', async () => {
    extension['reportMissingLibrariesFromError']({
      code: 'MODEL_LOAD_FAILED',
      details: 'something else',
    })

    expect(await emitted()).not.toHaveBeenCalled()
  })

  // Nothing actionable to show, so the dialog would be an empty dead end.
  it('stays silent when no library name could be parsed', async () => {
    extension['reportMissingLibrariesFromError']({
      code: 'MISSING_SHARED_LIBRARY',
    })

    expect(await emitted()).not.toHaveBeenCalled()
  })

  it('tolerates a non-error value', async () => {
    extension['reportMissingLibrariesFromError'](undefined)
    extension['reportMissingLibrariesFromError']('boom')

    expect(await emitted()).not.toHaveBeenCalled()
  })
})

describe('createDownloadTaskId', () => {
  let extension: llamacpp_extension

  beforeEach(() => {
    vi.clearAllMocks()
    extension = newExtension()
  })

  const taskId = (modelId: string) =>
    extension['createDownloadTaskId'](modelId) as string

  // The id becomes the Tauri event name `download-<taskId>`, which rejects dots.
  it('contains no dots', () => {
    expect(taskId('Jan-v3.5-4B-Q4_K_XL')).not.toContain('.')
  })

  // Truncating at the first dot collapsed every quant of a dotted model name onto
  // one id. Rust cancels an in-flight task whose id repeats and deletes its
  // partial file, so downloading one quant destroyed another's.
  it('keeps quants of the same dotted model distinct', () => {
    expect(taskId('Jan-v3.5-4B-Q4_K_XL')).not.toBe(
      taskId('Jan-v3.5-4B-Q8_0')
    )
  })

  it('keeps different versions of the same family distinct', () => {
    expect(taskId('Jan-v3.5-4B-Q4_K_XL')).not.toBe(
      taskId('Jan-v3.6-4B-Q4_K_XL')
    )
  })

  it('namespaces by provider and preserves the rest of the id', () => {
    expect(taskId('some/model-q4_k_m')).toBe('llamacpp/some/model-q4_k_m')
  })

  it('is stable for the same model id', () => {
    expect(taskId('Jan-v3.5-4B-Q4_K_XL')).toBe(taskId('Jan-v3.5-4B-Q4_K_XL'))
  })
})

describe('import deduplication', () => {
  let extension: llamacpp_extension

  beforeEach(() => {
    vi.clearAllMocks()
    extension = newExtension()
  })

  // Two callers racing on one model both passed the model.yml guard and then
  // registered the same download task id, which Rust resolves by cancelling the
  // first and deleting its partial file.
  it('joins a concurrent import of the same model', async () => {
    let release: (() => void) | undefined
    const runImport = vi
      .spyOn(extension as never, 'runImport')
      .mockImplementation(
        () => new Promise<void>((resolve) => (release = resolve)) as never
      )

    const first = extension.import('m', { modelPath: 'u' } as never)
    const second = extension.import('m', { modelPath: 'u' } as never)

    expect(runImport).toHaveBeenCalledTimes(1)
    release?.()
    await Promise.all([first, second])
  })

  it('does not join imports of different models', async () => {
    const runImport = vi
      .spyOn(extension as never, 'runImport')
      .mockResolvedValue(undefined as never)

    await Promise.all([
      extension.import('a', { modelPath: 'u' } as never),
      extension.import('b', { modelPath: 'u' } as never),
    ])

    expect(runImport).toHaveBeenCalledTimes(2)
  })

  it('allows a fresh import once the previous one settled', async () => {
    const runImport = vi
      .spyOn(extension as never, 'runImport')
      .mockResolvedValue(undefined as never)

    await extension.import('m', { modelPath: 'u' } as never)
    await extension.import('m', { modelPath: 'u' } as never)

    expect(runImport).toHaveBeenCalledTimes(2)
  })

  // Both callers asked for the same work, so both must see it fail -- and the
  // slot has to clear so a retry is possible.
  it('rejects every joined caller and clears the slot', async () => {
    const runImport = vi
      .spyOn(extension as never, 'runImport')
      .mockRejectedValue(new Error('offline') as never)

    const first = extension.import('m', { modelPath: 'u' } as never)
    const second = extension.import('m', { modelPath: 'u' } as never)

    await expect(first).rejects.toThrow('offline')
    await expect(second).rejects.toThrow('offline')
    expect(runImport).toHaveBeenCalledTimes(1)

    runImport.mockResolvedValue(undefined as never)
    await extension.import('m', { modelPath: 'u' } as never)
    expect(runImport).toHaveBeenCalledTimes(2)
  })
})

describe('embedding readiness during the first-run fetch', () => {
  let extension: llamacpp_extension

  beforeEach(() => {
    vi.clearAllMocks()
    extension = newExtension()
    extension['config'] = {} as never
  })

  // The old gate keyed off "no backend selected yet", which happened to cover
  // this window. With the engine bundled that proxy is gone, so a normal
  // first-run download was being reported as a failed embedding check --
  // a warning on the onboarding checklist for nothing being wrong.
  it('reports pending while the embedder is downloading, not a warning', async () => {
    extension['embedderBootstrapping'] = true
    const load = vi.spyOn(
      extension as never,
      'ensureEmbeddingModelLoaded' as never
    )

    const report = await extension.verifyEmbeddingModel()

    expect(report.status).toBe('ok')
    expect(report.pending).toBe(true)
    // Probing mid-download would fail on a model that is simply not there yet.
    expect(load).not.toHaveBeenCalled()
  })

  it('reports a real failure once the fetch is done', async () => {
    extension['embedderBootstrapping'] = false
    vi.spyOn(
      extension as never,
      'ensureEmbeddingModelLoaded' as never
    ).mockRejectedValue(new Error('no embedder') as never)

    const report = await extension.verifyEmbeddingModel()

    expect(report.status).toBe('warning')
    expect(report.pending).toBeUndefined()
    expect(report.error).toContain('no embedder')
  })
})

describe('forgetThreadCache', () => {
  let extension: llamacpp_extension

  beforeEach(() => {
    vi.clearAllMocks()
    extension = newExtension()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  // The worker resolves state file names against slot-save-path, so erasing
  // has to name the very directory the preset named. On Windows the provider
  // path is extended (`\\?\C:\...`), where a `/` is a literal name character
  // rather than a separator.
  it('erases from the directory the preset names, on a Windows provider path', async () => {
    const { getJanDataFolderPath, joinPath } = await import('@janhq/core')
    const { eraseThreadSlotState } = await import(
      '@janhq/tauri-plugin-llamacpp-api'
    )
    const { threadCacheDir } = await import('../preset')
    const providerPath = '\\\\?\\C:\\Users\\u\\AppData\\Roaming\\Jan-nightly\\data\\llamacpp'

    vi.mocked(getJanDataFolderPath).mockResolvedValue(
      '\\\\?\\C:\\Users\\u\\AppData\\Roaming\\Jan-nightly\\data'
    )
    vi.mocked(joinPath).mockResolvedValue(providerPath)

    await extension.forgetThreadCache('t1')

    expect(eraseThreadSlotState).toHaveBeenCalledWith({
      threadId: 't1',
      cacheDir: threadCacheDir(providerPath),
    })
    expect(
      vi.mocked(eraseThreadSlotState).mock.calls[0][0].cacheDir
    ).not.toContain('/')
  })
})

describe('reconcileEngineDevices', () => {
  const ECO = [{ id: 'Vulkan0', name: 'Intel UHD', mem: 100, free: 90 }]
  const HYBRID = [
    ...ECO,
    { id: 'CUDA0', name: 'NVIDIA RTX 4060 Laptop', mem: 8000, free: 7000 },
  ]
  let extension: llamacpp_extension

  // The worker reported only the iGPU when it started.
  const startedInEcoMode = async () => {
    vi.mocked(api.getEngineInfo).mockResolvedValue({
      port: 39271,
      api_key: 'k',
      pid: 1234,
      models: [],
      devices: ECO.map(({ id, name }) => ({ id, name })),
    })
    vi.mocked(api.engineDevices).mockResolvedValue(ECO as never)
    vi.mocked(api.beginEngineRestart).mockResolvedValue(true)
    vi.mocked(api.endEngineRestart).mockResolvedValue(undefined)
    vi.mocked(api.stopEngine).mockResolvedValue(undefined)
    extension = newExtension()
    // Standing in for the real spawn, which the plugin does.
    return vi
      .spyOn(extension as never, 'runStartEngine' as never)
      .mockResolvedValue(undefined as never)
  }

  beforeEach(() => vi.clearAllMocks())

  it('restarts once a GPU has appeared, so the next load can use it', async () => {
    const spawn = await startedInEcoMode()
    vi.mocked(api.engineDevices).mockResolvedValue(HYBRID as never)

    expect(await extension.reconcileEngineDevices()).toBe('restarted')
    expect(api.stopEngine).toHaveBeenCalledTimes(1)
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it('leaves the engine alone when the devices are the same', async () => {
    const spawn = await startedInEcoMode()
    // Free memory moves constantly; it must not count as a change.
    vi.mocked(api.engineDevices).mockResolvedValue([
      { ...ECO[0], free: 12 },
    ] as never)

    expect(await extension.reconcileEngineDevices()).toBe('unchanged')
    expect(api.stopEngine).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
  })

  it('never interrupts a generation in flight', async () => {
    const spawn = await startedInEcoMode()
    vi.mocked(api.engineDevices).mockResolvedValue(HYBRID as never)
    vi.mocked(api.beginEngineRestart).mockResolvedValue(false)

    expect(await extension.reconcileEngineDevices()).toBe('busy')
    expect(api.stopEngine).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
  })

  it('never interrupts a model that is still loading', async () => {
    await startedInEcoMode()
    vi.mocked(api.engineDevices).mockResolvedValue(HYBRID as never)
    const inFlight = Promise.withResolvers<SessionInfo>()
    const loading = extension as unknown as {
      loadingModels: Map<string, Promise<SessionInfo>>
    }
    loading.loadingModels.set('m', inFlight.promise)

    expect(await extension.reconcileEngineDevices()).toBe('busy')
    expect(api.stopEngine).not.toHaveBeenCalled()
  })

  it('does nothing when no engine is running', async () => {
    await startedInEcoMode()
    vi.mocked(api.getEngineInfo).mockResolvedValue(null as never)
    vi.mocked(api.engineDevices).mockResolvedValue(HYBRID as never)

    expect(await extension.reconcileEngineDevices()).toBe('unchanged')
    expect(api.stopEngine).not.toHaveBeenCalled()
  })

  it('does not restart on a failed enumeration, since that says nothing about GPUs', async () => {
    await startedInEcoMode()
    vi.mocked(api.engineDevices).mockRejectedValue(new Error('timed out'))

    expect(await extension.reconcileEngineDevices()).toBe('unchanged')
    expect(api.stopEngine).not.toHaveBeenCalled()
  })

  // The native side holds requests back for as long as a restart it agreed to is
  // open, so it has to hear about the end however the restart goes.
  it('releases native requests after a restart, once the new worker is up', async () => {
    const spawn = await startedInEcoMode()
    vi.mocked(api.engineDevices).mockResolvedValue(HYBRID as never)

    expect(await extension.reconcileEngineDevices()).toBe('restarted')
    expect(api.endEngineRestart).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.endEngineRestart).mock.invocationCallOrder[0]).toBeGreaterThan(
      spawn.mock.invocationCallOrder[0]
    )
  })

  it('releases native requests even when stopping the worker fails', async () => {
    const spawn = await startedInEcoMode()
    vi.mocked(api.engineDevices).mockResolvedValue(HYBRID as never)
    vi.mocked(api.stopEngine).mockRejectedValue(new Error('stop failed'))

    await expect(extension.reconcileEngineDevices()).rejects.toThrow('stop failed')
    expect(api.endEngineRestart).toHaveBeenCalledTimes(1)
    expect(spawn).not.toHaveBeenCalled()
  })

  it('releases native requests even when the new worker will not start', async () => {
    const spawn = await startedInEcoMode()
    vi.mocked(api.engineDevices).mockResolvedValue(HYBRID as never)
    spawn.mockRejectedValue(new Error('spawn failed'))

    await expect(extension.reconcileEngineDevices()).rejects.toThrow('spawn failed')
    expect(api.endEngineRestart).toHaveBeenCalledTimes(1)
  })

  it('does not release anything it never claimed', async () => {
    await startedInEcoMode()
    vi.mocked(api.engineDevices).mockResolvedValue(HYBRID as never)
    vi.mocked(api.beginEngineRestart).mockResolvedValue(false)

    expect(await extension.reconcileEngineDevices()).toBe('busy')
    expect(api.endEngineRestart).not.toHaveBeenCalled()
  })

  // The worker reports what it initialised, so the baseline cannot be skewed by
  // when this page happened to enumerate: a GPU that showed up after the worker
  // started but before the first comparison is still a change.
  it('compares against what the worker reported, however late the first check is', async () => {
    const spawn = await startedInEcoMode()
    vi.mocked(api.engineDevices).mockResolvedValue(HYBRID as never)
    // The first enumeration this page ever makes already sees the dGPU.
    expect(await extension.reconcileEngineDevices()).toBe('restarted')
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it('treats "no GPU" as a baseline, so a GPU appearing is a change', async () => {
    const spawn = await startedInEcoMode()
    vi.mocked(api.getEngineInfo).mockResolvedValue({
      port: 39271,
      api_key: 'k',
      pid: 1234,
      models: [],
      devices: [],
    })
    vi.mocked(api.engineDevices).mockResolvedValue(HYBRID as never)

    expect(await extension.reconcileEngineDevices()).toBe('restarted')
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it('leaves a worker alone that did not report its devices', async () => {
    const spawn = await startedInEcoMode()
    vi.mocked(api.getEngineInfo).mockResolvedValue({
      port: 39271,
      api_key: 'k',
      pid: 1234,
      models: [],
      devices: null,
    })
    vi.mocked(api.engineDevices).mockResolvedValue(HYBRID as never)

    expect(await extension.reconcileEngineDevices()).toBe('unchanged')
    expect(api.stopEngine).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
  })

  // The reporter's log shows the dGPU absent from the engine on 9 of 21 starts.
  // Waiting for a visit to Settings > Hardware leaves every other load on the
  // iGPU, so the load itself has to notice.
  describe('before a model load', () => {
    const session = { model_id: 'm', pid: 1, port: 2, api_key: 'k' }

    const arm = async () => {
      const spawn = await startedInEcoMode()
      vi.spyOn(extension as never, 'findSessionByModel' as never).mockResolvedValue(
        null as never
      )
      vi.spyOn(extension as never, 'ensureEngineReady' as never).mockResolvedValue(
        undefined as never
      )
      vi.spyOn(
        extension as never,
        'evictChatIfAtCapacity' as never
      ).mockResolvedValue(undefined as never)
      vi.mocked(api.loadLlamaModel).mockResolvedValue(session as never)
      return spawn
    }

    it('restarts an idle engine first, so the model lands on the GPU that appeared', async () => {
      const spawn = await arm()
      vi.mocked(api.engineDevices).mockResolvedValue(HYBRID as never)

      await extension.load('m')

      expect(api.stopEngine).toHaveBeenCalledTimes(1)
      expect(spawn).toHaveBeenCalledTimes(1)
      // The model must go to the new engine, not the one that was stopped.
      expect(
        vi.mocked(api.stopEngine).mock.invocationCallOrder[0]
      ).toBeLessThan(vi.mocked(api.loadLlamaModel).mock.invocationCallOrder[0])
      expect(spawn.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(api.loadLlamaModel).mock.invocationCallOrder[0]
      )
    })

    it('leaves the engine alone when the devices are unchanged', async () => {
      const spawn = await arm()

      await extension.load('m')

      expect(api.stopEngine).not.toHaveBeenCalled()
      expect(spawn).not.toHaveBeenCalled()
      expect(api.loadLlamaModel).toHaveBeenCalledTimes(1)
    })

    it('still loads, on the running engine, while another model is loading', async () => {
      const spawn = await arm()
      vi.mocked(api.engineDevices).mockResolvedValue(HYBRID as never)
      const inFlight = Promise.withResolvers<SessionInfo>()
      const loading = extension as unknown as {
        loadingModels: Map<string, Promise<SessionInfo>>
      }
      loading.loadingModels.set('other', inFlight.promise)

      await extension.load('m')

      expect(api.stopEngine).not.toHaveBeenCalled()
      expect(spawn).not.toHaveBeenCalled()
      expect(api.loadLlamaModel).toHaveBeenCalledTimes(1)
    })

    it('still loads when the enumeration itself fails', async () => {
      await arm()
      vi.mocked(api.engineDevices).mockRejectedValue(new Error('timed out'))

      await extension.load('m')

      expect(api.stopEngine).not.toHaveBeenCalled()
      expect(api.loadLlamaModel).toHaveBeenCalledTimes(1)
    })
  })

  // The restart stops a worker that a request may already hold the port of, so
  // the worker's own idle check is not enough: it only sees requests the worker
  // has admitted. Requests lease the engine from before they resolve a session.
  describe('requests using the engine', () => {
    const session = { model_id: 'm', pid: 1, port: 2, api_key: 'k' }
    const request = { model: 'm', messages: [] } as never

    const armChat = async () => {
      const spawn = await startedInEcoMode()
      vi.mocked(api.engineDevices).mockResolvedValue(HYBRID as never)
      const ensureSession = vi
        .spyOn(extension as never, 'ensureHealthySession' as never)
        .mockResolvedValue(session as never)
      return { spawn, ensureSession }
    }

    // Chat and embeddings go out through the no-proxy client, not global fetch.
    beforeEach(() => loopbackFetch.mockReset())

    it('are not cut off by a restart while one is in flight, even if the worker looks idle', async () => {
      const { spawn } = await armChat()
      const reply = Promise.withResolvers<Response>()
      loopbackFetch.mockReturnValue(reply.promise)

      const chat = extension.chat(request)
      await vi.waitFor(() => expect(loopbackFetch).toHaveBeenCalled())

      expect(await extension.reconcileEngineDevices()).toBe('busy')
      expect(api.stopEngine).not.toHaveBeenCalled()

      reply.resolve({ ok: true, json: async () => ({ id: 'c' }) } as Response)
      await chat

      expect(await extension.reconcileEngineDevices()).toBe('restarted')
      expect(spawn).toHaveBeenCalledTimes(1)
    })

    it('wait for a restart under way and then use the new engine', async () => {
      const { spawn, ensureSession } = await armChat()
      loopbackFetch.mockResolvedValue({ ok: true, json: async () => ({}) })
      const stopped = Promise.withResolvers<void>()
      vi.mocked(api.stopEngine).mockReturnValue(stopped.promise)

      const restart = extension.reconcileEngineDevices()
      await vi.waitFor(() => expect(api.stopEngine).toHaveBeenCalled())
      // Asked while the restart is stopping the worker. Admitted straight away,
      // it would resolve the port of the worker being stopped, so the session
      // must only be resolved once the new worker is up.
      const chat = extension.chat(request)

      stopped.resolve()
      expect(await restart).toBe('restarted')
      await chat

      expect(spawn.mock.invocationCallOrder[0]).toBeLessThan(
        ensureSession.mock.invocationCallOrder[0]
      )
    })

    it('keep the engine for as long as a stream is being read', async () => {
      const { spawn } = await armChat()
      vi.spyOn(extension as never, 'handleStreamingResponse' as never).mockImplementation(
        async function*() {
          yield { id: '1' }
          yield { id: '2' }
        } as never
      )

      const stream = (await extension.chat({
        ...(request as object),
        stream: true,
      } as never)) as AsyncIterable<unknown>
      // Returned, not read: the caller still holds the port.
      expect(await extension.reconcileEngineDevices()).toBe('busy')

      const seen: unknown[] = []
      for await (const chunk of stream) seen.push(chunk)
      expect(seen).toHaveLength(2)

      expect(await extension.reconcileEngineDevices()).toBe('restarted')
      expect(spawn).toHaveBeenCalledTimes(1)
    })

    it('let go of the engine when a reader stops a stream early', async () => {
      await armChat()
      vi.spyOn(extension as never, 'handleStreamingResponse' as never).mockImplementation(
        async function*() {
          yield { id: '1' }
          yield { id: '2' }
        } as never
      )

      const stream = (await extension.chat({
        ...(request as object),
        stream: true,
      } as never)) as AsyncIterable<unknown>
      for await (const _chunk of stream) break

      expect(await extension.reconcileEngineDevices()).toBe('restarted')
    })

    // An abort that happened before the stream was handed over fires no event
    // the listener will ever see, and a stream nobody reads never releases.
    it('let go of the engine for a stream whose request was already aborted', async () => {
      await armChat()
      vi.spyOn(extension as never, 'handleStreamingResponse' as never).mockImplementation(
        async function*() {
          yield { id: '1' }
        } as never
      )
      const controller = new AbortController()
      controller.abort()

      // Returned and dropped, never read.
      await extension.chat(
        { ...(request as object), stream: true } as never,
        controller
      )

      expect(await extension.reconcileEngineDevices()).toBe('restarted')
    })

    it('let go of the engine when the request fails', async () => {
      const { ensureSession } = await armChat()
      ensureSession.mockRejectedValue(new Error('model not loaded'))

      await expect(extension.chat(request)).rejects.toThrow('model not loaded')

      expect(await extension.reconcileEngineDevices()).toBe('restarted')
    })

    // Settings > Hardware > Refresh and a model load can both ask at once. The
    // second must not raise its own gate over the first's and clear it on its
    // way out while the first is still deciding.
    it('are not admitted while an earlier restart is still deciding, however many ask', async () => {
      const { spawn, ensureSession } = await armChat()
      loopbackFetch.mockResolvedValue({ ok: true, json: async () => ({}) })
      const idle = Promise.withResolvers<boolean>()
      vi.mocked(api.beginEngineRestart)
        .mockReturnValueOnce(idle.promise)
        .mockResolvedValue(false)

      const first = extension.reconcileEngineDevices('m')
      await vi.waitFor(() => expect(api.beginEngineRestart).toHaveBeenCalledTimes(1))
      const second = extension.reconcileEngineDevices()
      // Let everything that can settle without the first's idle answer settle.
      // Unqueued, that is the whole of the second one, which returns busy and
      // clears the gate the first still needs.
      for (let i = 0; i < 50; i++) await Promise.resolve()
      const chat = extension.chat(request)

      idle.resolve(true)
      expect(await first).toBe('restarted')
      await second
      await chat

      expect(spawn.mock.invocationCallOrder[0]).toBeLessThan(
        ensureSession.mock.invocationCallOrder[0]
      )
    })

    it('keep the engine for every batch of an embedding', async () => {
      await armChat()
      vi.spyOn(extension as never, 'ensureEmbeddingModelLoaded' as never).mockResolvedValue(
        session as never
      )
      vi.spyOn(extension as never, 'embedBatchBudget' as never).mockResolvedValue(
        512 as never
      )
      const reply = Promise.withResolvers<Response>()
      loopbackFetch.mockReturnValue(reply.promise)

      const embedding = extension.embed(['a'])
      await vi.waitFor(() => expect(loopbackFetch).toHaveBeenCalled())

      expect(await extension.reconcileEngineDevices()).toBe('busy')

      reply.resolve({
        ok: true,
        json: async () => ({ data: [{ embedding: [0.1], index: 0 }] }),
      } as Response)
      await embedding

      expect(await extension.reconcileEngineDevices()).toBe('restarted')
    })
  })
})

// Jan's requests to its own engine must not be captured by a proxy. reqwest
// reads HTTP(S)_PROXY and the OS proxy and only skips loopback when NO_PROXY
// names it, so each request names a proxy of its own whose no-proxy list
// covers every loopback host (#9352).
describe('engine requests bypass a configured proxy', () => {
  let extension: llamacpp_extension
  const session = {
    model_id: 'test-model',
    pid: 1,
    port: 3000,
    api_key: 'test-key',
  }

  const okJson = (body: unknown) => ({ ok: true, json: async () => body })

  // The host's loopback fetch is what bypasses the proxy (tested in the web
  // app); here it is enough that the request went through it.
  const expectDirect = (urlPart: string) => {
    const call = loopbackFetch.mock.calls.find(([url]) =>
      String(url).includes(urlPart)
    )
    expect(call, `no loopback request to ${urlPart}`).toBeDefined()
    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining(urlPart),
      expect.anything()
    )
  }

  beforeEach(() => {
    vi.clearAllMocks()
    loopbackFetch.mockReset()
    extension = newExtension()
  })

  it('sends the embeddings request direct', async () => {
    vi.spyOn(
      extension as never,
      'ensureEmbeddingModelLoaded' as never
    ).mockResolvedValue(session as never)
    vi.spyOn(extension as never, 'embedBatchBudget' as never).mockResolvedValue(
      512 as never
    )
    loopbackFetch.mockResolvedValue(
      okJson({ data: [{ embedding: [0.1], index: 0 }], usage: {} })
    )

    await extension.embed(['hello'])

    expectDirect('/v1/embeddings')
  })

  it('sends the tokenize request direct', async () => {
    vi.spyOn(
      extension as never,
      'ensureEmbeddingModelLoaded' as never
    ).mockResolvedValue(session as never)
    loopbackFetch.mockResolvedValue(okJson({ tokens: [1, 2, 3] }))

    await expect(extension.countEmbeddingTokens(['hello'])).resolves.toEqual([3])

    expectDirect('/tokenize')
  })

  it('sends the props request direct', async () => {
    vi.spyOn(extension as never, 'getEngineInfo' as never).mockResolvedValue({
      port: 3000,
      apiKey: 'k',
    } as never)
    vi.spyOn(extension as never, 'getLoadedModels' as never).mockResolvedValue([
      'test-model',
    ] as never)
    loopbackFetch.mockResolvedValue(
      okJson({ default_generation_settings: { n_ctx: 4096 } })
    )

    await expect(extension.getModelProps('test-model')).resolves.toMatchObject({
      nCtx: 4096,
    })

    expectDirect('/props')
  })

  it('sends chat requests direct, streaming or not', async () => {
    vi.spyOn(
      extension as never,
      'ensureHealthySession' as never
    ).mockResolvedValue(session as never)
    loopbackFetch.mockResolvedValue({ ok: false, status: 500, json: async () => null })

    const request = {
      model: 'test-model',
      messages: [{ role: 'user', content: 'hi' }],
    }
    await extension.chat({ ...request, stream: false }).catch(() => { })
    expectDirect('/v1/chat/completions')

    loopbackFetch.mockClear()
    const stream = (await extension.chat({
      ...request,
      stream: true,
    })) as AsyncIterable<unknown>
    await stream[Symbol.asyncIterator]()
      .next()
      .catch(() => { })
    expectDirect('/v1/chat/completions')
  })
})
