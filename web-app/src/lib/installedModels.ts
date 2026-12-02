import { EngineManager } from '@janhq/core'
import { invoke } from '@tauri-apps/api/core'
import { getServiceHub } from '@/hooks/useServiceHub'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useFavoriteModel } from '@/hooks/useFavoriteModel'
import { runtimeHost, useLocalRuntimes } from '@/hooks/useLocalRuntimes'
import { deleteOllamaModel } from '@/lib/localRuntimes'

export type ModelEngine = 'llamacpp' | 'mlx' | 'ollama' | 'lmstudio'
export const MODEL_ENGINES: ModelEngine[] = ['llamacpp', 'mlx', 'ollama', 'lmstudio']

/** A model on this machine, whichever engine downloaded it. */
export interface InstalledModel {
  key: string
  engine: ModelEngine
  id: string
  name: string
  sizeBytes: number | null
  embedding: boolean
  /** Parameters and quantization, when the engine reports them. */
  detail?: string
  /** Loaded in memory right now. */
  loaded?: boolean
}

/** Models Jane's built-in engines have on disk, with their sizes. */
export async function listBuiltInModels(engine: 'llamacpp' | 'mlx'): Promise<InstalledModel[]> {
  const ext = EngineManager.instance().get(engine) as
    | { list: () => Promise<{ id: string; name?: string; sizeBytes?: number; embedding?: boolean }[]> }
    | undefined
  if (!ext) return []
  const list = (await ext.list()) ?? []
  return list.map((m) => ({
    key: `${engine}::${m.id}`,
    engine,
    id: m.id,
    name: m.name || m.id,
    sizeBytes: m.sizeBytes || null,
    embedding: Boolean(m.embedding),
  }))
}

/** Ollama and LM Studio models, from their last probe. */
export function listRuntimeModels(engine: 'ollama' | 'lmstudio'): InstalledModel[] {
  const state = useLocalRuntimes.getState().runtimes[engine]
  if (!state.running) return []
  return state.models.map((m) => ({
    key: `${engine}::${m.id}`,
    engine,
    id: m.id,
    name: m.displayName,
    sizeBytes: m.sizeBytes,
    embedding: Boolean(m.embedding),
    detail: [m.parameterSize, m.quantization].filter(Boolean).join(' · ') || undefined,
    loaded: m.loaded,
  }))
}

/** Deletes the model's files through the engine that owns them. */
export async function deleteInstalledModel(model: InstalledModel): Promise<void> {
  switch (model.engine) {
    case 'llamacpp':
    case 'mlx':
      await getServiceHub().models().deleteModel(model.id, model.engine)
      useModelProvider.getState().deleteModel(model.id)
      break
    case 'ollama':
      await deleteOllamaModel(model.id, runtimeHost('ollama'))
      await useLocalRuntimes.getState().refresh('ollama')
      break
    case 'lmstudio':
      await invoke('delete_lmstudio_model', { modelKey: model.id })
      await useLocalRuntimes.getState().refresh('lmstudio')
      break
  }
  useFavoriteModel.getState().removeFavorite(model.id)
}
