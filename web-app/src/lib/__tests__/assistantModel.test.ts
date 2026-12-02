import { describe, it, expect, beforeEach } from 'vitest'
import { useModelProvider } from '@/hooks/useModelProvider'
import { applyAssistantModel, preferredModelAvailable } from '../assistantModel'

const provider = (name: string, ids: string[]) =>
  ({ provider: name, active: true, models: ids.map((id) => ({ id })), settings: [] }) as unknown as ModelProvider

describe('applyAssistantModel', () => {
  beforeEach(() => {
    useModelProvider.setState({
      providers: [provider('llamacpp', ['qwen3-4b']), provider('ollama', ['llama3.2:3b'])],
      selectedProvider: 'llamacpp',
      selectedModel: { id: 'qwen3-4b' } as Model,
    })
  })

  it('switches to the preferred local model', () => {
    const switched = applyAssistantModel({ preferred_model: { provider: 'ollama', id: 'llama3.2:3b' } })
    expect(switched).toBe(true)
    expect(useModelProvider.getState().selectedProvider).toBe('ollama')
    expect(useModelProvider.getState().selectedModel?.id).toBe('llama3.2:3b')
  })

  it('keeps the current model when the assistant has none or it was removed', () => {
    expect(applyAssistantModel({})).toBe(false)
    const gone = { preferred_model: { provider: 'ollama', id: 'deleted:1b' } }
    expect(preferredModelAvailable(gone)).toBe(false)
    expect(applyAssistantModel(gone)).toBe(false)
    expect(useModelProvider.getState().selectedModel?.id).toBe('qwen3-4b')
  })
})
