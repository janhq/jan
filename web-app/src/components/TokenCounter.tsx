import { useMemo, useEffect, useState, useRef, memo } from 'react'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { cn, formatTokenCount } from '@/lib/utils'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { useTokensCount, type TokenUsageSource } from '@/hooks/useTokensCount'
import { ThreadMessage } from '@janhq/core'
import {
  IconBrain,
  IconArrowUp,
  IconArrowDown,
  IconSum,
  IconRulerMeasure,
  IconStack2,
  IconPhoto,
  IconMicrophone,
  IconMoon,
  IconAdjustmentsAlt,
  IconArrowsMinimize,
  IconBulb,
  IconPencil,
} from '@tabler/icons-react'
import type { CompactionPoint } from '@/lib/model-window'
import type { StreamedTokenEstimate } from '@/lib/streamed-tokens'

interface TokenCounterProps {
  messages?: ThreadMessage[]
  className?: string
  compact?: boolean
  additionalTokens?: number
  /** Usage reported directly, for a surface that keeps no thread messages. */
  source?: TokenUsageSource
}

const WARN_PCT = 85
const OVER_PCT = 100

const formatExact = (num: number) => num.toLocaleString()

type Tier = 'ok' | 'warn' | 'over'

const tierOf = (pct: number | undefined): Tier => {
  if (pct === undefined) return 'ok'
  if (pct >= OVER_PCT) return 'over'
  if (pct >= WARN_PCT) return 'warn'
  return 'ok'
}

/**
 * The colour of the streamed estimate, by where it would take the window.
 * Never the settled value's plain foreground, so an estimate reads as one.
 */
const streamedCls = (tier: Tier) =>
  tier === 'over'
    ? 'text-destructive'
    : tier === 'warn'
      ? 'text-amber-500'
      : 'text-primary'

/** Stripes in the segment's text colour: the bar's estimated part. */
const STREAMED_STRIPES =
  'repeating-linear-gradient(135deg, currentColor 0 3px, transparent 3px 6px)'

const streamedTotal = (streamed: StreamedTokenEstimate | undefined) =>
  streamed ? streamed.reasoningTokens + streamed.outputTokens : 0

/**
 * The "+N" after the composer's count while a reply streams: what the request
 * in flight has added so far, estimated, coloured by where it would take the
 * window. It goes away once the step reports its usage, which then is the
 * count.
 */
function StreamedSuffix({ tokens, tier }: { tokens: number; tier: Tier }) {
  const { t } = useTranslation()
  if (tokens <= 0) return null
  return (
    <span
      data-testid="streamed-estimate"
      title={t('common:composer.contextStreamingHint')}
      className={cn('ml-1 italic', streamedCls(tier))}
    >
      +{formatTokenCount(tokens)}
    </span>
  )
}

/** The popup's rows for the streamed estimate, each shown once it has any. */
function StreamedRows({
  streamed,
  tier,
}: {
  streamed: StreamedTokenEstimate | undefined
  tier: Tier
}) {
  const { t } = useTranslation()
  if (!streamed) return null
  const valueClassName = cn('italic', streamedCls(tier))
  return (
    <>
      {streamed.reasoningTokens > 0 && (
        <Row
          icon={<IconBulb className="size-3.5" />}
          label={t('common:composer.contextStreamingThinking')}
          value={`+${formatExact(streamed.reasoningTokens)}`}
          valueClassName={valueClassName}
        />
      )}
      {streamed.outputTokens > 0 && (
        <Row
          icon={<IconPencil className="size-3.5" />}
          label={t('common:composer.contextStreamingOutput')}
          value={`+${formatExact(streamed.outputTokens)}`}
          valueClassName={valueClassName}
        />
      )}
    </>
  )
}

/**
 * When the history stops being sent whole: the threshold and how far off it
 * is, or that the thread never compacts. The threshold is where the next
 * request is compacted, so once past it the next message does it.
 */
