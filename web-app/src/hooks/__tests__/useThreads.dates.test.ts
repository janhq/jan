import { beforeEach, describe, expect, it, vi } from 'vitest'

const service = vi.hoisted(() => ({
  createThread: vi.fn(async (thread: Thread) => thread),
  updateThread: vi.fn(async () => undefined),
}))
vi.mock('@/hooks/useServiceHub', () => ({
  getServiceHub: () => ({
    threads: () => service,
    path: () => ({ sep: () => '/' }),
  }),
}))
vi.mock('../useMessages', () => ({ forgetMessageWrites: vi.fn() }))

import { useThreads } from '../useThreads'

const CREATED = 1_700_000_000
const UPDATED = 1_700_000_500
const assistant = { id: 'a1', name: 'A' } as ThreadAssistantInfo

const thread = () => useThreads.getState().threads.t1
const lastSaved = () =>
  (service.updateThread.mock.calls as unknown as [Thread][]).at(-1)![0]

describe('useThreads dates', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useThreads.setState({ threads: {}, currentThreadId: 't1' })
    useThreads.getState().setThreads([
      {
        id: 't1',
        title: 'T1',
        created: CREATED,
        updated: UPDATED,
        assistants: [assistant],
      },
    ])
  })

  it.each<[string, () => unknown]>([
    ['starring', () => useThreads.getState().toggleFavorite('t1')],
    ['unstarring all', () => useThreads.getState().unstarAllThreads()],
    ['renaming', () => useThreads.getState().renameThread('t1', 'New')],
    [
      'moving to a project',
      () =>
        useThreads.getState().updateThread('t1', {
          metadata: { project: { id: 'p', name: 'P', updated_at: 1 } },
        }),
    ],
    [
      'attaching a folder',
      () => useThreads.getState().setThreadFolder('t1', '/tmp/x'),
    ],
    [
      'changing the assistant',
      () => useThreads.getState().updateCurrentThreadAssistant(assistant as never),
    ],
    [
      'changing the assistant parameters',
      () =>
        useThreads
          .getState()
          .updateThreadAssistantIfUnchanged('t1', thread().assistants![0], {}),
    ],
    [
      'changing the model',
      () =>
        useThreads
          .getState()
          .updateCurrentThreadModel({ id: 'm', provider: 'llamacpp' }),
    ],
  ])('%s keeps both dates, in the store and on disk', async (_name, edit) => {
    await edit()
    expect(service.updateThread).toHaveBeenCalledTimes(1)
    expect(lastSaved()).toMatchObject({ created: CREATED, updated: UPDATED })
    expect(thread()).toMatchObject({ created: CREATED, updated: UPDATED })
  })

  it('a new message moves `updated` and keeps `created`', () => {
    const before = Date.now() / 1000
    useThreads.getState().updateThreadTimestamp('t1')
    expect(thread().updated).toBeGreaterThanOrEqual(before)
    expect(thread().created).toBe(CREATED)
    expect(lastSaved()).toMatchObject({
      created: CREATED,
      updated: thread().updated,
    })
  })

  it('a new thread records when it was created', async () => {
    const created = await useThreads
      .getState()
      .createThread({ id: 'm', provider: 'llamacpp' })
    expect(created.created).toBeGreaterThan(UPDATED)
    expect(created.updated).toBe(created.created)
  })
})
