import { threadWorkspacePath } from '@janhq/tauri-plugin-agent-tools-api'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import type { ServiceHub } from '@/services'

/**
 * Each live Cowork session's sandbox path, once the page has looked it up.
 *
 * A run reads its own session's from here rather than the page's state, which
 * still holds another session's right after a switch. It never looks the path
 * up itself: the lookup creates the sandbox, and could recreate a deleted
 * session's. A queued follow-up can start after the page unmounted, so the
 * paths outlive it, but not a move of the data folder they sit in.
 */
const workspacePaths = new Map<string, string>()
let workspaceDataFolder: string | null = null

const isLiveSession = (sid: string) =>
  useCoworkSessions.getState().sessions.some((s) => s.id === sid)

/** Look up the session's sandbox directory (null when it cannot be resolved). */
export async function lookUpWorkspace(
  serviceHub: ServiceHub,
  sid: string
): Promise<string | null> {
  for (const id of workspacePaths.keys()) {
    if (!isLiveSession(id)) workspacePaths.delete(id)
  }
  try {
    const dataFolder = await serviceHub.app().getJanDataFolder()
    if (dataFolder !== workspaceDataFolder) {
      workspacePaths.clear()
      workspaceDataFolder = dataFolder ?? null
    }
    const path = dataFolder ? await threadWorkspacePath(dataFolder, sid) : null
    if (
      path !== null &&
      dataFolder === workspaceDataFolder &&
      isLiveSession(sid)
    )
      workspacePaths.set(sid, path)
    return path
  } catch {
    return null
  }
}

/**
 * The session's sandbox path, if the page has looked it up. Null gives a run's
 * prompt its generic wording, never another session's path.
 */
export function knownWorkspacePath(sid: string): string | null {
  return workspacePaths.get(sid) ?? null
}

/** Forget every path: the data folder they sit in has moved. */
export function forgetWorkspacePaths(): void {
  workspacePaths.clear()
  workspaceDataFolder = null
}
