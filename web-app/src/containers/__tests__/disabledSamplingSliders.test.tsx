import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ParametersSection, type ParametersSectionProps } from '../ParametersSection'
import { SamplerPopover } from '../SamplerPopover'
import AddEditAssistant from '../dialogs/AddEditAssistant'
import { useAssistant } from '@/hooks/useAssistant'

const persistAssistant = vi.hoisted(() => vi.fn())

vi.mock('@/hooks/useServiceHub', () => ({
  getServiceHub: () => ({
    assistants: () => ({ createAssistant: persistAssistant }),
  }),
}))
vi.mock('@/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))
vi.mock('emoji-picker-react', () => ({ default: () => null, Theme: {} }))
vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="#settings">{children}</a>,
}))

const samplingParameters = { temperature: 0, top_p: 0.65 }
const assistant: Assistant = {
  id: 'sampling-fixture',
  name: 'Sampling fixture',
  instructions: 'Synthetic data',
  created_at: 1,
  parameters: samplingParameters,
}

const parameterActions = {
  providers: [{ provider: 'llamacpp' }],
  onToggle: vi.fn(),
  onChange: vi.fn(),
  onRemove: vi.fn(),
} satisfies Omit<ParametersSectionProps, 'params'>

function parameterControls(title: string) {
  const remove = screen.getByRole('button', { name: `Remove ${title}` })
  const row = remove.parentElement?.parentElement
  if (!row) throw new Error(`Missing row for ${title}`)
  const slider = within(row).getByRole('slider')
  const input = within(row).getByRole('textbox')
  return { remove, slider, input }
}

beforeEach(() => {
  vi.clearAllMocks()
  persistAssistant.mockResolvedValue(undefined)
  useAssistant.setState({
    assistants: [assistant],
    currentAssistant: assistant,
    loading: false,
  })
})

