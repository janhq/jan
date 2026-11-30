/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import React from 'react'

const h = vi.hoisted(() => ({
  productAnalyticPrompt: false,
  isOnboarding: false,
  leftPanelOpen: true,
  sidebarWidth: 260,
  setLeftPanel: vi.fn(),
  setLeftPanelWidth: vi.fn(),
}))

// Tanstack router — avoid real router internals.
vi.mock('@tanstack/react-router', () => ({
  createRootRoute: (config: any) => ({ ...config, id: '__root' }),
  Outlet: () => <div data-testid="outlet" />,
  useRouter: () => ({ state: { location: { pathname: '/' } } }),
}))

// Tauri API
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({
    startDragging: vi.fn().mockResolvedValue(undefined),
  }),
}))

// Providers
vi.mock('@/providers/ThemeProvider', () => ({
  ThemeProvider: () => <div data-testid="theme-provider" />,
}))
vi.mock('@/providers/InterfaceProvider', () => ({
  InterfaceProvider: () => <div data-testid="interface-provider" />,
}))
vi.mock('@/providers/DataProvider', () => ({
  DataProvider: () => <div data-testid="data-provider" />,
}))
vi.mock('@/providers/ExtensionProvider', () => ({
  ExtensionProvider: ({ children }: any) => (
    <div data-testid="extension-provider">{children}</div>
  ),
}))
vi.mock('@/providers/ToasterProvider', () => ({
  ToasterProvider: () => <div data-testid="toaster-provider" />,
}))
vi.mock('@/providers/AnalyticProvider', () => ({
  AnalyticProvider: () => <div data-testid="analytic-provider" />,
}))
vi.mock('@/providers/GlobalEventHandler', () => ({
  GlobalEventHandler: () => <div data-testid="global-event" />,
}))
vi.mock('@/providers/DownloadEventListener', () => ({
  DownloadEventListener: () => <div data-testid="download-events" />,
}))
vi.mock('@/providers/ServiceHubProvider', () => ({
  ServiceHubProvider: ({ children }: any) => (
    <div data-testid="service-hub">{children}</div>
  ),
}))

// i18n
vi.mock('@/i18n/TranslationContext', () => ({
  TranslationProvider: ({ children }: any) => (
    <div data-testid="translation">{children}</div>
  ),
}))

// Dialogs / containers
vi.mock('@/containers/dialogs/AppUpdater', () => ({
  default: () => <div data-testid="app-updater" />,
}))
vi.mock('@/containers/dialogs/OutOfContextDialog', () => ({
  default: () => <div data-testid="oocp" />,
}))
vi.mock('@/containers/dialogs/AttachmentIngestionDialog', () => ({
  default: () => <div data-testid="attach-ingest" />,
}))
vi.mock('@/containers/dialogs/ErrorDialog', () => ({
  default: () => <div data-testid="error-dialog" />,
}))
vi.mock('@/containers/analytics/PromptAnalytic', () => ({
  PromptAnalytic: () => <div data-testid="prompt-analytic" />,
}))
vi.mock('@/containers/GlobalError', () => ({
  default: ({ error }: any) => <div data-testid="global-error">{error?.message}</div>,
}))

// Components
vi.mock('@/components/left-sidebar', () => ({
  LeftSidebar: () => <div data-testid="left-sidebar" />,
}))
vi.mock('@/components/WindowControls', () => ({
  WindowControls: () => <div data-testid="window-controls" />,
}))
vi.mock('@/components/ui/sidebar', async (importOriginal) => {
  const sidebar = await importOriginal<typeof import('@/components/ui/sidebar')>()
  return {
    ...sidebar,
    SidebarProvider: (props: React.ComponentProps<typeof sidebar.SidebarProvider>) => (
      <sidebar.SidebarProvider {...props} data-testid="sidebar-provider" />
    ),
  }
})

// Hooks
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/useMessageZoom', () => ({ useMessageZoom: () => {} }))
vi.mock('@/hooks/useAnalytic', () => ({
  useAnalytic: () => ({ productAnalyticPrompt: h.productAnalyticPrompt }),
}))
vi.mock('@/hooks/useIsOnboarding', () => ({
  useIsOnboarding: () => h.isOnboarding,
}))
vi.mock('@/hooks/useLeftPanel', () => ({
  useLeftPanel: () => ({
    open: h.leftPanelOpen,
    setLeftPanel: h.setLeftPanel,
    width: h.sidebarWidth,
    setLeftPanelWidth: h.setLeftPanelWidth,
  }),
}))

