import { describe, expect, it } from 'vitest'
import { collectActivity } from '../threadActivity'
import type { CoworkSession } from '@/hooks/useCoworkSessions'

const thread = (id: string, metadata: Record<string, unknown> = {}) =>
  ({ id, title: `Title ${id}`, updated: 0, metadata }) as unknown as Thread
const byId = (...threads: Thread[]) =>
  Object.fromEntries(threads.map((t) => [t.id, t]))
const base = {
  waiting: [],
  running: [],
  outcomes: {},
  threads: {},
  sessions: [],
  projects: [{ id: 'p1', name: 'Project A' }],
  coworkEnabled: true,
}
const inProject = { project: { id: 'p1', name: 'Old name' } }

describe('collectActivity', () => {
  it('lists a thread running inside a project, under its current name', () => {
    const items = collectActivity({
      ...base,
      running: ['a', 'a'],
      threads: byId(thread('a', inProject), thread('idle')),
    })
    expect(items).toEqual([
      {
        id: 'a',
        title: 'Title a',
        status: 'running',
        isCowork: false,
        project: { id: 'p1', name: 'Project A' },
      },
    ])
  })

  it('puts what needs the user first and results last, newest first', () => {
    const items = collectActivity({
      ...base,
      waiting: ['ask'],
      running: ['ask', 'run'],
      outcomes: {
        old: { kind: 'finish', at: 1 },
        new: { kind: 'error', at: 2 },
        run: { kind: 'finish', at: 3 },
      },
      threads: byId(...['old', 'new', 'run', 'ask'].map((id) => thread(id))),
    })
    expect(items.map((i) => [i.id, i.status])).toEqual([
      ['ask', 'waiting'],
      ['run', 'running'],
      ['new', 'error'],
      ['old', 'finish'],
    ])
  })

  it('leaves out deleted conversations and the temporary chat', () => {
    const items = collectActivity({
      ...base,
      running: ['temporary-chat'],
      outcomes: { gone: { kind: 'finish', at: 1 } },
      threads: byId(thread('temporary-chat')),
    })
    expect(items).toEqual([])
  })

  it('shows a first Cowork run that has no thread yet, only with Cowork on', () => {
    const input = {
      ...base,
      running: ['c'],
      sessions: [
        { id: 'c', title: 'Task', ...inProject } as unknown as CoworkSession,
      ],
    }
    expect(collectActivity(input)).toMatchObject([
      { id: 'c', title: 'Task', isCowork: true, project: { id: 'p1' } },
    ])
    expect(collectActivity({ ...input, coworkEnabled: false })).toEqual([])
  })
})
