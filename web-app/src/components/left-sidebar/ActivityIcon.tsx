import { CircleAlert, Hand, Loader2 } from 'lucide-react'
import { useTranslation } from '@/i18n/react-i18next-compat'
import type { ActivityStatus } from '@/lib/threadActivity'
import { cn } from '@/lib/utils'

/** The one marker for a conversation's state, on every row that lists it. */
export function ActivityIcon({
  status,
  className,
}: {
  status: ActivityStatus
  className?: string
}) {
  const { t } = useTranslation()
  const label = {
    waiting: t('common:activity.waiting'),
    running: t('common:activity.running'),
    error: t('common:activity.error'),
    finish: t('common:activity.finish'),
  }[status]
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-activity={status}
      className={cn(
        'flex size-3 shrink-0 items-center justify-center',
        className
      )}
    >
      {status === 'running' && (
        <Loader2 className="size-3 animate-spin text-muted-foreground" />
      )}
      {status === 'waiting' && <Hand className="size-3 text-amber-500" />}
      {status === 'error' && <CircleAlert className="size-3 text-destructive" />}
      {status === 'finish' && <span className="size-2 rounded-full bg-primary" />}
    </span>
  )
}
