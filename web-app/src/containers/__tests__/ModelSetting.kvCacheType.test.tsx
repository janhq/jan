import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'

const hoisted = vi.hoisted(() => ({
  updateModelSettings: vi.fn(),
  updateProvider: vi.fn(),
  getActiveModels: vi.fn(),
  stopModel: vi.fn(),
}))

vi.mock('@/hooks/useServiceHub', () => {
  const hub = {
    models: () => ({
      updateModelSettings: hoisted.updateModelSettings,
      getActiveModels: hoisted.getActiveModels,
      stopModel: hoisted.stopModel,
      getMtpInfo: vi.fn().mockResolvedValue({ mtp_layers: 0, mtp: false }),
    }),
    providers: () => ({ updateSettings: vi.fn() }),
  }
  return { useServiceHub: () => hub, getServiceHub: () => hub }
})

vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: Object.assign(
    () => ({ updateProvider: hoisted.updateProvider }),
    { getState: () => ({ getProviderByName: () => undefined, updateProvider: vi.fn() }) }
  ),
}))

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))
vi.mock('@/i18n', () => ({ useTranslation: () => ({ t: (k: string) => k }) }))

import { ModelSettingFields } from '../ModelSetting'
import { modelSettings } from '@/lib/predefined'

const model = {
  id: 'm1',
  name: 'M1',
  settings: {
    cache_type_k: structuredClone(modelSettings.cache_type_k),
    cache_type_v: structuredClone(modelSettings.cache_type_v),
  },
} as unknown as Model
const provider = {
  provider: 'llamacpp',
  models: [model],
  settings: [],
} as unknown as ProviderObject

// Both dropdowns start on "Inherit global"; K renders before V.
const openDropdown = async (user: ReturnType<typeof userEvent.setup>, index: number) => {
  const buttons = screen.getAllByRole('button', { name: 'Inherit global' })
  await user.click(buttons[index])
}

describe('ModelSettingFields KV cache type', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    hoisted.updateModelSettings.mockResolvedValue(undefined)
    hoisted.getActiveModels.mockResolvedValue([])
    hoisted.stopModel.mockResolvedValue(undefined)
  })

  it('shows both controls inheriting the global type by default', async () => {
    render(<ModelSettingFields model={model} provider={provider} />)
    // Let SpecDraftPanel's async probe settle so it does not update outside act.
    await act(async () => {})
    expect(screen.getByText('KV Cache K Type')).toBeInTheDocument()
    expect(screen.getByText('KV Cache V Type')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Inherit global' })).toHaveLength(2)
  })

  it('persists the chosen K type to model.yml', async () => {
    const user = userEvent.setup()
    render(<ModelSettingFields model={model} provider={provider} />)
    await openDropdown(user, 0)
    await user.click(await screen.findByRole('menuitem', { name: 'q8_0' }))

    await waitFor(
      () =>
        expect(hoisted.updateModelSettings).toHaveBeenCalledWith('m1', {
          cache_type_k: 'q8_0',
        }),
      { timeout: 3000 }
    )
  })

  // The cache is allocated when the model loads, so a running model keeps the
  // old type until it is stopped and reloaded.
  it('stops the model when it is running so the new V type takes effect', async () => {
    hoisted.getActiveModels.mockResolvedValue(['m1'])
    const user = userEvent.setup()
    render(<ModelSettingFields model={model} provider={provider} />)
    await openDropdown(user, 1)
    await user.click(await screen.findByRole('menuitem', { name: 'f16' }))

    await waitFor(() => expect(hoisted.stopModel).toHaveBeenCalledWith('m1'), {
      timeout: 3000,
    })
  })
})
