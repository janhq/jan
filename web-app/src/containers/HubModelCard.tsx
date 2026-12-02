import { memo, useMemo } from 'react'
import { useNavigate } from '@tanstack/react-router'
import {
  IconChevronDown,
  IconChevronUp,
  IconDownload,
  IconEye,
  IconFileCode,
  IconTool,
} from '@tabler/icons-react'
import { route } from '@/constants/routes'
import { DEFAULT_MODEL_QUANTIZATIONS } from '@/constants/models'
import { Card, CardItem } from '@/containers/Card'
import { DeviceFitBadge } from '@/containers/DeviceFitBadge'
import { DownloadButtonPlaceholder } from '@/containers/DownloadButton'
import { MlxModelDownloadAction } from '@/containers/MlxModelDownloadAction'
import { ModelDownloadAction } from '@/containers/ModelDownloadAction'
import { ModelInfoHoverCard } from '@/containers/ModelInfoHoverCard'
import { ModelTagChips } from '@/containers/ModelTagChips'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { sumMlxModelBytes } from '@/lib/modelCompatibility'
import { extractDescription, extractModelName, selectDefaultQuant } from '@/lib/models'
import { deriveModelTags, type ModelTagFilter } from '@/lib/modelTags'
import { plainTextPreview } from '@/lib/readme'
import { cn, formatBytes } from '@/lib/utils'
import { getQuantTier, hubModelBytes } from '@/lib/hubModel'
import type { CatalogModel } from '@/services/models/types'

const isRecommendedModel = (name: string) =>
  extractModelName(name)?.toLowerCase() === 'jan-nano-gguf'

interface HubModelCardProps {
  model: CatalogModel
  expanded: boolean
  onToggle: (modelName: string) => void
  onTag: (tag: ModelTagFilter) => void
  onUseModel: (modelId: string) => void
}

/**
 * One catalog model in the Hub list. Memoized: the list re-renders on every
 * keystroke and filter change, and a card only needs to when its own model or
 * expanded state changes.
 */