vi.mock('@/constants/routes', () => ({
  route: {
    localApiServerlogs: '/local-api-server/logs',
    systemMonitor: '/system-monitor',
    appLogs: '/logs',
  },
}))

import { Route } from '../__root'

const renderComponent = () => {
  const Component = Route.component as React.ComponentType
  return render(<Component />)
}

describe('__root route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.productAnalyticPrompt = false
    h.isOnboarding = false
    h.leftPanelOpen = true
    // reset document state
    document.body.className = ''
    const loader = document.getElementById('initial-loader')
    if (loader) loader.remove()
    // default pathname: not a logs route
    window.history.pushState({}, '', '/')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('renders AppLayout by default (non-logs route)', () => {
    renderComponent()
    // ServiceHub/translation/extensions now mount above RouterProvider, before
    // initial route classification, not inside this route.
    expect(screen.queryByTestId('service-hub')).not.toBeInTheDocument()
    expect(screen.getByTestId('theme-provider')).toBeInTheDocument()
    expect(screen.queryByTestId('extension-provider')).not.toBeInTheDocument()
    expect(screen.getByTestId('data-provider')).toBeInTheDocument()
    expect(screen.getByTestId('left-sidebar')).toBeInTheDocument()
    expect(screen.getByTestId('outlet')).toBeInTheDocument()
    expect(screen.getByTestId('sidebar-provider')).toBeInTheDocument()
  })

  it('closes and reopens the desktop sidebar once per Ctrl+B press', () => {
    const { rerender } = renderComponent()

    fireEvent.keyDown(window, { key: 'b', ctrlKey: true })
    expect(h.setLeftPanel.mock.calls).toEqual([[false]])

    h.leftPanelOpen = false
    const Component = Route.component as React.ComponentType
    rerender(<Component />)
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true })
    expect(h.setLeftPanel.mock.calls).toEqual([[false], [true]])
  })

  it('renders all persistent dialogs', () => {
    renderComponent()
    expect(screen.getByTestId('attach-ingest')).toBeInTheDocument()
    expect(screen.getByTestId('error-dialog')).toBeInTheDocument()
    expect(screen.getByTestId('oocp')).toBeInTheDocument()
    expect(screen.getByTestId('app-updater')).toBeInTheDocument()
  })

  // Mounted here rather than beside the download popover, which is absent on
  // some screens -- including first-run setup.
  it('listens for download events for the whole app lifetime', () => {
    renderComponent()
    expect(screen.getByTestId('download-events')).toBeInTheDocument()
  })

  it('renders PromptAnalytic when productAnalyticPrompt is true', () => {
    h.productAnalyticPrompt = true
    renderComponent()
    expect(screen.getByTestId('prompt-analytic')).toBeInTheDocument()
  })

  // The setup screen is the single onboarding surface; this would otherwise
  // stack on top of it asking for something the wizard already covers.
  it('defers the analytics prompt while onboarding', () => {
    h.isOnboarding = true
    h.productAnalyticPrompt = true
    renderComponent()
    expect(screen.queryByTestId('prompt-analytic')).not.toBeInTheDocument()
  })

  it('does not render PromptAnalytic when productAnalyticPrompt is false', () => {
    h.productAnalyticPrompt = false
    renderComponent()
    expect(screen.queryByTestId('prompt-analytic')).not.toBeInTheDocument()
  })


  it('uses LogsLayout on /logs path (no sidebar)', () => {
    window.history.pushState({}, '', '/logs')
    renderComponent()
    expect(screen.queryByTestId('left-sidebar')).not.toBeInTheDocument()
    expect(screen.queryByTestId('sidebar-provider')).not.toBeInTheDocument()
    expect(screen.getByTestId('outlet')).toBeInTheDocument()
  })

  it('uses LogsLayout on /system-monitor path', () => {
    window.history.pushState({}, '', '/system-monitor')
    renderComponent()
    expect(screen.queryByTestId('left-sidebar')).not.toBeInTheDocument()
    expect(screen.getByTestId('outlet')).toBeInTheDocument()
  })

  it('uses LogsLayout on /local-api-server/logs path', () => {
    window.history.pushState({}, '', '/local-api-server/logs')
    renderComponent()
    expect(screen.queryByTestId('left-sidebar')).not.toBeInTheDocument()
  })

  // Loader dismissal moved to ExtensionProvider — see ExtensionProvider.test.tsx.

  it('errorComponent renders GlobalError with provided error', () => {
    const ErrComp = (Route as any).errorComponent as React.ComponentType<{ error: Error }>
    render(<ErrComp error={new Error('broken')} />)
    expect(screen.getByTestId('global-error')).toHaveTextContent('broken')
  })
})
