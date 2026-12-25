import { beforeEach, describe, expect, it, vi } from 'vitest'

const lookup = vi.hoisted(() => ({ folder: '/data' as string | null }))
vi.mock('@janhq/tauri-plugin-agent-tools-api', () => ({
  threadWorkspacePath: async (dataFolder: string, sid: string) =>
    `${dataFolder}/threads/${sid}`,
}))

import {
  forgetWorkspacePaths,
  knownWorkspacePath,
  lookUpWorkspace,
} from '../coworkWorkspace'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import type { ServiceHub } from '@/services'

const hub = {
  app: () => ({ getJanDataFolder: async () => lookup.folder }),
} as unknown as ServiceHub

describe('coworkWorkspace', () => {
  beforeEach(() => {
    lookup.folder = '/data'
    forgetWorkspacePaths()
    useCoworkSessions.setState({ sessions: [], currentId: null })
  })

  it("knows a live session's path once it was looked up", async () => {
    const sid = useCoworkSessions.getState().createSession()
    expect(knownWorkspacePath(sid)).toBeNull()
    await lookUpWorkspace(hub, sid)
    expect(knownWorkspacePath(sid)).toBe(`/data/threads/${sid}`)
  })

  it('keeps no path for a session deleted while it was looked up', async () => {
    const sid = useCoworkSessions.getState().createSession()
    const pending = lookUpWorkspace(hub, sid)
    useCoworkSessions.getState().deleteSession(sid)
    await pending
    expect(knownWorkspacePath(sid)).toBeNull()
  })

  it('forgets every path when the data folder moves', async () => {
    const a = useCoworkSessions.getState().createSession()
    await lookUpWorkspace(hub, a)
    forgetWorkspacePaths()
    expect(knownWorkspacePath(a)).toBeNull()
  })

  it('drops paths from another data folder at the next lookup', async () => {
    const a = useCoworkSessions.getState().createSession()
    useCoworkSessions.setState({ currentId: null })
    const b = useCoworkSessions.getState().createSession()
    await lookUpWorkspace(hub, a)
    lookup.folder = '/moved'
    await lookUpWorkspace(hub, b)
    expect(knownWorkspacePath(a)).toBeNull()
    expect(knownWorkspacePath(b)).toBe(`/moved/threads/${b}`)
  })
})
