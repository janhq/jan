import { describe, it, expect, vi, beforeEach } from 'vitest'

const invoke = vi.fn()
const deleteOllamaModel = vi.fn()
const refresh = vi.fn()
const serviceDelete = vi.fn()
const storeDelete = vi.fn()
const removeFavorite = vi.fn()

vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invoke(...a) }))
vi.mock('@janhq/core', () => ({ EngineManager: { instance: () => ({ get: () => undefined }) } }))
vi.mock('@/lib/localRuntimes', () => ({ deleteOllamaModel: (...a: unknown[]) => deleteOllamaModel(...a) }))
vi.mock('@/hooks/useLocalRuntimes', () => ({
  runtimeHost: () => 'http://127.0.0.1:11434',
  useLocalRuntimes: { getState: () => ({ refresh, runtimes: {} }) },
}))
vi.mock('@/hooks/useServiceHub', () => ({
  getServiceHub: () => ({ models: () => ({ deleteModel: serviceDelete }) }),
}))
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: { getState: () => ({ deleteModel: storeDelete }) },
}))
vi.mock('@/hooks/useFavoriteModel', () => ({
  useFavoriteModel: { getState: () => ({ removeFavorite }) },
}))

import { deleteInstalledModel, type InstalledModel } from '../installedModels'

const model = (engine: InstalledModel['engine'], id: string): InstalledModel => ({
  key: `${engine}::${id}`,
  engine,
  id,
  name: id,
  sizeBytes: 1,
  embedding: false,
})

describe('deleteInstalledModel', () => {
  beforeEach(() => vi.clearAllMocks())

  it('asks Ollama to remove its model, then re-lists', async () => {
    await deleteInstalledModel(model('ollama', 'llama3.2:1b'))
    expect(deleteOllamaModel).toHaveBeenCalledWith('llama3.2:1b', 'http://127.0.0.1:11434')
    expect(refresh).toHaveBeenCalledWith('ollama')
    expect(removeFavorite).toHaveBeenCalledWith('llama3.2:1b')
  })

  it('deletes LM Studio files through the backend command', async () => {
    await deleteInstalledModel(model('lmstudio', 'qwen3-4b'))
    expect(invoke).toHaveBeenCalledWith('delete_lmstudio_model', { modelKey: 'qwen3-4b' })
    expect(refresh).toHaveBeenCalledWith('lmstudio')
  })

  it('deletes built-in engine models through the model service', async () => {
    await deleteInstalledModel(model('llamacpp', 'qwen3-4b-Q4_K_M'))
    expect(serviceDelete).toHaveBeenCalledWith('qwen3-4b-Q4_K_M', 'llamacpp')
    expect(storeDelete).toHaveBeenCalledWith('qwen3-4b-Q4_K_M')
  })

  it('does not drop the favorite when deletion fails', async () => {
    deleteOllamaModel.mockRejectedValueOnce(new Error('HTTP 404'))
    await expect(deleteInstalledModel(model('ollama', 'gone'))).rejects.toThrow('HTTP 404')
    expect(removeFavorite).not.toHaveBeenCalled()
  })
})
