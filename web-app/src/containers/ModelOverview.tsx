/**
 * The Jane additions to a model's Hub page, split so the page keeps one of
 * each thing: tags in the page header, an overview below it, and the
 * device/memory panel inside the existing Variants section.
 */
import { memo, useMemo, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { AlertTriangle, ChevronRight, Sparkles } from 'lucide-react'
import { route } from '@/constants/routes'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { cn, formatBytes } from '@/lib/utils'
import { parseFileSize } from '@/lib/modelCompatibility'
import { deriveModelTags, RUNNABLE_USE_CASES, type ModelTagFilter } from '@/lib/modelTags'
import { useModelVariants } from '@/hooks/useModelVariants'
import { ModelMemoryInfo } from '@/containers/ModelMemoryInfo'
import { ModelTagChips } from '@/containers/ModelTagChips'
import { RenderMarkdown } from '@/containers/RenderMarkdown'
import { prepareReadme } from '@/lib/readme'
import type { CatalogModel } from '@/services/models/types'

function useGoToTag() {
  const navigate = useNavigate()
  return (tag: ModelTagFilter) => navigate({ to: route.hub.index, search: { tag } as never })
}

/** Task and strength tags for the page header; each opens the Hub filtered by it. */
export function ModelHeaderTags({ model }: { model: CatalogModel }) {
  const tags = useMemo(() => deriveModelTags(model), [model])
  const goToTag = useGoToTag()
  return <ModelTagChips tags={tags} onSelect={goToTag} long />
}

/** What the model is for, what it is good at, what to watch out for. */
export const ModelOverview = memo(function ModelOverview({
  model,
  readme,
}: {
  model: CatalogModel
  /** The repo README, shown as the author's model card at the end. */
  readme?: { content: string; loading: boolean; url: string }
}) {
  const { t } = useTranslation()
  const tags = useMemo(() => deriveModelTags(model), [model])
  const { variants } = useModelVariants(model)

  const runnable = tags.useCases.some((u) => RUNNABLE_USE_CASES.includes(u))
  const strengths = tags.capabilities.filter((c) => c !== 'uncensored')
  const notes: string[] = []
  if (tags.capabilities.includes('uncensored')) notes.push(t('jane:tags.capabilityDesc.uncensored'))
  if (!runnable) notes.push(t('jane:tags.notRunnable'))
  if (tags.useCases.includes('embedding')) notes.push(t('jane:tags.noteEmbedding'))
  if (tags.capabilities.includes('reasoning')) notes.push(t('jane:tags.noteReasoning'))
  if ((tags.params?.total ?? 0) >= 30) notes.push(t('jane:tags.noteHeavy'))

  const minBytes = variants[0]?.bytes
  const maxBytes = variants[variants.length - 1]?.bytes

  return (
    <section className="mb-8" data-testid="model-overview">
      <div className="flex items-center gap-2 mb-4">
        <Sparkles className="size-5 text-muted-foreground" />
        <h2 className="text-lg font-semibold text-foreground">{t('jane:tags.overview')}</h2>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-[1fr_auto] gap-x-10 gap-y-5">
        <div className="flex flex-col gap-4 min-w-0">
          <OverviewList
            title={t('jane:tags.goodFor')}
            items={tags.useCases.map((u) => ({
              name: t(`jane:tags.useCase.${u}`),
              desc: t(`jane:tags.useCaseDesc.${u}`),
            }))}
          />
          {strengths.length > 0 && (
            <OverviewList
              title={t('jane:tags.strengths')}
              items={strengths.map((c) => ({
                name: t(`jane:tags.capability.${c}`),
                desc: t(`jane:tags.capabilityDesc.${c}`),
              }))}
            />
          )}
          {notes.length > 0 && (
            <div>
              <h3 className="text-sm font-medium text-foreground mb-1.5 flex items-center gap-1.5">
                <AlertTriangle className="size-3.5 text-yellow-600" />
                {t('jane:tags.notes')}
              </h3>
              <ul className="flex flex-col gap-1.5 text-sm text-muted-foreground list-disc pl-4">
                {notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <dl className="grid grid-cols-[auto_1fr] content-start gap-x-4 gap-y-2 text-sm md:min-w-56">
          {tags.params && (
            <>
              <dt className="text-muted-foreground">{t('jane:tags.parameters')}</dt>
              <dd className="text-foreground">
                {tags.params.active
                  ? t('jane:tags.paramsMoe', { ...tags.params })
                  : t('jane:tags.paramsDense', { ...tags.params })}
              </dd>
            </>
          )}
          <dt className="text-muted-foreground">{t('jane:tags.format')}</dt>
          <dd className="text-foreground uppercase">{tags.format}</dd>
          {minBytes && maxBytes && (
            <>
              <dt className="text-muted-foreground">{t('jane:tags.sizes')}</dt>
              <dd className="text-foreground">
                {minBytes === maxBytes
                  ? formatBytes(minBytes)
                  : t('jane:tags.sizeRange', {
                      min: formatBytes(minBytes),
                      max: formatBytes(maxBytes),
                    })}
              </dd>
            </>
          )}
        </dl>
      </div>
      {readme && <ModelCard {...readme} />}
    </section>
  )
})

/** The author's README, collapsed: the overview above is the summary. */
function ModelCard({ content, loading, url }: { content: string; loading: boolean; url: string }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const body = useMemo(() => (content ? prepareReadme(content, url) : ''), [content, url])
  if (!loading && !body) return null
  return (
    <div className="mt-6 border-t border-border/60 pt-4">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 text-left text-sm font-medium text-foreground"
        aria-expanded={open}
      >
        <ChevronRight className={cn('size-4 text-muted-foreground transition-transform', open && 'rotate-90')} />
        {t('jane:tags.modelCard')}
        <span className="text-xs font-normal text-muted-foreground">{t('jane:tags.modelCardHint')}</span>
      </button>
      {open && (
        <div className="mt-4 prose prose-invert max-w-none">
          {loading ? (
            <p className="text-sm text-muted-foreground">{t('jane:tags.modelCardLoading')}</p>
          ) : (
            <RenderMarkdown content={body} />
          )}
        </div>
      )}
    </div>
  )
}

function OverviewList({ title, items }: { title: string; items: { name: string; desc: string }[] }) {
  return (
    <div>
      <h3 className="text-sm font-medium text-foreground mb-1.5">{title}</h3>
      <ul className="flex flex-col gap-1.5 text-sm text-muted-foreground">
        {items.map((i) => (
          <li key={i.name}>
            <span className="text-foreground">{i.name}</span>
            {' – '}
            {i.desc}
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * The selected variant's RAM and disk needs against this machine, shown above
 * the Variants table; rows of the table choose the variant.
 */
export const VariantMemoryPanel = memo(function VariantMemoryPanel({
  model,
  selectedId,
  className,
}: {
  model: CatalogModel
  selectedId: string | null
  className?: string
}) {
  const { t } = useTranslation()
  const tags = useMemo(() => deriveModelTags(model), [model])
  const { variants, recommended } = useModelVariants(model)
  const runnable = tags.useCases.some((u) => RUNNABLE_USE_CASES.includes(u))
  if (!runnable || variants.length === 0) return null

  const selected =
    variants.find((v) => v.id === selectedId) ??
    variants.find((v) => v.id === recommended?.id) ??
    variants[0]
  const projectorBytes = tags.useCases.includes('vision')
    ? (parseFileSize(model.mmproj_models?.[0]?.file_size) ?? 0)
    : 0

  return (
    <div className={cn('rounded-lg border bg-card p-4 flex flex-col gap-3', className)}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-sm font-medium text-foreground">
          {t('jane:memory.forVariant', { variant: selected.label })}
        </span>
        <span className="text-xs text-muted-foreground">
          {recommended
            ? t('jane:tags.recommended', { quant: recommended.label })
            : t('jane:tags.noneFits')}
        </span>
      </div>
      <ModelMemoryInfo
        weightsBytes={selected.bytes}
        projectorBytes={projectorBytes}
        ggufUrl={selected.url}
        configUrl={model.is_mlx ? model.config : undefined}
      />
      {variants.length > 1 && (
        <p className="text-xs text-muted-foreground">{t('jane:memory.pickRow')}</p>
      )}
    </div>
  )
})
