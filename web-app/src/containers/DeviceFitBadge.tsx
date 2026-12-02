import { memo } from 'react'
import { cn } from '@/lib/utils'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { useDeviceFit } from '@/hooks/useDeviceProfile'
import type { DeviceFit } from '@/lib/deviceProfile'
import { useTranslation } from '@/i18n/react-i18next-compat'

const STYLES: Record<Exclude<DeviceFit, 'unknown'>, string> = {
  smooth:
    'bg-green-500/12 text-green-700 dark:text-green-400 border-green-500/30',
  ok: 'bg-yellow-500/12 text-yellow-700 dark:text-yellow-400 border-yellow-500/30',
  heavy: 'bg-red-500/12 text-red-700 dark:text-red-400 border-red-500/30',
}

const DOTS: Record<Exclude<DeviceFit, 'unknown'>, string> = {
  smooth: 'bg-green-500',
  ok: 'bg-yellow-500',
  heavy: 'bg-red-500',
}

interface DeviceFitBadgeProps {
  modelBytes: number | null | undefined
  ctxLength?: number
  /** Hide the tok/s estimate (for tight rows). */
  compact?: boolean
  className?: string
}

export const DeviceFitBadge = memo(function DeviceFitBadge({
  modelBytes,
  ctxLength,
  compact,
  className,
}: DeviceFitBadgeProps) {
  const { t } = useTranslation()
  const { fit, tokensPerSecond } = useDeviceFit(modelBytes, ctxLength)
  if (fit === 'unknown') return null

  const tps = tokensPerSecond != null ? Math.max(1, Math.round(tokensPerSecond)) : null
  const tooltipKey =
    fit === 'smooth'
      ? 'jane:fit.tooltipSmooth'
      : fit === 'ok'
        ? 'jane:fit.tooltipOk'
        : 'jane:fit.tooltipHeavy'

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            data-testid="device-fit-badge"
            data-fit={fit}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap',
              STYLES[fit],
              className
            )}
          >
            <span className={cn('size-1.5 rounded-full', DOTS[fit])} />
            {t(`jane:fit.${fit}`)}
            {!compact && tps != null && (
              <span className="opacity-70 font-mono">
                {t('jane:fit.tps', { tps })}
              </span>
            )}
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-64">
          <p>{t(tooltipKey, { tps: tps ?? '?' })}</p>
          <p className="mt-1 opacity-70">{t('jane:fit.estimated')}</p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
})
