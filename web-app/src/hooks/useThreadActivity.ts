import { useLayoutEffect, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useAppState, useIsThreadActive } from '@/hooks/useAppState'
import { useCoworkRun, useIsSessionActive } from '@/hooks/useCoworkRun'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { useThreadManagement } from '@/hooks/useThreadManagement'
import { useThreads } from '@/hooks/useThreads'
import { useToolApprovalRequests } from '@/hooks/useToolApprovalRequests'
import {
  collectActivity,
  resolveStatus,
  type ActivityItem,
  type ActivityStatus,
} from '@/lib/threadActivity'
import { threadIsOnScreen } from '@/lib/runNotifications'
import { isCoworkEnabled } from '@/lib/version'
import { useChatSessions } from '@/stores/chat-session-store'
import { useRunOutcomes } from '@/stores/run-outcome-store'

/** What one conversation is doing, chat or Cowork, for its own row. */
export function useThreadActivityStatus(
  id: string
): ActivityStatus | undefined {
  const approval = useToolApprovalRequests((s) =>
    Object.values(s.pending).some((p) => p.threadId === id)
  )
  const ask = useCoworkRun((s) => (s.pendingAsks[id]?.length ?? 0) > 0)
  const busy = useIsThreadActive(id)
  const streaming = useChatSessions((s) => s.sessions[id]?.isStreaming ?? false)
  const coworkRunning = useIsSessionActive(id)
  const outcome = useRunOutcomes((s) => s.outcomes[id])
  return resolveStatus(
    approval || ask,
    busy || streaming || coworkRunning,
    outcome
  )
}

/** Every conversation with a live run or an unseen result, in any project. */
export function useActivityItems(): ActivityItem[] {
  // These stores change on every streamed token; only the ids matter here, so
  // compare those and stay out of the per-token renders.
  const approvals = useToolApprovalRequests(
    useShallow((s) => Object.values(s.pending).map((p) => p.threadId))
  )
  const asks = useCoworkRun(
    useShallow((s) =>
      Object.keys(s.pendingAsks).filter((id) => s.pendingAsks[id].length > 0)
    )
  )
  const busy = useAppState(
    useShallow((s) => [
      ...Object.keys(s.streamingContents),
      ...Object.keys(s.loadingModels),
      ...Object.keys(s.cancelToolCalls),
      ...Object.keys(s.busyThreads),
    ])
  )
  const streaming = useChatSessions(
    useShallow((s) =>
      Object.keys(s.sessions).filter((id) => s.sessions[id].isStreaming)
    )
  )
  const coworkRunning = useCoworkRun(
    useShallow((s) => Object.keys(s.runId).filter((id) => s.runId[id] != null))
  )
  const outcomes = useRunOutcomes((s) => s.outcomes)
  const threads = useThreads((s) => s.threads)
  const sessions = useCoworkSessions((s) => s.sessions)
  const { folders } = useThreadManagement()
  const coworkEnabled = isCoworkEnabled()

  return useMemo(
    () =>
      collectActivity({
        waiting: [...approvals, ...asks],
        running: [...busy, ...streaming, ...coworkRunning],
        outcomes,
        threads,
        sessions,
        projects: folders,
        coworkEnabled,
      }),
    [
      approvals,
      asks,
      busy,
      streaming,
      coworkRunning,
      outcomes,
      threads,
      sessions,
      folders,
      coworkEnabled,
    ]
  )
}

/**
 * Drops a result once its conversation is on screen in a focused window: on
 * navigating to it, on returning to the window, or as it lands. Mount once,
 * somewhere that outlives navigation.
 */
export function useMarkActivitySeen(pathname: string) {
  const outcomes = useRunOutcomes((s) => s.outcomes)
  // Before paint, so a reply the user is watching never flashes as unseen.
  useLayoutEffect(() => {
    const markSeen = () => {
      const id = Object.keys(outcomes).find((outcomeId) =>
        threadIsOnScreen(outcomeId, document.hasFocus(), pathname)
      )
      if (id) useRunOutcomes.getState().dismiss(id)
    }
    markSeen()
    window.addEventListener('focus', markSeen)
    return () => window.removeEventListener('focus', markSeen)
  }, [outcomes, pathname])
}
