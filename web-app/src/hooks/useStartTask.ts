import { useCallback, useState } from 'react'
import { useRouter } from '@tanstack/react-router'
import { route } from '@/constants/routes'
import {
  useCoworkSessions,
  type CoworkSession,
} from '@/hooks/useCoworkSessions'

/**
 * Start a home-style draft (home and project pages) as a Cowork task rather
 * than a chat. Before, a task could only be had by sending a chat message,
 * stopping the reply and continuing that chat as a task. Opt-in as a chat's
 * Continue as task is: `open` shows the same confirmation of what a task may
 * do, and nothing is created until it is confirmed. The task starts empty, so
 * no first prompt is handed over; it is saved once it has a turn, and an
 * untouched one is never written (see `coworkPersistence`).
 */
export function useStartTask(
  folder: string | null,
  project?: CoworkSession['project'] | null
) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const start = useCallback(async () => {
    const sessions = useCoworkSessions.getState()
    const sid = sessions.createSession()
    sessions.setFolder(sid, folder)
    sessions.setProject(
      sid,
      project
        ? {
            id: project.id,
            name: project.name,
            updated_at: project.updated_at,
            ...(project.assistantId && { assistantId: project.assistantId }),
          }
        : undefined
    )
    await router.navigate({
      to: route.coworkSession,
      params: { sessionId: sid },
    } as never)
  }, [folder, project, router])
  return { open, setOpen, start }
}
