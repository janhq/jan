import { Link } from '@tanstack/react-router'
import { X } from 'lucide-react'
import { toast } from 'sonner'
import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
} from '@/components/ui/sidebar'
import { useActivityItems } from '@/hooks/useThreadActivity'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { canOpenCoworkSession } from '@/lib/coworkOpenable'
import type { ActivityItem } from '@/lib/threadActivity'
import { useRunOutcomes } from '@/stores/run-outcome-store'
import { ActivityIcon } from './ActivityIcon'

function ActivityRow({ item }: { item: ActivityItem }) {
  const { t } = useTranslation()
  const dismiss = useRunOutcomes((s) => s.dismiss)
  const title = item.title || t('common:newThread')
  const place = item.project?.name ?? t('common:chats')
  const content = (
    <>
      <ActivityIcon status={item.status} />
      <span className="min-w-0 flex-1 truncate" title={title}>
        {title}
      </span>
      <span
        className="max-w-[30%] shrink-0 truncate text-xs text-muted-foreground"
        title={place}
      >
        {place}
      </span>
    </>
  )
  return (
    <SidebarMenuItem data-testid={`activity-${item.id}`}>
      <SidebarMenuButton asChild>
        {item.isCowork ? (
          <Link
            to="/cowork/$sessionId"
            params={{ sessionId: item.id }}
            onClick={(event) => {
              // The route would redirect home for these; say why instead.
              if (canOpenCoworkSession(item.id)) return
              event.preventDefault()
              toast.error(t('common:coworkSessionUnavailable'))
            }}
          >
            {content}
          </Link>
        ) : (
          <Link to="/threads/$threadId" params={{ threadId: item.id }}>
            {content}
          </Link>
        )}
      </SidebarMenuButton>
      {(item.status === 'finish' || item.status === 'error') && (
        <SidebarMenuAction
          showOnHover
          className="hover:bg-sidebar-foreground/8"
          onClick={() => dismiss(item.id)}
        >
          <X />
          <span className="sr-only">{t('common:activity.dismiss')}</span>
        </SidebarMenuAction>
      )}
    </SidebarMenuItem>
  )
}

/**
 * What is running, held for the user, or finished unseen, across every project
 * and the chat history. Project threads are left out of the history, so this is
 * the only place that shows them without opening their project.
 */
export function NavActivity() {
  const { t } = useTranslation()
  const items = useActivityItems()
  if (items.length === 0) return null
  return (
    <SidebarGroup className="px-1 group-data-[collapsible=icon]:hidden">
      <SidebarGroupLabel>{t('common:activity.title')}</SidebarGroupLabel>
      <SidebarMenu>
        {items.map((item) => (
          <ActivityRow key={item.id} item={item} />
        ))}
      </SidebarMenu>
    </SidebarGroup>
  )
}