export const HubModelCard = memo(function HubModelCard({
  model,
  expanded,
  onToggle,
  onTag,
  onUseModel,
}: HubModelCardProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()

  const derived = useMemo(() => {
    const defaultQuant = selectDefaultQuant(model.quants, DEFAULT_MODEL_QUANTIZATIONS)
    return {
      name: extractModelName(model.model_name) || '',
      defaultQuant,
      sizeLabel: model.is_mlx
        ? formatBytes(sumMlxModelBytes(model) || undefined)
        : defaultQuant?.file_size,
      bytes: hubModelBytes(model),
      description: plainTextPreview(extractDescription(model.description)),
      tags: deriveModelTags(model),
    }
  }, [model])

  const quants = model.quants ?? []

  const open = () => {
    const name = model.model_name
    const isHfRepo = name.includes('/')
    navigate({
      to: route.hub.model,
      params: { modelId: isHfRepo ? name.split('/').pop()! : name },
      search: isHfRepo ? { repo: name } : {},
    })
  }

  return (
    <Card
      header={
        <div className="flex items-start justify-between gap-x-3">
          <div className="cursor-pointer min-w-0 flex-1" onClick={open}>
            <h1
              className={cn(
                'text-foreground font-medium text-base capitalize sm:max-w-none',
                isRecommendedModel(model.model_name) && 'hub-model-card-step'
              )}
              title={derived.name}
            >
              {derived.name}
            </h1>
          </div>
          <div className="shrink-0 flex flex-col items-end gap-2">
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground font-medium text-xs">
                {derived.sizeLabel}
              </span>
              <DeviceFitBadge modelBytes={derived.bytes} />
              <ModelInfoHoverCard
                model={model}
                defaultModelQuantizations={DEFAULT_MODEL_QUANTIZATIONS}
                variant={derived.defaultQuant}
                isDefaultVariant={true}
              />
            </div>
            {model.is_mlx ? (
              <MlxModelDownloadAction model={model} />
            ) : (
              <DownloadButtonPlaceholder model={model} handleUseModel={onUseModel} />
            )}
          </div>
        </div>
      }
    >
      {derived.description && (
        <p
          className="line-clamp-2 mt-3 text-muted-foreground leading-normal select-none cursor-pointer"
          onClick={open}
        >
          {derived.description}
        </p>
      )}
      <ModelTagChips className="mt-2" limit={6} tags={derived.tags} onSelect={onTag} />
      <div className="flex items-center gap-2 mt-2">
        <span className="capitalize text-foreground">
          {t('hub:by')} {model.developer}
        </span>
        <div className="flex items-center gap-4 ml-2">
          <div className="flex items-center gap-1">
            <IconDownload size={18} className="text-muted-foreground" title={t('hub:downloads')} />
            <span className="text-foreground">{model.downloads || 0}</span>
          </div>
          {!model.is_mlx && (
            <div className="flex items-center gap-1">
              <IconFileCode size={20} className="text-muted-foreground" title={t('hub:variants')} />
              <span className="text-foreground">{quants.length}</span>
            </div>
          )}
          {model.is_mlx && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="text-xs font-medium px-1.5 py-0.5 rounded bg-secondary text-muted-foreground">
                  MLX
                </span>
              </TooltipTrigger>
              <TooltipContent>
                <p>Requires MLX engine (Apple Silicon only)</p>
              </TooltipContent>
            </Tooltip>
          )}
          <div className="flex gap-1.5 items-center">
            {(model.num_mmproj ?? 0) > 0 && (
              <span className="inline-flex items-center gap-1 text-xs font-medium px-1.5 py-0.5 rounded bg-secondary text-foreground/80">
                <IconEye size={13} />
                {t('multimodal')}
              </span>
            )}
            {model.tools && (
              <span className="inline-flex items-center gap-1 text-xs font-medium px-1.5 py-0.5 rounded bg-secondary text-foreground/80">
                <IconTool size={13} />
                {t('tools')}
              </span>
            )}
          </div>
        </div>
        {quants.length > 1 && (
          <button
            className="flex items-center gap-1 hub-show-variants-step ml-auto"
            onClick={() => onToggle(model.model_name)}
          >
            <span className="text-foreground">{t('hub:showVariants')}</span>
            {expanded ? (
              <IconChevronUp size={18} className="text-muted-foreground" />
            ) : (
              <IconChevronDown size={18} className="text-muted-foreground" />
            )}
          </button>
        )}
      </div>
      {expanded && quants.length > 0 && (
        <div className="mt-5">
          {quants.map((variant) => {
            const tier = getQuantTier(variant.model_id)
            return (
              <CardItem
                key={variant.model_id}
                title={
                  <div className="flex items-center gap-2">
                    <span>{variant.model_id}</span>
                    {tier && (
                      <span className={cn('text-xs font-medium px-1.5 py-0.5 rounded', tier.className)}>
                        {tier.label}
                      </span>
                    )}
                    {variant.model_id === derived.defaultQuant?.model_id && (
                      <span className="text-xs font-medium px-1.5 py-0.5 rounded bg-primary/10 text-primary">
                        Recommended
                      </span>
                    )}
                  </div>
                }
                actions={
                  <div className="flex items-center gap-2">
                    <p className="text-muted-foreground font-medium text-xs">{variant.file_size}</p>
                    <ModelInfoHoverCard
                      model={model}
                      variant={variant}
                      defaultModelQuantizations={DEFAULT_MODEL_QUANTIZATIONS}
                    />
                    {model.is_mlx ? (
                      <MlxModelDownloadAction model={model} />
                    ) : (
                      <ModelDownloadAction variant={variant} model={model} />
                    )}
                  </div>
                }
              />
            )
          })}
        </div>
      )}
    </Card>
  )
})
