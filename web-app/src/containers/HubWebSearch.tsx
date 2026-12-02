import { useEffect, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { ArrowUpRight, Download, Heart, Loader } from 'lucide-react'
import { route } from '@/constants/routes'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useHardware } from '@/hooks/useHardware'
import { isAppleSilicon } from '@/lib/modelCompatibility'
import { searchHuggingFace, type HfModelHit } from '@/lib/localRuntimes'
import { cn } from '@/lib/utils'

const compact = new Intl.NumberFormat(undefined, { notation: 'compact' })

/**
 * Hugging Face results for a Hub query, shown under the curated catalog so a
 * search is not limited to the models Jane lists. GGUF everywhere; MLX too on
 * Apple Silicon, where the MLX engine can run it.
 */
export function HubWebSearch({
  query,
  exclude,
  className,
}: {
  query: string
  /** Repo ids already shown as catalog cards. */
  exclude?: Set<string>
  className?: string
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const hardware = useHardware((s) => s.hardwareData)
  const withMlx = isAppleSilicon(hardware)
  const [hits, setHits] = useState<HfModelHit[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const q = query.trim()
  // A pasted repo id is resolved by the Hub itself.
  const active = q.length >= 2 && !q.includes('/')

  useEffect(() => {
    if (!active) {
      setHits([])
      setError(null)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    Promise.all([
      searchHuggingFace(q, 'gguf', controller.signal, 12),
      withMlx ? searchHuggingFace(q, 'mlx', controller.signal, 8) : Promise.resolve([]),
    ])
      .then(([gguf, mlx]) => {
        const merged = [...gguf, ...mlx].sort((a, b) => b.downloads - a.downloads)
        setHits(merged)
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(String(e?.message ?? e))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [q, active, withMlx])

  if (!active) return null
  const shown = hits.filter((h) => !exclude?.has(h.id))

  return (
    <section className={cn('flex flex-col gap-2', className)} data-testid="hub-web-search">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-medium text-foreground">{t('jane:hubSearch.title')}</h2>
        {loading && <Loader className="size-3.5 animate-spin text-muted-foreground" />}
      </div>
      <p className="text-xs text-muted-foreground">
        {withMlx ? t('jane:hubSearch.subtitleMlx') : t('jane:hubSearch.subtitle')}
      </p>
      {error && <p className="text-xs text-destructive">{error}</p>}
      {!loading && !error && shown.length === 0 && (
        <p className="text-sm text-muted-foreground">{t('jane:hubSearch.none', { query: q })}</p>
      )}
      <ul className="flex flex-col divide-y divide-border/50 rounded-lg border bg-card">
        {shown.map((hit) => {
          const [owner, name] = hit.id.split('/')
          return (
            <li key={hit.id}>
              <button
                type="button"
                className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-accent/50"
                onClick={() =>
                  navigate({
                    to: route.hub.model,
                    params: { modelId: name ?? hit.id },
                    search: { repo: hit.id },
                  })
                }
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm text-foreground" title={hit.id}>
                    {name ?? hit.id}
                  </div>
                  <div className="truncate text-xs text-muted-foreground">{owner}</div>
                </div>
                <span
                  className={cn(
                    'shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium uppercase',
                    hit.format === 'mlx'
                      ? 'bg-purple-500/10 text-purple-700 dark:text-purple-300'
                      : 'bg-secondary text-muted-foreground'
                  )}
                >
                  {hit.format}
                </span>
                <span className="hidden shrink-0 items-center gap-1 text-xs text-muted-foreground sm:flex">
                  <Download className="size-3" />
                  {compact.format(hit.downloads)}
                </span>
                <span className="hidden shrink-0 items-center gap-1 text-xs text-muted-foreground sm:flex">
                  <Heart className="size-3" />
                  {compact.format(hit.likes)}
                </span>
                <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" />
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
