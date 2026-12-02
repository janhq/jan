import { useModelProvider } from '@/hooks/useModelProvider'

/** Engines that run on this machine, listed first when picking a model. */
export const LOCAL_ENGINE_PROVIDERS = ['llamacpp', 'mlx', 'ollama', 'lmstudio']

/** Whether the assistant's preferred model is still installed or configured. */
export function preferredModelAvailable(assistant?: Pick<Assistant, 'preferred_model'>): boolean {
  const pm = assistant?.preferred_model
  if (!pm) return false
  const provider = useModelProvider.getState().getProviderByName(pm.provider)
  return Boolean(provider?.models.some((m) => m.id === pm.id))
}

/**
 * Switches the composer to the assistant's preferred model when it has one
 * that is still available. Returns whether it switched.
 */
export function applyAssistantModel(assistant?: Pick<Assistant, 'preferred_model'>): boolean {
  const pm = assistant?.preferred_model
  if (!pm || !preferredModelAvailable(assistant)) return false
  const { selectedModel, selectedProvider, selectModelProvider } = useModelProvider.getState()
  if (selectedProvider === pm.provider && selectedModel?.id === pm.id) return false
  selectModelProvider(pm.provider, pm.id)
  return true
}