describe('disabled sampling sliders', () => {
  it('skips both Top P controls in both tab directions and preserves the value and remove action', async () => {
    const user = userEvent.setup()
    render(<ParametersSection params={samplingParameters} {...parameterActions} />)
    const { slider, input, remove } = parameterControls('Top P')
    const add = screen.getByRole('button', { name: 'Add parameter' })

    expect(slider.closest('[aria-disabled="true"][title]')).toHaveAttribute(
      'title', 'Ignored when Temperature is 0'
    )
    expect(slider).not.toHaveAttribute('tabindex')
    expect(input).toBeDisabled()
    remove.focus()
    await user.tab()
    expect(add).toHaveFocus()
    await user.tab({ shift: true })
    expect(remove).toHaveFocus()

    for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End']) {
      fireEvent.keyDown(slider, { key })
    }
    await user.type(input, '1')
    expect(slider).toHaveAttribute('aria-valuenow', '0.65')
    expect(input).toHaveValue('0.65')
    expect(parameterActions.onChange).not.toHaveBeenCalled()
    await user.keyboard('{Enter}')
    expect(parameterActions.onRemove).toHaveBeenCalledWith('top_p')
  })

  it.each([
    [0, 0, 'Ignored when Temperature is 0', 'Top K', '40'],
    [0.8, 1, 'Controlled by Mirostat', 'Top P', '0.65'],
    [0.8, 1, 'Controlled by Mirostat', 'Top K', '40'],
  ])('applies the existing rule at temperature %s and mirostat %s (%s, %s)', (
    temperature, mirostat, reason, title, value
  ) => {
    render(<ParametersSection
      params={{ temperature, mirostat, top_p: 0.65, top_k: 40 }}
      {...parameterActions}
    />)
    const { slider, input } = parameterControls(title)

    expect(slider.closest('[aria-disabled="true"][title]')).toHaveAttribute('title', reason)
    expect(slider).not.toHaveAttribute('tabindex')
    expect(input).toBeDisabled()
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    expect(slider).toHaveAttribute('aria-valuenow', value)
    expect(parameterActions.onChange).not.toHaveBeenCalled()
  })

  it('handles disablement while focused and displays external updates when disabled and re-enabled', async () => {
    const user = userEvent.setup()
    const settings = (temperature: number, top_p: number) => (
      <ParametersSection params={{ temperature, top_p }} {...parameterActions} />
    )
    const { rerender } = render(settings(0.8, 0.65))
    parameterControls('Top P').remove.focus()
    await user.tab()
    expect(parameterControls('Top P').slider).toHaveFocus()

    rerender(settings(0, 0.65))
    const disabled = parameterControls('Top P')
    expect(disabled.slider).not.toHaveFocus()
    expect(disabled.input).toBeDisabled()
    await user.keyboard('{ArrowRight}{Home}{End}')
    expect(disabled.slider).toHaveAttribute('aria-valuenow', '0.65')
    expect(parameterActions.onChange).not.toHaveBeenCalled()

    rerender(settings(0, 0.72))
    expect(disabled.slider).toHaveAttribute('aria-valuenow', '0.72')
    expect(disabled.input).toHaveValue('0.72')
    rerender(settings(0.8, 0.72))
    const enabled = parameterControls('Top P')
    expect(enabled.input).toBeEnabled()
    expect(enabled.input).toHaveValue('0.72')
    enabled.remove.focus()
    await user.tab()
    expect(enabled.slider).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(parameterActions.onChange).toHaveBeenLastCalledWith('top_p', 0.73)
    fireEvent.change(enabled.input, { target: { value: '0.55' } })
    expect(parameterActions.onChange).toHaveBeenLastCalledWith('top_p', 0.55)
  })

  it('saves the original disabled Top P, then saves an edit after re-enabling it', async () => {
    const user = userEvent.setup()
    const editor = (initialData: Assistant, open: boolean) => (
      <AddEditAssistant
        open={open}
        editingKey={initialData.id}
        initialData={initialData}
        onOpenChange={() => {}}
        onSave={useAssistant.getState().updateAssistant}
      />
    )
    const { rerender } = render(editor(assistant, true))
    const save = () => user.click(screen.getByRole('button', { name: 'assistants:save' }))
    const { remove, slider, input } = parameterControls('Top P')

    remove.focus()
    await user.tab()
    expect(slider).not.toHaveFocus()
    expect(input).not.toHaveFocus()
    await user.keyboard('{ArrowRight}')
    await save()
    expect(persistAssistant).toHaveBeenLastCalledWith(
      expect.objectContaining({ parameters: { temperature: 0, top_p: 0.65 } })
    )

    const saved = useAssistant.getState().assistants[0]
    rerender(editor(saved, false))
    rerender(editor(saved, true))
    const temperature = parameterControls('Temperature').input
    fireEvent.change(temperature, { target: { value: '0.8' } })
    parameterControls('Top P').remove.focus()
    await user.tab()
    expect(parameterControls('Top P').slider).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    await save()

    expect(persistAssistant).toHaveBeenCalledTimes(2)
    expect(persistAssistant).toHaveBeenLastCalledWith(
      expect.objectContaining({ parameters: { temperature: 0.8, top_p: 0.66 } })
    )
  })

  it('skips the disabled controls in the chat sampler and saves edits after enabling them', async () => {
    const user = userEvent.setup()
    render(<SamplerPopover />)
    await user.click(screen.getByRole('button', { name: 'common:composer.samplingParameters' }))
    const { remove, slider, input } = parameterControls('Top P')
    expect(input).toBeDisabled()
    remove.focus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Add parameter' })).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(slider).toHaveAttribute('aria-valuenow', '0.65')
    expect(persistAssistant).not.toHaveBeenCalled()

    fireEvent.change(parameterControls('Temperature').input, { target: { value: '0.8' } })
    await waitFor(() => expect(persistAssistant).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(parameterControls('Top P').input).toBeEnabled())
    parameterControls('Top P').remove.focus()
    await user.tab()
    expect(parameterControls('Top P').slider).toHaveFocus()
    await user.keyboard('{ArrowRight}')

    await waitFor(() => expect(persistAssistant).toHaveBeenCalledTimes(2))
    expect(persistAssistant).toHaveBeenLastCalledWith(
      expect.objectContaining({ parameters: { temperature: 0.8, top_p: 0.66 } })
    )
  })
})
