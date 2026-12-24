import type { CoworkSession } from '@/hooks/useCoworkSessions'
import type { UnseenOutcome } from '@/stores/run-outcome-store'
import { TEMPORARY_CHAT_ID } from '@/constants/chat'
import { isCoworkThread } from '@/lib/threadMode'

/** `waiting`: the run is held until the user answers it. */
export type ActivityStatus = 'waiting' | 'running' | 'error' | 'finish'

export type ActivityItem = {
  id: string
  title: string
  status: ActivityStatus
  isCowork: boolean
  /** Set only for a project that exists. */
  project?: { id: string; name: string }
}

/** A live run outranks how the previous one ended. */
export const resolveStatus = (
  waiting: boolean,
  running: boolean,
  outcome: UnseenOutcome | undefined
): ActivityStatus | undefined =>
  waiting ? 'waiting' : running ? 'running' : outcome?.kind

const isLive = (status: ActivityStatus) =>
  status === 'waiting' || status === 'running'

/**
 * Every conversation with something going on, wherever it is listed: first the
 * ones held for the user, then the running ones, then unseen results, newest
 * first. Ids that match no conversation (deleted, or not loaded yet) are
 * left out.
 */
export function collectActivity({
  waiting,
  running,
  outcomes,
  threads,
  sessions,
  projects,
  coworkEnabled,
}: {
  waiting: string[]
  running: string[]
  outcomes: Record<string, UnseenOutcome>
  threads: Record<string, Thread>
  sessions: CoworkSession[]
  projects: { id: string; name: string }[]
  coworkEnabled: boolean
}): ActivityItem[] {
  const waitingIds = new Set(waiting)
  const runningIds = new Set(running)
  const ids = new Set([...waiting, ...running, ...Object.keys(outcomes)])
  ids.delete(TEMPORARY_CHAT_ID)

  const items: ActivityItem[] = []
  for (const id of ids) {
    const status = resolveStatus(
      waitingIds.has(id),
      runningIds.has(id),
      outcomes[id]
    )
    const thread = threads[id]
    // A first Cowork run has no thread until its turns are committed.
    const session =
      !thread || isCoworkThread(thread)
        ? sessions.find((s) => s.id === id)
        : undefined
    if (!status || (!thread && !session)) continue
    const isCowork = !thread || isCoworkThread(thread)
    if (isCowork && !coworkEnabled) continue
    const projectId = (thread?.metadata?.project ?? session?.project)?.id
    const project = projects.find((p) => p.id === projectId)
    items.push({
      id,
      title: session?.title || thread?.title || '',
      status,
      isCowork,
      project: project && { id: project.id, name: project.name },
    })
  }

  const rank = (s: ActivityStatus) =>
    s === 'waiting' ? 0 : s === 'running' ? 1 : 2
  return items.sort(
    (a, b) =>
      rank(a.status) - rank(b.status) ||
      // Live rows have no order of their own; by id they at least never swap
      // places under the pointer while they stream.
      (isLive(a.status)
        ? a.id.localeCompare(b.id)
        : outcomes[b.id].at - outcomes[a.id].at)
  )
}
