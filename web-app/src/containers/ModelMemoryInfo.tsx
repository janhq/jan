import { useEffect, useMemo, useState } from 'react'
import { HardDrive, MemoryStick } from 'lucide-react'
import { cn, formatBytes } from '@/lib/utils'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useHardware } from '@/hooks/useHardware'
import { useLiveResources } from '@/hooks/useLiveResources'
import { useModelArch } from '@/hooks/useModelArch'
import { contextChoices, estimateMemory } from '@/lib/memoryEstimate'
import { isAppleSilicon } from '@/lib/modelCompatibility'

type Verdict = 'ok' | 'tight' | 'short'

const VERDICT_STYLE: Record<Verdict, string> = {
  ok: 'text-green-700 dark:text-green-400',
  tight: 'text-yellow-700 dark:text-yellow-400',
  short: 'text-red-700 dark:text-red-400',
}

interface ModelMemoryInfoProps {
  weightsBytes: number
  projectorBytes?: number
  ggufUrl?: string
  configUrl?: string
  className?: string
}

/**
 * RAM and disk a model needs at a chosen context size, next to what this
 * machine has free right now.
 */
export function ModelMemoryInfo({
  weightsBytes,
  projectorBytes = 0,
  ggufUrl,
  configUrl,
  className,
}: ModelMemoryInfoProps) {
  const { t } = useTranslation()
  const hardware = useHardware((s) => s.hardwareData)
  const live = useLiveResources()
  const { arch, loading } = useModelArch({ ggufUrl, configUrl })
  const choices = useMemo(() => contextChoices(arch?.contextLength), [arch?.contextLength])
  const [ctx, setCtx] = useState(8192)
  useEffect(() => {
    if (!choices.includes(ctx)) setCtx(choices.includes(8192) ? 8192 : choices[0])
  }, [choices, ctx])

  const est = useMemo(
    () => estimateMemory({ weightsBytes, projectorBytes, ctx, arch }),
    [weightsBytes, projectorBytes, ctx, arch]
  )

  const unified = isAppleSilicon(hardware)
  const totalRam = live.totalRam ?? (hardware.total_memory ? hardware.total_memory * 1024 ** 2 : null)
  const ramVerdict: Verdict | null =
    live.availableRam == null || totalRam == null
      ? null
      : est.total <= live.availableRam
        ? 'ok'
        : est.total <= totalRam
          ? 'tight'
          : 'short'
  const diskVerdict: Verdict | null =
    live.diskFree == null ? null : est.disk * 1.05 <= live.diskFree ? 'ok' : 'short'

  const parts = [
    { key: 'weights', bytes: est.weights, color: 'bg-primary/80' },
    { key: 'kv', bytes: est.kvCache, color: 'bg-blue-500/80' },
    { key: 'compute', bytes: est.compute, color: 'bg-purple-500/70' },
    ...(est.projector ? [{ key: 'projector', bytes: est.projector, color: 'bg-orange-500/70' }] : []),
  ]

  return (
    <div className={cn('flex flex-col gap-3 text-sm', className)} data-testid="model-memory-info">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-muted-foreground mr-1">{t('jane:memory.context')}</span>
        {choices.map((c) => (
          <button
            key={c}
            type="button"
            onClick={() => setCtx(c)}
            className={cn(
              'rounded-md px-2 py-0.5 text-xs font-mono border',
              c === ctx ? 'bg-secondary text-foreground border-border' : 'text-muted-foreground border-transparent hover:border-border'
            )}
          >
            {c >= 1024 ? `${Math.round(c / 1024)}K` : c}
          </button>
        ))}
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-foreground font-medium">
            <MemoryStick className="size-4" />
            {unified ? t('jane:memory.needUnified') : t('jane:memory.needRam')}: ~{formatBytes(est.total)}
          </span>
          {ramVerdict && (
            <span className={cn('text-xs', VERDICT_STYLE[ramVerdict])}>
              {t(`jane:memory.ram.${ramVerdict}`, {
                free: formatBytes(live.availableRam ?? 0),
                total: formatBytes(totalRam ?? 0),
              })}
            </span>
          )}
        </div>
        <div className="flex h-2 w-full overflow-hidden rounded-full bg-secondary">
          {parts.map((p) => (
            <div
              key={p.key}
              className={p.color}
              style={{ width: `${(p.bytes / est.total) * 100}%` }}
              title={t(`jane:memory.part.${p.key}`)}
            />
          ))}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {parts.map((p) => (
            <span key={p.key} className="flex items-center gap-1.5">
              <span className={cn('size-2 rounded-full', p.color)} />
              {t(`jane:memory.part.${p.key}`)} {formatBytes(p.bytes)}
            </span>
          ))}
        </div>
        {!unified && live.freeVram != null && (
          <span className="text-xs text-muted-foreground">
            {t('jane:memory.vramFree', { free: formatBytes(live.freeVram) })}
          </span>
        )}
      </div>

      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-foreground font-medium">
          <HardDrive className="size-4" />
          {t('jane:memory.needDisk')}: {formatBytes(est.disk)}
        </span>
        {diskVerdict && (
          <span className={cn('text-xs', VERDICT_STYLE[diskVerdict])}>
            {t(`jane:memory.disk.${diskVerdict}`, { free: formatBytes(live.diskFree ?? 0) })}
          </span>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        {loading
          ? t('jane:memory.readingArch')
          : est.method === 'architecture' && arch
            ? t('jane:memory.methodArch', {
                layers: arch.blockCount,
                kvHeads: Array.isArray(arch.headCountKv)
                  ? Math.max(...arch.headCountKv)
                  : (arch.headCountKv ?? '?'),
                headDim: arch.keyLength ?? '?',
              })
            : t('jane:memory.methodHeuristic')}
      </p>
    </div>
  )
}
