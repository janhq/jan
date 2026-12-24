import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, renderHook } from '@testing-library/react'

const navigate = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ navigate }),
}))

import { useStartTask } from '../useStartTask'
import { useCoworkSessions } from '../useCoworkSessions'

const project = { id: 'p1', name: 'Research', updated_at: 1, assistantId: 'a1' }

describe('useStartTask', () => {
  beforeEach(() => {
    navigate.mockClear()
    useCoworkSessions.setState({ sessions: [], currentId: null })
  })

  it('creates nothing until the task is confirmed', () => {
    const { result } = renderHook(() => useStartTask('/home/u/work', project))
    act(() => result.current.setOpen(true))
    expect(result.current.open).toBe(true)
    expect(useCoworkSessions.getState().sessions).toHaveLength(0)
    expect(navigate).not.toHaveBeenCalled()
  })

  it("starts a task with the draft's folder and project, and opens it", async () => {
    const { result } = renderHook(() => useStartTask('/home/u/work', project))
    await act(() => result.current.start())

    const { sessions, currentId } = useCoworkSessions.getState()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({
      id: currentId,
      folder: '/home/u/work',
      project,
      turns: [],
    })
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: { sessionId: currentId } })
    )
  })

  it('starts a task with no folder or project from a bare draft', async () => {
    const { result } = renderHook(() => useStartTask(null))
    await act(() => result.current.start())
    const [session] = useCoworkSessions.getState().sessions
    expect(session.folder).toBeNull()
    expect(session.project).toBeUndefined()
  })
})
