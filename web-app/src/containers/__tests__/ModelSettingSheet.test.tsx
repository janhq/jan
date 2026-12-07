import { describe, it, expect, vi } from 'vitest'
import { act, render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import { modelSettings } from '@/lib/predefined'

const { updateModelSettings } = vi.hoisted(() => ({
  updateModelSettings: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/hooks/useServiceHub', () => {
  const models = {
    getMtpInfo: vi.fn().mockResolvedValue({ mtp_layers: 0, mtp: false }),
    getActiveModels: vi.fn().mockResolvedValue([]),
    updateModelSettings,
  }
  const hub = { models: () => models }
  return { useServiceHub: () => hub, getServiceHub: () => hub }
})

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))

import { ModelSettingSheet } from '../ModelSetting'

const model = { id: 'm1', name: 'M1' } as unknown as Model
const provider = { provider: 'remote', models: [model], settings: [] } as unknown as ProviderObject

describe('ModelSettingSheet', () => {
  it('renders nothing while closed', () => {
    render(
      <ModelSettingSheet model={model} provider={provider} open={false} onOpenChange={vi.fn()} />
    )
    expect(screen.queryByText('common:modelSettings.description')).toBeNull()
  })

  it('shows the title and description when open and reports close', () => {
    const onOpenChange = vi.fn()
    render(
      <ModelSettingSheet model={model} provider={provider} open onOpenChange={onOpenChange} />
    )
    expect(screen.getByText('common:modelSettings.description')).toBeInTheDocument()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('keeps a saved context size editable while auto-fit is enabled', async () => {
    const user = userEvent.setup()
    const localModel: Model = {
      id: 'local-model',
      settings: {
        ctx_len: {
          ...modelSettings.ctx_len,
          controller_props: {
            ...modelSettings.ctx_len.controller_props,
            value: 65536,
          },
        },
      },
    }
    const fitSetting: ProviderSetting = {
      key: 'fit',
      title: 'Fit',
      description: '',
      controller_type: 'checkbox',
      controller_props: { value: false },
    }
    const minimumContext: ProviderSetting = {
      key: 'fit_ctx',
      title: 'Fit Minimum Context Size',
      description: '',
      controller_type: 'input',
      controller_props: { value: 4096, type: 'number' },
    }
    const localProvider: ProviderObject = {
      provider: 'llamacpp',
      active: true,
      models: [localModel],
      settings: [fitSetting, minimumContext],
    }
    const onOpenChange = vi.fn()
    const { rerender, unmount } = render(
      <ModelSettingSheet
        model={localModel}
        provider={localProvider}
        open
        onOpenChange={onOpenChange}
      />
    )
    await act(async () => {})
    expect(screen.getByDisplayValue('65536')).toBeVisible()
    expect(screen.queryByText(minimumContext.title)).not.toBeInTheDocument()

    rerender(
      <ModelSettingSheet
        model={localModel}
        provider={{
          ...localProvider,
          settings: [
            { ...fitSetting, controller_props: { value: true } },
            minimumContext,
          ],
        }}
        open
        onOpenChange={onOpenChange}
      />
    )
    expect(screen.getByText(minimumContext.title)).toBeVisible()
    await user.clear(screen.getByDisplayValue('65536'))
    unmount()

    expect(updateModelSettings).toHaveBeenCalledWith(localModel.id, { ctx_len: '' })
  })
})