function CompactionRows({
  compaction,
  totalTokens,
}: {
  compaction: CompactionPoint | undefined
  totalTokens: number
}) {
  const icon = <IconArrowsMinimize className="size-3.5" />
  if (!compaction) return <Row icon={icon} label="Auto compact" value="Off" />
  const verb = compaction.mode === 'compact' ? 'compact' : 'trim'
  const left = compaction.atTokens - totalTokens
  return (
    <>
      <Row
        icon={icon}
        label={compaction.mode === 'compact' ? 'Auto compact at' : 'Trims at'}
        value={formatExact(compaction.atTokens)}
      />
      <Row
        icon={icon}
        label={`Until ${verb}`}
        value={left > 0 ? formatExact(left) : 'Next message'}
      />
    </>
  )
}

export const TokenCounter = memo(function TokenCounter({
  messages = [],
  className,
  additionalTokens = 0,
  source,
}: TokenCounterProps) {
  const { t } = useTranslation()
  const { calculateTokens, ...tokenData } = useTokensCount(messages, source)

  const [prevTokenCount, setPrevTokenCount] = useState(0)
  const [isUpdating, setIsUpdating] = useState(false)
  const timersRef = useRef<{ update?: NodeJS.Timeout }>(
    {}
  )

  const handleCalculateTokens = () => {
    calculateTokens()
  }

  useEffect(() => {
    const currentTotal = tokenData.tokenCount + additionalTokens
    const timers = timersRef.current
    if (timers.update) clearTimeout(timers.update)

    if (currentTotal !== prevTokenCount) {
      setIsUpdating(true)
      timers.update = setTimeout(() => setIsUpdating(false), 250)
      setPrevTokenCount(currentTotal)
    }

    return () => {
      if (timers.update) clearTimeout(timers.update)
      }
  }, [tokenData.tokenCount, additionalTokens, prevTokenCount])

  const totalTokens = useMemo(
    () => tokenData.tokenCount + additionalTokens,
    [tokenData.tokenCount, additionalTokens]
  )

  const pct = useMemo(() => {
    if (!tokenData.maxTokens) return undefined
    return (totalTokens / tokenData.maxTokens) * 100
  }, [totalTokens, tokenData.maxTokens])

  const tier = tierOf(pct)

  // The settled count is what the provider reported; the streamed estimate
  // sits on top of it, apart, until the step's own usage replaces both.
  const streamed = streamedTotal(tokenData.streamedTokens)
  const streamedPct = tokenData.maxTokens
    ? (streamed / tokenData.maxTokens) * 100
    : undefined
  const streamedTier = tierOf(
    pct === undefined || streamedPct === undefined
      ? undefined
      : pct + streamedPct
  )

  // Remote providers report no context-window denominator, so a percentage is
  // meaningless. Show a plain total-tokens badge once a turn has counted tokens.
  if (!tokenData.maxTokens) {
    if (totalTokens + streamed <= 0) return null
    return (
      <TokenCountOnly
        totalTokens={totalTokens}
        inputTokens={tokenData.inputTokens}
        outputTokens={tokenData.outputTokens}
        modelDisplayName={tokenData.modelDisplayName}
        compaction={tokenData.compaction}
        streamedTokens={tokenData.streamedTokens}
        className={className}
      />
    )
  }

  const textCls =
    tier === 'over'
      ? 'text-destructive'
      : tier === 'warn'
        ? 'text-amber-500'
        : 'text-foreground'
  const barCls =
    tier === 'over'
      ? 'bg-destructive'
      : tier === 'warn'
        ? 'bg-amber-500'
        : 'bg-primary'

  const { inputTokens, outputTokens, modelProps, modelDisplayName } = tokenData
  const settledWidth = Math.min(pct ?? 0, 100)
  const streamedWidth =
    Math.min((pct ?? 0) + (streamedPct ?? 0), 100) - settledWidth
  const remaining = Math.max(0, tokenData.maxTokens - totalTokens)
  const showFittedBadge =
    tokenData.fitEnabled &&
    typeof tokenData.configuredCtxLen === 'number' &&
    tokenData.configuredCtxLen !== tokenData.maxTokens
  const hasModalities =
    tokenData.modalities?.vision || tokenData.modalities?.audio
  const showFooter =
    showFittedBadge ||
    hasModalities ||
    modelProps?.isSleeping ||
    (modelProps?.totalSlots !== undefined && modelProps.totalSlots > 1)

  return (
    <TooltipProvider delayDuration={isUpdating ? 1200 : 400}>
      <Tooltip>
        <TooltipTrigger asChild>
          <div
            className={cn('relative cursor-pointer', className)}
            onClick={handleCalculateTokens}
          >
            <div className="py-1 text-xs tabular-nums text-muted-foreground">
              {t('common:composer.context', {
                tokens: formatTokenCount(totalTokens),
              })}
              <StreamedSuffix tokens={streamed} tier={streamedTier} />
            </div>
          </div>
        </TooltipTrigger>
        <TooltipContent
          side="bottom"
          align="center"
          sideOffset={6}
          showArrow={false}
          className="min-w-72 max-w-80 bg-background border p-0 overflow-hidden"
        >
          {/* Header */}
          <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border">
            <IconBrain className="size-4 text-muted-foreground shrink-0" />
            <div className="flex-1 min-w-0">
              <div className="text-xs font-medium text-foreground">
                Context window
              </div>
              {modelDisplayName && (
                <div className="text-[11px] text-muted-foreground truncate">
                  {modelDisplayName}
                </div>
              )}
            </div>
            {modelProps?.isSleeping && (
              <IconMoon
                className="size-3.5 text-muted-foreground"
                aria-label="Model sleeping"
              />
            )}
          </div>

          {/* Progress block */}
          <div className="px-3 py-2.5">
            <div className="flex items-baseline justify-between mb-1.5">
              <span className="flex items-baseline gap-1.5">
                <span
                  className={cn(
                    'text-xl font-semibold tabular-nums leading-none',
                    textCls
                  )}
                >
                  {pct?.toFixed(1) ?? '0.0'}%
                </span>
                {streamed > 0 && streamedPct !== undefined && (
                  <span
                    data-testid="streamed-pct"
                    className={cn(
                      'text-xs italic tabular-nums',
                      streamedCls(streamedTier)
                    )}
                  >
                    +{streamedPct.toFixed(1)}%
                  </span>
                )}
              </span>
              <span className="text-xs text-muted-foreground tabular-nums font-mono">
                {formatTokenCount(totalTokens)} /{' '}
                {formatTokenCount(tokenData.maxTokens)}
              </span>
            </div>
            <div className="relative w-full h-1.5 bg-muted rounded-full overflow-hidden">
              <div
                className={cn(
                  'h-full rounded-full transition-all duration-500 ease-out',
                  barCls
                )}
                style={{ width: `${settledWidth}%` }}
              />
              {streamedWidth > 0 && (
                <div
                  data-testid="streamed-segment"
                  className={cn(
                    'absolute top-0 h-full opacity-70 transition-all duration-500 ease-out',
                    streamedCls(streamedTier)
                  )}
                  style={{
                    left: `${settledWidth}%`,
                    width: `${streamedWidth}%`,
                    backgroundImage: STREAMED_STRIPES,
                  }}
                />
              )}
              {tokenData.compaction && (
                <div
                  data-testid="compaction-marker"
                  title={`${tokenData.compaction.mode === 'compact' ? 'Auto compact' : 'Trims'} at ${formatExact(tokenData.compaction.atTokens)}`}
                  className="absolute top-0 h-full w-0.5 bg-foreground/60"
                  style={{
                    left: `${Math.min((tokenData.compaction.atTokens / tokenData.maxTokens) * 100, 100)}%`,
                  }}
                />
              )}
            </div>
            {tokenData.isOverflow && (
              <div className="mt-1.5 text-[11px] text-destructive leading-snug">
                {t('model-errors:lastRequestOverflowed')}
              </div>
            )}
          </div>

          {/* Token breakdown */}
          <div className="px-3 py-2 border-t border-border space-y-1.5">
            {typeof inputTokens === 'number' && inputTokens > 0 && (
              <Row
                icon={<IconArrowUp className="size-3.5" />}
                label="Prompt"
                value={formatExact(inputTokens)}
              />
            )}
            {typeof outputTokens === 'number' && outputTokens > 0 && (
              <Row
                icon={<IconArrowDown className="size-3.5" />}
                label="Completion"
                value={formatExact(outputTokens)}
              />
            )}
            <Row
              icon={<IconSum className="size-3.5" />}
              label="Used"
              value={formatExact(totalTokens)}
              strong
            />
            <StreamedRows
              streamed={tokenData.streamedTokens}
              tier={streamedTier}
            />
            <Row
              icon={<IconRulerMeasure className="size-3.5" />}
              label="Remaining"
              value={formatExact(remaining)}
            />
            <CompactionRows
              compaction={tokenData.compaction}
              totalTokens={totalTokens}
            />
          </div>

          {/* Footer: fit + slots + modalities */}
          {showFooter && (
            <div className="px-3 py-2 border-t border-border flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
              {showFittedBadge && (
                <span
                  className="flex items-center gap-1"
                  title={`Configured ctx_len: ${formatExact(tokenData.configuredCtxLen!)}`}
                >
                  <IconAdjustmentsAlt className="size-3" />
                  Fitted to {formatTokenCount(tokenData.maxTokens)}
                </span>
              )}
              {modelProps?.totalSlots !== undefined &&
                modelProps.totalSlots > 1 && (
                  <span className="flex items-center gap-1">
                    <IconStack2 className="size-3" />
                    {modelProps.totalSlots} slots
                  </span>
                )}
              {tokenData.modalities?.vision && (
                <span
                  className="flex items-center gap-1"
                  title="Vision input supported"
                >
                  <IconPhoto className="size-3" />
                  Vision
                </span>
              )}
              {tokenData.modalities?.audio && (
                <span
                  className="flex items-center gap-1"
                  title="Audio input supported"
                >
                  <IconMicrophone className="size-3" />
                  Audio
                </span>
              )}
            </div>
          )}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
})

function TokenCountOnly({
  totalTokens,
  inputTokens,
  outputTokens,
  modelDisplayName,
  compaction,
  streamedTokens,
  className,
}: {
  totalTokens: number
  inputTokens?: number
  outputTokens?: number
  modelDisplayName?: string
  compaction?: CompactionPoint
  streamedTokens?: StreamedTokenEstimate
  className?: string
}) {
  const { t } = useTranslation()
  return (
    <TooltipProvider delayDuration={400}>
      <Tooltip>
        <TooltipTrigger asChild>
          <div className={cn('relative cursor-default', className)}>
            <div className="flex items-center gap-1.5 py-1 text-muted-foreground">
              <span className="text-xs tabular-nums text-muted-foreground">
                {t('common:composer.context', {
                  tokens: formatTokenCount(totalTokens),
                })}
                <StreamedSuffix
                  tokens={streamedTotal(streamedTokens)}
                  tier="ok"
                />
              </span>
            </div>
          </div>
        </TooltipTrigger>
        <TooltipContent
          side="bottom"
          align="center"
          sideOffset={6}
          showArrow={false}
          className="min-w-56 max-w-72 bg-background border p-0 overflow-hidden"
        >
          <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border">
            <IconBrain className="size-4 text-muted-foreground shrink-0" />
            <div className="flex-1 min-w-0">
              <div className="text-xs font-medium text-foreground">
                Token usage
              </div>
              {modelDisplayName && (
                <div className="text-[11px] text-muted-foreground truncate">
                  {modelDisplayName}
                </div>
              )}
            </div>
          </div>
          <div className="px-3 py-2 space-y-1.5">
            {typeof inputTokens === 'number' && inputTokens > 0 && (
              <Row
                icon={<IconArrowUp className="size-3.5" />}
                label="Prompt"
                value={formatExact(inputTokens)}
              />
            )}
            {typeof outputTokens === 'number' && outputTokens > 0 && (
              <Row
                icon={<IconArrowDown className="size-3.5" />}
                label="Completion"
                value={formatExact(outputTokens)}
              />
            )}
            <Row
              icon={<IconSum className="size-3.5" />}
              label="Used"
              value={formatExact(totalTokens)}
              strong
            />
            <StreamedRows streamed={streamedTokens} tier="ok" />
            <CompactionRows compaction={compaction} totalTokens={totalTokens} />
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

function Row({
  icon,
  label,
  value,
  strong,
  valueClassName,
}: {
  icon: React.ReactNode
  label: string
  value: string
  strong?: boolean
  valueClassName?: string
}) {
  return (
    <div className="flex items-center justify-between text-xs">
      <span className="flex items-center gap-1.5 text-muted-foreground">
        {icon}
        {label}
      </span>
      <span
        className={cn(
          'font-mono tabular-nums',
          strong ? 'text-foreground font-semibold' : 'text-foreground',
          valueClassName
        )}
      >
        {value}
      </span>
    </div>
  )
}
