import { useMemo } from 'react'
import { Folder, X } from 'lucide-react'
import { toast } from 'sonner'
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu'
import { useThreadManagement } from '@/hooks/useThreadManagement'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { updateThreadProject } from '@/lib/threadProject'

type Props = {
  threadId: string
  /** The project the conversation is in now, if any. */
  project?: { id: string; name: string }
  /** The project page the menu is shown on, which is not offered as a move. */
  currentProjectId?: string
}

/**
 * The Add to project / Remove from project entries of a conversation's menu,
 * for chats and Cowork tasks alike: `updateThreadProject` routes a task's move
 * through its session, which is what it persists from.
 */
export function ThreadProjectMenuItems({
  threadId,
  project,
  currentProjectId,
}: Props) {
  const { t } = useTranslation()
  const { folders, getFolderById } = useThreadManagement()

  const availableProjects = useMemo(() => {
    return folders
      .filter((f) => {
        if (f.id === currentProjectId) return false
        if (f.id === project?.id) return false
        return true
      })
      .sort((a, b) => b.updated_at - a.updated_at)
  }, [folders, currentProjectId, project?.id])

  const assignThreadToProject = (projectId: string) => {
    const target = getFolderById(projectId)
    if (!target) return
    // Cowork persists from its session, so the move goes through it and can
    // be refused; only a move that happened is reported as success.
    const moved = updateThreadProject(threadId, {
      id: target.id,
      name: target.name,
      updated_at: target.updated_at,
    })
    if (moved) {
      toast.success(
        t('common:toast.threadAssignedToProject.description', {
          projectName: target.name,
        })
      )
    } else {
      toast.error(t('common:toast.threadProjectMoveFailed.description'))
    }
  }

  return (
    <>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className="gap-2">
          <Folder className="size-4" />
          <span>{t('common:projects.addToProject')}</span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-h-60 min-w-44 overflow-y-auto">
          {availableProjects.length === 0 ? (
            <DropdownMenuItem disabled>
              <span className="text-muted-foreground">
                {t('common:projects.noProjectsAvailable')}
              </span>
            </DropdownMenuItem>
          ) : (
            availableProjects.map((folder) => (
              <DropdownMenuItem
                key={folder.id}
                onClick={(e) => {
                  e.stopPropagation()
                  assignThreadToProject(folder.id)
                }}
              >
                <Folder className="size-4" />
                <span className="truncate max-w-[200px]">{folder.name}</span>
              </DropdownMenuItem>
            ))
          )}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      {project && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={(e) => {
              e.stopPropagation()
              if (updateThreadProject(threadId, undefined)) {
                toast.success(
                  t('common:toast.threadRemovedFromProject.description', {
                    projectName: project.name,
                  })
                )
              } else {
                toast.error(t('common:toast.threadProjectMoveFailed.description'))
              }
            }}
          >
            <X className="size-4" />
            <span>{t('common:projects.removeFromProject')}</span>
          </DropdownMenuItem>
        </>
      )}
    </>
  )
}
