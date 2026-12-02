import {
  Brain,
  Code2,
  Eye,
  Feather,
  FileSearch,
  Image as ImageIcon,
  Layers,
  Languages,
  MessageSquare,
  Mic,
  ScrollText,
  ShieldOff,
  Sigma,
  Wrench,
  type LucideIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/i18n/react-i18next-compat'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import type { Capability, ModelTagFilter, ModelTags, UseCase } from '@/lib/modelTags'

const USE_CASE_ICONS: Record<UseCase, LucideIcon> = {
  chat: MessageSquare,
  vision: Eye,
  audio: Mic,
  embedding: FileSearch,
  'image-gen': ImageIcon,
}

const CAPABILITY_ICONS: Record<Capability, LucideIcon> = {
  tools: Wrench,
  reasoning: Brain,
  coding: Code2,
  math: Sigma,
  'long-context': ScrollText,
  multilingual: Languages,
  small: Feather,
  moe: Layers,
  uncensored: ShieldOff,
}

interface ModelTagChipsProps {
  tags: ModelTags
  /** Show at most this many chips (use cases first). */
  limit?: number
  onSelect?: (tag: ModelTagFilter) => void
  /** Use the long "Image + Text → Text" labels instead of short ones. */
  long?: boolean
  className?: string
}

export function ModelTagChips({ tags, limit, onSelect, long, className }: ModelTagChipsProps) {
  const { t } = useTranslation()
  const items: { key: ModelTagFilter; kind: 'useCase' | 'capability' }[] = [
    ...tags.useCases.map((key) => ({ key, kind: 'useCase' as const })),
    ...tags.capabilities.map((key) => ({ key, kind: 'capability' as const })),
  ]
  const shown = limit ? items.slice(0, limit) : items
  const hidden = items.length - shown.length
  if (!items.length) return null

  return (
    <TooltipProvider>
      <div className={cn('flex flex-wrap gap-1.5', className)}>
        {shown.map(({ key, kind }) => {
          const Icon =
            kind === 'useCase'
              ? USE_CASE_ICONS[key as UseCase]
              : CAPABILITY_ICONS[key as Capability]
          const label =
            kind === 'useCase'
              ? t(long ? `jane:tags.useCase.${key}` : `jane:tags.useCaseShort.${key}`)
              : t(`jane:tags.capability.${key}`)
          const desc =
            kind === 'useCase'
              ? t(`jane:tags.useCaseDesc.${key}`)
              : t(`jane:tags.capabilityDesc.${key}`)
          const chip = (
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium whitespace-nowrap',
                kind === 'useCase'
                  ? 'bg-primary/10 text-foreground'
                  : 'bg-secondary text-muted-foreground',
                key === 'uncensored' && 'bg-red-500/10 text-red-700 dark:text-red-400',
                onSelect && 'cursor-pointer hover:ring-1 hover:ring-border'
              )}
              data-testid={`model-tag-${key}`}
              onClick={
                onSelect
                  ? (e) => {
                      e.stopPropagation()
                      onSelect(key)
                    }
                  : undefined
              }
            >
              <Icon className="size-3" />
              {label}
            </span>
          )
          return (
            <Tooltip key={key}>
              <TooltipTrigger asChild>{chip}</TooltipTrigger>
              <TooltipContent className="max-w-64">{desc}</TooltipContent>
            </Tooltip>
          )
        })}
        {hidden > 0 && (
          <span className="text-[11px] text-muted-foreground px-1">+{hidden}</span>
        )}
      </div>
    </TooltipProvider>
  )
}
