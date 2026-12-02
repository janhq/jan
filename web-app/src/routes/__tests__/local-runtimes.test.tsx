/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  fetch: vi.fn(),
}))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (config: any) => ({ ...config, id: '/local-runtimes' }),
  Link: ({ children }: any) => <a>{children}</a>,
}))
vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/containers/HeaderPage', () => ({ default: ({ children }: any) => <div>{children}</div> }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => h.invoke(...a) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: () => Promise.resolve(() => {}) }))
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: (...a: unknown[]) => h.fetch(...a) }))
vi.mock('@/hooks/useLiveResources', () => ({ useLiveResources: () => ({ availableRam: null }) }))
vi.mock('@/hooks/useDeviceProfile', () => ({
  useDeviceProfile: (sel: any) => sel({ ensureBenchmark: () => {} }),
}))
vi.mock('@/containers/DeviceFitBadge', () => ({ DeviceFitBadge: () => null }))

import { Route } from '../local-runtimes'

beforeEach(() => {
  h.invoke.mockReset()
  h.fetch.mockReset()
  h.fetch.mockRejectedValue(new Error('connection refused'))
})

describe('Local runtimes page', () => {
  it('installs a runtime that is missing when Install is clicked', async () => {
    let finishInstall!: () => void
    h.invoke.mockImplementation((cmd: string) => {
      if (cmd === 'detect_local_tools')
        return Promise.resolve([
          { id: 'ollama', installed: false, path: null, version: null, can_install: true },
          { id: 'lmstudio', installed: false, path: null, version: null, can_install: true },
          { id: 'hf', installed: false, path: null, version: null, can_install: true },
        ])
      if (cmd === 'install_local_tool') return new Promise<void>((r) => (finishInstall = r))
      return Promise.resolve(null)
    })
    const Page = (Route as any).component
    render(<Page />)

    const card = await screen.findByTestId('runtime-card-lmstudio')
    const button = await waitFor(() => {
      const b = card.querySelector('button')
      expect(b).toHaveTextContent('jane:tools.install')
      return b!
    })
    fireEvent.click(button)

    await waitFor(() =>
      expect(h.invoke).toHaveBeenCalledWith('install_local_tool', { tool: 'lmstudio' })
    )
    expect(card).toHaveTextContent('jane:tools.installing')
    finishInstall()
  })
})
