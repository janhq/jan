import '@testing-library/jest-dom/vitest'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  Link: ({
    to,
    params,
    children,
  }: {
    to: string
    params: Record<string, string>
    children: ReactNode
  }) => <a href={to.replace(/\$\w+/, Object.values(params)[0])}>{children}</a>,
}))
vi.mock('@/i18n/react-i18next-compat', () => ({
  i18n: { t: (key: string) => key },
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/lib/backendStorage', () => {
  const store = {
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  }
  return { backendStorage: store, default: store }
})
vi.mock('@/hooks/useThreadManagement', () => ({
  useThreadManagement: () => ({
    folders: [
      { id: 'p1', name: 'Project A', updated_at: 0 },
      { id: 'p2', name: 'Project B', updated_at: 0 },
    ],
    updateFolder: vi.fn(),
  }),
}))
vi.mock('@/containers/dialogs/AddProjectDialog', () => ({ default: () => null }))
vi.mock('@/containers/dialogs/DeleteProjectDialog', () => ({
  DeleteProjectDialog: () => null,
}))

import { SidebarProvider } from '@/components/ui/sidebar'
import { useAppState } from '@/hooks/useAppState'
import { useMarkActivitySeen } from '@/hooks/useThreadActivity'
import { useThreads } from '@/hooks/useThreads'
import { notifyRun } from '@/lib/runNotifications'
import { useRunOutcomes } from '@/stores/run-outcome-store'
import { NavActivity } from '../NavActivity'
import { NavProjects } from '../NavProjects'

function Sidebar({ pathname }: { pathname: string }) {
  useMarkActivitySeen(pathname)
  return (
    <SidebarProvider>
      <NavActivity />
      <NavProjects />
    </SidebarProvider>
  )
}

const finish = (threadId: string) =>
  act(() => {
    useAppState.getState().setThreadBusy(threadId, false)
    void notifyRun({ kind: 'finish', threadId, eventId: 'm1' })
  })
const status = (id: string) =>
  within(screen.getByTestId(`activity-${id}`))
    .getByRole('img')
    .getAttribute('data-activity')

let focused: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  useRunOutcomes.setState({ outcomes: {} })
  useAppState.setState({ busyThreads: {} })
  useThreads.setState({
    threads: {
      t1: {
        id: 't1',
        title: 'Contract review',
        updated: 0,
        metadata: { project: { id: 'p1', name: 'Project A' } },
      } as unknown as Thread,
    },
  })
})
afterEach(() => focused.mockRestore())

describe('sidebar activity', () => {
  it('is absent while nothing is going on', () => {
    render(<Sidebar pathname="/" />)
    expect(screen.queryByText('common:activity.title')).not.toBeInTheDocument()
  })

  it('follows a project thread from running to finished until it is opened', () => {
    useAppState.getState().setThreadBusy('t1', true)
    const view = render(<Sidebar pathname="/" />)
    expect(status('t1')).toBe('running')
    const row = screen.getByTestId('activity-t1')
    expect(row).toHaveTextContent('Project A')
    expect(within(row).getByRole('link')).toHaveAttribute('href', '/threads/t1')

    finish('t1')
    expect(status('t1')).toBe('finish')

    view.rerender(<Sidebar pathname="/threads/t1" />)
    expect(screen.queryByTestId('activity-t1')).not.toBeInTheDocument()
    view.rerender(<Sidebar pathname="/" />)
    expect(screen.queryByTestId('activity-t1')).not.toBeInTheDocument()
  })

  it('marks only the project the activity belongs to', () => {
    useAppState.getState().setThreadBusy('t1', true)
    render(<Sidebar pathname="/" />)
    const projectRow = (id: string) =>
      screen
        .getAllByRole('link')
        .find((a) => a.getAttribute('href') === `/project/${id}`)!
    expect(within(projectRow('p1')).getByRole('img')).toHaveAttribute(
      'data-activity',
      'running'
    )
    expect(projectRow('p1')).toHaveTextContent('1')
    expect(within(projectRow('p2')).queryByRole('img')).not.toBeInTheDocument()
  })

  it('keeps no result for a reply that lands on screen', () => {
    render(<Sidebar pathname="/threads/t1" />)
    finish('t1')
    expect(useRunOutcomes.getState().outcomes).toEqual({})
  })

  it('keeps a result that lands behind another window until focus returns', () => {
    focused.mockReturnValue(false)
    render(<Sidebar pathname="/threads/t1" />)
    finish('t1')
    expect(status('t1')).toBe('finish')

    focused.mockReturnValue(true)
    fireEvent.focus(window)
    expect(screen.queryByTestId('activity-t1')).not.toBeInTheDocument()
  })

  it('dismisses a result without opening it', () => {
    render(<Sidebar pathname="/" />)
    finish('t1')
    fireEvent.click(
      screen.getByRole('button', { name: 'common:activity.dismiss' })
    )
    expect(screen.queryByTestId('activity-t1')).not.toBeInTheDocument()
  })

  it('leaves nothing behind for a run the user cancelled', () => {
    render(<Sidebar pathname="/" />)
    act(() => {
      void notifyRun({ kind: 'cancel', threadId: 't1', eventId: 'm1' })
    })
    expect(screen.queryByTestId('activity-t1')).not.toBeInTheDocument()
  })
})
