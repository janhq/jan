import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { DialogEditModel } from '../dialogs/EditModel'
import { useModelProvider } from '@/hooks/useModelProvider'

vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: vi.fn(),
}))

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

// Render the dialog's content as if it were open.
vi.mock('@/components/ui/dialog', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  )
  return {
    Dialog: Pass,
    DialogContent: Pass,
    DialogDescription: Pass,
    DialogHeader: Pass,
    DialogTitle: Pass,
    DialogTrigger: Pass,
  }
})

const remoteProvider = (model: Partial<Model> = {}) =>
  ({
    provider: 'vllm',
    active: true,
    base_url: 'http://localhost:8000/v1',
    settings: [],
    models: [{ id: 'qwen', capabilities: ['completion'], ...model }],
  }) as ModelProvider

describe('DialogEditModel context window', () => {
  const updateProvider = vi.fn()

  beforeEach(() => {
    updateProvider.mockReset()
    vi.mocked(useModelProvider).mockReturnValue({
      updateProvider,
    } as unknown as ReturnType<typeof useModelProvider>)
  })

  const field = () =>
    screen.getByLabelText('providers:editModel.contextWindow')

  const save = () => fireEvent.click(screen.getByText('Save Changes'))

  const savedModel = () =>
    (updateProvider.mock.calls[0][1] as ModelProvider).models[0]

  it('saves the window set for a remote model', () => {
    render(<DialogEditModel provider={remoteProvider()} modelId="qwen" />)

    expect(field()).toHaveValue(null)
    fireEvent.change(field(), { target: { value: '131072' } })
    save()

    expect(savedModel().context_window).toBe(131072)
  })

  it('clears the window to fall back to the server value', () => {
    render(
      <DialogEditModel
        provider={remoteProvider({ context_window: 65536 })}
        modelId="qwen"
      />
    )

    expect(field()).toHaveValue(65536)
    fireEvent.change(field(), { target: { value: '' } })
    save()

    expect(savedModel().context_window).toBeUndefined()
  })

  it('does not offer the field for a local engine', () => {
    render(
      <DialogEditModel
        provider={{ ...remoteProvider(), provider: 'llamacpp' }}
        modelId="qwen"
      />
    )

    expect(
      screen.queryByLabelText('providers:editModel.contextWindow')
    ).not.toBeInTheDocument()
  })
})
