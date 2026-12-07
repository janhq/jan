import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PermissionStatus, PermissionsMenuItem } from '@/containers/PermissionStatus'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useCoworkConfig } from '@/hooks/useCoworkConfig'
import common from '@/locales/en/common.json'

const { updateProjectBypass } = vi.hoisted(() => ({
  updateProjectBypass: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/hooks/useThreadManagement', () => ({
  useThreadManagement: () => ({
    getFolderById: () => ({ id: 'p1', danger_bypass_sandbox: false }),
    updateProjectBypass,
  }),
}))

vi.mock('@/lib/backendStorage', () => ({
  backendStorage: {
    getItem: vi.fn().mockResolvedValue(null),
    setItem: vi.fn().mockResolvedValue(undefined),
    removeItem: vi.fn().mockResolvedValue(undefined),
  },
}))

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      common.composer[key.split('.').at(-1) as keyof typeof common.composer],
  }),
}))

afterEach(() => {
  cleanup()
  useCoworkConfig.setState({
    dangerBypassSandbox: false,
    permission_bar_dialog: true,
    chatBypassSandbox: {},
  })
  updateProjectBypass.mockClear()
})

describe('PermissionStatus', () => {
  it('hides the badge when the visibility preference is off', () => {
    useCoworkConfig.setState({ dangerBypassSandbox: true, permission_bar_dialog: false })
    render(<PermissionStatus projectId="p1" />)
    expect(screen.queryByRole('button', { name: 'Permissions' })).toBeNull()
  })

  it('shows the hint only under a disabled Bypass option and preserves the saved choice', async () => {
    const hint = 'Bypass mode must be enabled in Settings.'
    useCoworkConfig.setState({
      dangerBypassSandbox: false,
      chatBypassSandbox: { 'chat-1': true },
    })
    render(<PermissionStatus chatId="chat-1" />)
    const trigger = screen.getByRole('button', { name: 'Permissions' })
    fireEvent.focus(trigger)
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip).toHaveTextContent('Uses the current Jan settings.')
    expect(tooltip).not.toHaveTextContent(hint)
    fireEvent.keyDown(trigger, { key: 'Enter' })
    const bypass = await screen.findByRole('menuitemradio', { name: 'Bypass for this chat' })
    expect(bypass).toHaveAttribute('aria-disabled', 'true')
    expect(bypass).toHaveAccessibleDescription('Allows bypassed access to the system.')
    expect(screen.queryByText(hint)).toBeNull()
    fireEvent.click(bypass)
    expect(bypass).toHaveAccessibleDescription(hint)
    expect(screen.getByRole('menuitemradio', { name: 'Default (sandboxed)' })).toBeChecked()
    expect(useCoworkConfig.getState().dangerBypassSandbox).toBe(false)
    expect(useCoworkConfig.getState().chatBypassSandbox).toEqual({ 'chat-1': true })
  })

  it.each([false, true])('shows both modes before the first message (global Bypass: %s)', async (enabled) => {
    useCoworkConfig.setState({ dangerBypassSandbox: enabled })
    const onDraftBypassChange = vi.fn()
    render(<PermissionStatus onDraftBypassChange={onDraftBypassChange} />)
    fireEvent.keyDown(screen.getByRole('button', { name: 'Permissions' }), { key: 'Enter' })
    const bypass = await screen.findByRole('menuitemradio', { name: 'Bypass for this chat' })
    const sandboxed = screen.getByRole('menuitemradio', { name: 'Default (sandboxed)' })
    if (enabled) {
      expect(bypass).toBeChecked()
      expect(bypass).not.toHaveAttribute('aria-disabled')
      fireEvent.click(sandboxed)
      expect(onDraftBypassChange).toHaveBeenCalledWith(false)
    } else {
      expect(sandboxed).toBeChecked()
      expect(bypass).toHaveAttribute('aria-disabled', 'true')
      fireEvent.click(bypass)
      expect(bypass).toHaveAccessibleDescription('Bypass mode must be enabled in Settings.')
      expect(onDraftBypassChange).not.toHaveBeenCalled()
    }
    expect(useCoworkConfig.getState().chatBypassSandbox).toEqual({})
  })

  it('shows an explicit sandboxed draft choice instead of the global default', async () => {
    useCoworkConfig.setState({ dangerBypassSandbox: true })
    render(<PermissionStatus draftBypass={false} onDraftBypassChange={vi.fn()} />)
    fireEvent.keyDown(screen.getByRole('button', { name: 'Permissions' }), { key: 'Enter' })
    expect(await screen.findByRole('menuitemradio', { name: 'Default (sandboxed)' })).toBeChecked()
  })

  it('lets an existing standalone chat opt in without changing another chat', async () => {
    useCoworkConfig.setState({ dangerBypassSandbox: true })
    render(<PermissionStatus chatId="chat-1" />)
    const trigger = screen.getByRole('button', { name: 'Permissions' })
    fireEvent.keyDown(trigger, { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Bypass for this chat' }))
    expect(useCoworkConfig.getState().chatBypassSandbox).toEqual({ 'chat-1': true })
    expect(updateProjectBypass).not.toHaveBeenCalled()
  })

  it('shows the saved project status and changes only that project', async () => {
    useCoworkConfig.setState({ dangerBypassSandbox: true })
    render(<PermissionStatus projectId="p1" />)

    const trigger = screen.getByRole('button', { name: 'Permissions' })
    fireEvent.focus(trigger)
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Uses the current Jan settings.'
    )
    fireEvent.keyDown(trigger, { key: 'Enter' })
    const bypass = await screen.findByRole('menuitemradio', {
      name: 'Bypass for this project',
    })
    expect(bypass).not.toHaveAttribute('aria-disabled', 'true')
    expect(screen.queryByText('Bypass mode must be enabled in Settings.')).toBeNull()
    expect(bypass).toHaveAccessibleDescription('Allows bypassed access to the system.')
    expect(screen.getByRole('menuitemradio', { name: 'Default (sandboxed)' }))
      .toHaveAccessibleDescription('Uses the current Jan settings.')
    expect(screen.queryByText(/Permission status:/)).toBeNull()
    fireEvent.click(bypass)
    expect(updateProjectBypass).toHaveBeenCalledWith('p1', true)
    expect(useCoworkConfig.getState().dangerBypassSandbox).toBe(true)
  })
})

describe('PermissionsMenuItem', () => {
  it('uses the standard right checkmark and only toggles shield visibility', async () => {
    useCoworkConfig.setState({ dangerBypassSandbox: true, permission_bar_dialog: true })
    render(
      <DropdownMenu>
        <DropdownMenuTrigger>Plus</DropdownMenuTrigger>
        <DropdownMenuContent><PermissionsMenuItem /></DropdownMenuContent>
      </DropdownMenu>
    )
    fireEvent.keyDown(screen.getByRole('button', { name: 'Plus' }), { key: 'Enter' })
    const row = await screen.findByRole('menuitemcheckbox', { name: 'Permissions' })
    expect(row).toBeChecked()
    expect(row.firstElementChild).toHaveClass('right-2')
    fireEvent.click(row)
    expect(row).not.toBeChecked()
    expect(useCoworkConfig.getState().permission_bar_dialog).toBe(false)
    expect(useCoworkConfig.getState().dangerBypassSandbox).toBe(true)
  })
})
