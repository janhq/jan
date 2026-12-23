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

const customProvider = (model: Partial<Model> = {}) =>
  ({
    provider: 'vllm',
    active: true,
    base_url: 'http://localhost:8000/v1',
    settings: [],
    models: [{ id: 'Qwen4-35B-A3B', capabilities: ['completion'], ...model }],
  }) as ModelProvider

describe('DialogEditModel reasoning control', () => {
  const updateProvider = vi.fn()

  beforeEach(() => {
    updateProvider.mockReset()
    vi.mocked(useModelProvider).mockReturnValue({
      updateProvider,
    } as unknown as ReturnType<typeof useModelProvider>)
  })

  const wire = (name: string) =>
    screen.getByRole('radio', { name: `providers:editModel.reasoningWire.${name}` })

  const save = () => fireEvent.click(screen.getByText('Save Changes'))

  const savedModel = () =>
    (updateProvider.mock.calls[0][1] as ModelProvider).models[0]

  it('saves the template kwarg a custom server reads', () => {
    render(<DialogEditModel provider={customProvider()} modelId="Qwen4-35B-A3B" />)

    fireEvent.click(wire('enable_thinking'))
    save()

    expect(savedModel().reasoning_control).toEqual({ wire: 'enable_thinking' })
  })

  it("starts the levels from the model family and saves the user's", () => {
    render(<DialogEditModel provider={customProvider()} modelId="Qwen4-35B-A3B" />)

    fireEvent.click(wire('reasoning_effort'))
    fireEvent.click(document.getElementById('reasoning-level-xhigh')!)
    save()

    expect(savedModel().reasoning_control).toEqual({
      wire: 'reasoning_effort',
      levels: ['off', 'low', 'high'],
    })
  })

  it('does not offer the section for a local engine', () => {
    render(
      <DialogEditModel
        provider={{ ...customProvider(), provider: 'llamacpp' }}
        modelId="Qwen4-35B-A3B"
      />
    )

    expect(
      screen.queryByText('providers:editModel.reasoning')
    ).not.toBeInTheDocument()
  })
})
