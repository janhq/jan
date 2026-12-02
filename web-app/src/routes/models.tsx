/* eslint-disable @typescript-eslint/no-explicit-any */
import { createFileRoute, Link } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Loader, RefreshCw, Search, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { route } from '@/constants/routes'
import HeaderPage from '@/containers/HeaderPage'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useLocalRuntimes } from '@/hooks/useLocalRuntimes'
import { useLiveResources } from '@/hooks/useLiveResources'
import {
  MODEL_ENGINES,
  deleteInstalledModel,
  listBuiltInModels,
  listRuntimeModels,
  type InstalledModel,
  type ModelEngine,
} from '@/lib/installedModels'
import { cn, formatBytes, getProviderLogo, getProviderTitle } from '@/lib/utils'

export const Route = createFileRoute(route.installedModels as any)({
  component: InstalledModelsPage,
})

type SortKey = 'size' | 'name'

function InstalledModelsPage() {
  const { t } = useTranslation()
  const refreshRuntimes = useLocalRuntimes((s) => s.refresh)
  const runtimes = useLocalRuntimes((s) => s.runtimes)
  // Re-list built-in engines whenever their provider lists change (download, delete).
  const providers = useModelProvider((s) => s.providers)
  const live = useLiveResources()
  const [builtIn, setBuiltIn] = useState<InstalledModel[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [engine, setEngine] = useState<ModelEngine | 'all'>('all')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<SortKey>('size')
  const [confirm, setConfirm] = useState<InstalledModel | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)

  const loadBuiltIn = useCallback(async () => {
    const lists = await Promise.all(
      (['llamacpp', 'mlx'] as const).map((e) => listBuiltInModels(e).catch(() => []))
    )
    setBuiltIn(lists.flat())
  }, [])

  const builtInIds = providers
    .filter((p) => p.provider === 'llamacpp' || p.provider === 'mlx')
    .flatMap((p) => p.models.map((m) => m.id))
    .join('|')
  useEffect(() => {
    void loadBuiltIn()
  }, [loadBuiltIn, builtInIds])

  useEffect(() => {
    void refreshRuntimes()
  }, [refreshRuntimes])

  const refreshAll = async () => {
    setBusy(true)
    await Promise.all([loadBuiltIn(), refreshRuntimes()])
    setBusy(false)
  }

  const all = useMemo(
    () => [
      ...(builtIn ?? []),
      ...(runtimes.ollama.running ? listRuntimeModels('ollama') : []),
      ...(runtimes.lmstudio.running ? listRuntimeModels('lmstudio') : []),
    ],
    // runtimes changes on every probe; the lists derive from it.
    [builtIn, runtimes]
  )

  const totals = useMemo(() => {
    const by = Object.fromEntries(MODEL_ENGINES.map((e) => [e, { count: 0, bytes: 0 }])) as Record<
      ModelEngine,
      { count: number; bytes: number }
    >
    for (const m of all) {
      by[m.engine].count++
      by[m.engine].bytes += m.sizeBytes ?? 0
    }
    return { by, bytes: all.reduce((s, m) => s + (m.sizeBytes ?? 0), 0) }
  }, [all])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return all
      .filter((m) => engine === 'all' || m.engine === engine)
      .filter((m) => !q || m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q))
      .sort((a, b) =>
        sort === 'size'
          ? (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0)
          : a.name.localeCompare(b.name)
      )
  }, [all, engine, query, sort])

  const remove = async (model: InstalledModel) => {
    setConfirm(null)
    setDeleting(model.key)
    try {
      await deleteInstalledModel(model)
      if (model.engine === 'llamacpp' || model.engine === 'mlx') await loadBuiltIn()
      toast.success(
        t('jane:models.deleted', {
          name: model.name,
          size: model.sizeBytes ? formatBytes(model.sizeBytes) : '—',
        })
      )
    } catch (error) {
      toast.error(t('jane:models.deleteFailed', { name: model.name }), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setDeleting(null)
    }
  }

  const loading = builtIn === null

  return (
    <div className="flex flex-col h-svh w-full">
      <HeaderPage>
        <div className="flex items-center justify-between h-10 w-full">
          <span className="font-medium text-foreground">{t('jane:models.title')}</span>
          <Button
            variant="ghost"
            size="sm"
            className="relative z-20"
            onClick={() => void refreshAll()}
            aria-label={t('jane:runtimes.refresh')}
          >
            <RefreshCw className={cn('size-4', busy && 'animate-spin')} />
            <span className="hidden sm:inline">{t('jane:runtimes.refresh')}</span>
          </Button>
        </div>
      </HeaderPage>
      <div className="p-4 w-full h-[calc(100%-60px)] overflow-y-auto">
        <div className="flex flex-col gap-5 w-full md:w-4/5 xl:w-4/6 mx-auto pb-10">
          <section className="rounded-lg border border-border/60 p-4 flex flex-col gap-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div className="flex items-baseline gap-2">
                <span className="font-studio text-2xl font-medium tabular-nums text-foreground">
                  {formatBytes(totals.bytes)}
                </span>
                <span className="text-sm text-muted-foreground">
                  {t('jane:models.usedBy', { count: all.length })}
                </span>
              </div>
              {live.diskFree != null && (
                <span className="text-xs text-muted-foreground">
                  {t('jane:models.diskFree', { size: formatBytes(live.diskFree) })}
                </span>
              )}
            </div>
            {totals.bytes > 0 && (
              <div className="flex h-2 w-full overflow-hidden rounded-full bg-muted" aria-hidden>
                {MODEL_ENGINES.filter((e) => totals.by[e].bytes > 0).map((e) => (
                  <div
                    key={e}
                    className={ENGINE_BAR[e]}
                    style={{ width: `${(totals.by[e].bytes / totals.bytes) * 100}%` }}
                  />
                ))}
              </div>
            )}
            <div className="flex flex-wrap gap-1.5" role="tablist">
              <EngineChip
                selected={engine === 'all'}
                onClick={() => setEngine('all')}
                label={t('jane:models.all')}
                count={all.length}
              />
              {MODEL_ENGINES.map((e) => (
                <EngineChip
                  key={e}
                  engine={e}
                  selected={engine === e}
                  onClick={() => setEngine(e)}
                  label={getProviderTitle(e)}
                  count={totals.by[e].count}
                  size={totals.by[e].bytes}
                  off={(e === 'ollama' || e === 'lmstudio') && !runtimes[e].running}
                />
              ))}
            </div>
          </section>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-48">
              <Search className="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('jane:models.search')}
                className="pl-8"
              />
            </div>
            <div className="flex items-center gap-1 text-xs">
              <span className="text-muted-foreground mr-1">{t('jane:models.sortBy')}</span>
              {(['size', 'name'] as SortKey[]).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setSort(k)}
                  className={cn(
                    'rounded-md border px-2 py-1 transition-colors',
                    sort === k
                      ? 'border-primary/60 text-foreground'
                      : 'border-border text-muted-foreground hover:text-foreground'
                  )}
                >
                  {t(`jane:models.sort.${k}`)}
                </button>
              ))}
            </div>
          </div>

          {loading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader className="size-4 animate-spin" />
              {t('jane:tools.checking')}
            </div>
          ) : shown.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border/60 p-8 text-center text-sm text-muted-foreground">
              {all.length === 0 ? t('jane:models.empty') : t('jane:models.noMatch')}{' '}
              <Link to={route.hub.index} className="text-foreground underline underline-offset-2">
                {t('jane:runtimes.openHub')}
              </Link>
            </div>
          ) : (
            <ul className="flex flex-col divide-y divide-border/40 rounded-lg border border-border/60">
              {shown.map((m) => (
                <li key={m.key} className="flex items-center gap-3 px-4 py-3 min-w-0">
                  <img src={getProviderLogo(m.engine)} alt="" className="size-6 shrink-0 rounded-md" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-foreground" title={m.id}>
                      {m.name}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                      <span>{getProviderTitle(m.engine)}</span>
                      {m.detail && <span className="font-mono">{m.detail}</span>}
                      {m.embedding && <span>{t('jane:runtimes.embedding')}</span>}
                      {m.loaded && (
                        <span className="text-green-700 dark:text-green-400">
                          {t('jane:runtimes.loaded')}
                        </span>
                      )}
                    </div>
                  </div>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                    {m.sizeBytes ? formatBytes(m.sizeBytes) : '—'}
                  </span>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="shrink-0 text-muted-foreground hover:text-destructive"
                    disabled={deleting !== null}
                    aria-label={t('jane:models.delete', { name: m.name })}
                    title={t('jane:models.delete', { name: m.name })}
                    onClick={() => setConfirm(m)}
                  >
                    {deleting === m.key ? (
                      <Loader className="size-4 animate-spin" />
                    ) : (
                      <Trash2 className="size-4" />
                    )}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <Dialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('jane:models.confirmTitle', { name: confirm?.name })}</DialogTitle>
            <DialogDescription>
              {t('jane:models.confirmBody', {
                size: confirm?.sizeBytes ? formatBytes(confirm.sizeBytes) : '—',
              })}
              {confirm && (confirm.engine === 'ollama' || confirm.engine === 'lmstudio') && (
                <>
                  {' '}
                  {t('jane:models.confirmShared', { app: getProviderTitle(confirm.engine) })}
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">{t('common:cancel')}</Button>
            </DialogClose>
            <Button variant="destructive" onClick={() => confirm && void remove(confirm)}>
              {t('jane:models.confirmDelete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

const ENGINE_BAR: Record<ModelEngine, string> = {
  llamacpp: 'bg-primary',
  mlx: 'bg-sky-500',
  ollama: 'bg-foreground/60',
  lmstudio: 'bg-violet-500',
}

function EngineChip({
  engine,
  selected,
  onClick,
  label,
  count,
  size,
  off,
}: {
  engine?: ModelEngine
  selected: boolean
  onClick: () => void
  label: string
  count: number
  size?: number
  off?: boolean
}) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onClick}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors',
        selected
          ? 'border-primary/60 text-foreground'
          : 'border-border text-muted-foreground hover:border-foreground/40 hover:text-foreground'
      )}
    >
      {engine && <span className={cn('size-2 rounded-full', ENGINE_BAR[engine])} />}
      {label}
      <span className="font-mono tabular-nums opacity-70">
        {off ? t('jane:runtimes.stopped') : count}
        {!off && size ? ` · ${formatBytes(size)}` : ''}
      </span>
    </button>
  )
}
