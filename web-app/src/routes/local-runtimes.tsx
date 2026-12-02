/* eslint-disable @typescript-eslint/no-explicit-any */
import { createFileRoute, Link } from '@tanstack/react-router'
import { memo, useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/shallow'
import { Check, ChevronDown, ChevronRight, Download, ExternalLink, Loader, Play, RefreshCw, X } from 'lucide-react'
import { toast } from 'sonner'
import { route } from '@/constants/routes'
import HeaderPage from '@/containers/HeaderPage'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { DeviceFitBadge } from '@/containers/DeviceFitBadge'
import { Input } from '@/components/ui/input'
import { LocalToolsPanel } from '@/containers/LocalToolsPanel'
import { OllamaModelCombobox } from '@/containers/OllamaModelCombobox'
import { useLocalTools } from '@/hooks/useLocalTools'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useHardware } from '@/hooks/useHardware'
import { isAppleSilicon } from '@/lib/modelCompatibility'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { cn, formatBytes, getProviderLogo } from '@/lib/utils'
import { openExternalUrl } from '@/lib/externalLink'
import {
  LOCAL_RUNTIMES,
  OLLAMA_SUGGESTIONS,
  fetchOllamaArch,
  hfPullName,
  listGgufFiles,
  searchHuggingFace,
  type HfGgufFile,
  type HfGgufRepo,
  type LocalRuntimeId,
} from '@/lib/localRuntimes'
import { useLocalRuntimes, type DownloadJob } from '@/hooks/useLocalRuntimes'
import { useDeviceProfile } from '@/hooks/useDeviceProfile'
import { useLiveResourcesPolling, useLiveResourcesStore } from '@/hooks/useLiveResources'
import { estimateMemory } from '@/lib/memoryEstimate'
import { runtimeHost } from '@/hooks/useLocalRuntimes'
import type { GgufArch } from '@/lib/ggufMetadata'

const MODELS_PREVIEW = 6
const HF_PAGE = 20

export const Route = createFileRoute(route.localRuntimes as any)({
  component: LocalRuntimesPage,
})

const RUNTIME_IDS: LocalRuntimeId[] = ['ollama', 'lmstudio']

function LocalRuntimesPage() {
  const { t } = useTranslation()
  const refresh = useLocalRuntimes((s) => s.refresh)
  const detectTools = useLocalTools((s) => s.detect)
  const ensureBenchmark = useDeviceProfile((s) => s.ensureBenchmark)
  const [busy, setBusy] = useState(false)
  const appleSilicon = isAppleSilicon(useHardware((s) => s.hardwareData))

  const refreshAll = async () => {
    setBusy(true)
    await Promise.all([refresh(), detectTools()])
    setBusy(false)
  }

  useEffect(() => {
    void refresh()
    void detectTools()
    ensureBenchmark()
  }, [refresh, detectTools, ensureBenchmark])

  return (
    <div className="flex flex-col h-svh w-full">
      <HeaderPage>
        <div className="flex items-center justify-between h-10 w-full">
          <span className="font-medium text-foreground">{t('jane:runtimes.title')}</span>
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
        <div className="flex flex-col gap-6 w-full md:w-4/5 xl:w-4/6 mx-auto pb-10">
          <p className="text-sm text-muted-foreground leading-relaxed">
            {t('jane:runtimes.subtitle')}{' '}
            <Link to={route.hub.index} className="text-foreground underline underline-offset-2">
              {t('jane:runtimes.openHub')}
            </Link>
          </p>

          <section className="flex flex-col gap-3">
            <SectionTitle>{t('jane:runtimes.runtimesHeading')}</SectionTitle>
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
              <BuiltInEngineCard id="llamacpp" />
              {appleSilicon && <BuiltInEngineCard id="mlx" />}
            </div>
          </section>

          <section className="flex flex-col gap-3">
            <SectionTitle>{t('jane:runtimes.externalHeading')}</SectionTitle>
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
              {RUNTIME_IDS.map((id) => (
                <RuntimeCard key={id} id={id} />
              ))}
            </div>
          </section>

          <section className="flex flex-col gap-3">
            <SectionTitle>{t('jane:tools.otherTools')}</SectionTitle>
            <LocalToolsPanel only="hf" />
          </section>

          <DownloadsPanel />

          <AddModels />
        </div>
      </div>
    </div>
  )
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="font-studio text-base font-medium text-foreground">{children}</h2>
  )
}

/** A mono, uppercase status chip like the backend chips on Settings → Hardware. */
function StatusChip({
  tone,
  children,
}: {
  tone: 'on' | 'off' | 'idle'
  children: React.ReactNode
}) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-0.5 font-mono text-[11px] uppercase tracking-wider text-foreground">
      <span
        className={cn(
          'size-1.5 rounded-full',
          tone === 'on' ? 'bg-green-500' : tone === 'off' ? 'bg-muted-foreground/50' : 'bg-muted-foreground/30 animate-pulse'
        )}
      />
      {children}
    </span>
  )
}

const BUILT_IN_SHOWN = 5

/** Jane's own engines: llama.cpp everywhere, MLX on Apple Silicon. */
function BuiltInEngineCard({ id }: { id: 'llamacpp' | 'mlx' }) {
  const { t } = useTranslation()
  const provider = useModelProvider((s) => s.providers.find((p) => p.provider === id))
  const models = (provider?.models ?? []).filter((m) => !m.embedding)
  const shown = models.slice(0, BUILT_IN_SHOWN)

  return (
    <section
      className="rounded-lg border border-border/60 border-l-2 border-l-primary p-4 flex flex-col gap-4"
      data-testid={`engine-card-${id}`}
    >
      <div className="flex items-start gap-3">
        <img src={getProviderLogo(id)} alt="" className="size-9 shrink-0 rounded-lg" />
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-medium text-foreground">{id === 'mlx' ? 'MLX' : 'llama.cpp'}</h3>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <StatusChip tone="on">{t('jane:runtimes.builtIn')}</StatusChip>
            <span className="rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
              {id === 'mlx' ? 'MLX' : 'GGUF'}
            </span>
          </div>
        </div>
        <Button size="sm" variant="outline" asChild>
          <Link to={route.settings.providers} params={{ providerName: id }}>
            {t('jane:runtimes.manage')}
          </Link>
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">{t(`jane:runtimes.builtInDesc.${id}`)}</p>
      <div className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between text-sm">
          <span className="text-muted-foreground">{t('jane:runtimes.installed')}</span>
          <span className="font-mono text-xs tabular-nums text-foreground">{models.length}</span>
        </div>
        {models.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t('jane:runtimes.noModels')}{' '}
            <Link to={route.hub.index} className="text-foreground underline underline-offset-2">
              {t('jane:runtimes.openHub')}
            </Link>
          </p>
        ) : (
          <ul className="-mx-2 flex flex-col">
            {shown.map((m) => (
              <li key={m.id} className="truncate rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-muted/30" title={m.id}>
                {m.displayName ?? m.name ?? m.id}
              </li>
            ))}
            {models.length > shown.length && (
              <li className="px-2 py-1 text-xs text-muted-foreground">
                {t('jane:runtimes.more', { n: models.length - shown.length })}
              </li>
            )}
          </ul>
        )}
      </div>
    </section>
  )
}

function RuntimeCard({ id }: { id: LocalRuntimeId }) {
  const { t } = useTranslation()
  const info = LOCAL_RUNTIMES[id]
  const state = useLocalRuntimes((s) => s.runtimes[id])
  const tool = useLocalTools((s) => s.tools[id])
  const job = useLocalTools((s) => s.installs[id])
  const install = useLocalTools((s) => s.install)
  const start = useLocalTools((s) => s.start)
  const [starting, setStarting] = useState(false)
  const [showAllModels, setShowAllModels] = useState(false)

  const checking = state.checkedAt === null
  const installed = state.running || Boolean(tool?.installed)
  const installing = job?.state === 'installing'
  const version = state.version ?? tool?.version

  const onStart = async () => {
    setStarting(true)
    try {
      await start(id)
    } finally {
      setStarting(false)
    }
  }

  const status = checking
    ? { tone: 'idle' as const, label: t('jane:tools.checking') }
    : state.running
      ? { tone: 'on' as const, label: t('jane:runtimes.running') }
      : installed
        ? { tone: 'off' as const, label: t('jane:runtimes.stopped') }
        : { tone: 'off' as const, label: t('jane:runtimes.notInstalled') }

  return (
    <section
      className={cn(
        'rounded-lg border border-border/60 p-4 flex flex-col gap-4 transition-colors',
        state.running ? 'border-l-2 border-l-primary' : 'bg-muted/20'
      )}
      data-testid={`runtime-card-${id}`}
    >
      <div className="flex items-start gap-3">
        <img src={getProviderLogo(id)} alt="" className="size-9 shrink-0 rounded-lg" />
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-medium text-foreground">{info.name}</h3>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <StatusChip tone={status.tone}>{status.label}</StatusChip>
            {version && (
              <span className="rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                v{version}
              </span>
            )}
          </div>
        </div>
        {!checking && !state.running && (
          <div className="shrink-0">
            {installing ? (
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Loader className="size-3.5 animate-spin" />
                {t('jane:tools.installing')}
              </span>
            ) : installed ? (
              <Button size="sm" variant="outline" disabled={starting} onClick={() => void onStart()}>
                {starting ? <Loader className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                {t('jane:tools.start')}
              </Button>
            ) : tool?.can_install === false ? (
              <Button size="sm" variant="outline" onClick={() => openExternalUrl(info.installUrl)}>
                <ExternalLink className="size-3.5" />
                {t('jane:tools.howTo')}
              </Button>
            ) : (
              <Button size="sm" onClick={() => void install(id)}>
                <Download className="size-3.5" />
                {t('jane:tools.install')}
              </Button>
            )}
          </div>
        )}
      </div>

      {installing && (
        <div className="flex flex-col gap-1">
          {job.percent != null && <Progress value={job.percent} className="h-1.5 border" />}
          <p className="truncate font-mono text-[11px] text-muted-foreground" title={job.log.at(-1)}>
            {job.log.at(-1) ?? t('jane:tools.starting')}
          </p>
        </div>
      )}
      {job?.state === 'error' && (
        <p className="text-xs text-destructive break-words">{job.error}</p>
      )}

      {!checking && !state.running && !installing && (
        <p className="text-sm text-muted-foreground">
          {installed ? t(`jane:runtimes.stoppedHelp.${id}`) : t(`jane:tools.desc.${id}`)}
        </p>
      )}

      {state.running && (
        <div className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between text-sm">
            <span className="text-muted-foreground">{t('jane:runtimes.installed')}</span>
            <span className="font-mono text-xs tabular-nums text-foreground">
              {state.models.length}
            </span>
          </div>
          {state.models.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('jane:runtimes.noModels')}</p>
          ) : (
            <ul className="-mx-2 flex flex-col">
              {(showAllModels ? state.models : state.models.slice(0, MODELS_PREVIEW)).map((m) => (
                <li
                  key={m.id}
                  className="flex flex-col gap-1 rounded-md px-2 py-2 text-sm min-w-0 hover:bg-muted/30"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="flex-1 min-w-0 truncate text-foreground" title={m.id}>
                      {m.displayName}
                    </span>
                    {!m.embedding && (
                      <DeviceFitBadge className="shrink-0" compact modelBytes={m.sizeBytes} />
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                    {m.sizeBytes ? (
                      <span className="font-mono tabular-nums">{formatBytes(m.sizeBytes)}</span>
                    ) : null}
                    {m.parameterSize && <span className="font-mono">{m.parameterSize}</span>}
                    {m.quantization && <span className="font-mono">{m.quantization}</span>}
                    {!m.embedding && m.sizeBytes ? (
                      <RuntimeModelMemory runtime={id} modelId={m.id} sizeBytes={m.sizeBytes} />
                    ) : null}
                    {m.embedding && <span>{t('jane:runtimes.embedding')}</span>}
                    {m.loaded && (
                      <span className="text-green-700 dark:text-green-400">
                        {t('jane:runtimes.loaded')}
                      </span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {state.models.length > MODELS_PREVIEW && (
            <Button
              variant="ghost"
              size="xs"
              className="self-start text-muted-foreground"
              onClick={() => setShowAllModels((v) => !v)}
            >
              {showAllModels
                ? t('jane:list.showLess')
                : t('jane:list.showMore', { count: state.models.length - MODELS_PREVIEW })}
            </Button>
          )}
        </div>
      )}
    </section>
  )
}

function jobPercent(job: DownloadJob) {
  const p = job.progress
  if (!p || !p.totalBytes) return job.state === 'done' ? 100 : 0
  return Math.min(100, (p.completedBytes / p.totalBytes) * 100)
}

function DownloadsPanel() {
  const { t } = useTranslation()
  const jobs = useLocalRuntimes((s) => s.jobs)
  const cancel = useLocalRuntimes((s) => s.cancelDownload)
  const dismiss = useLocalRuntimes((s) => s.dismissJob)
  const list = Object.values(jobs).sort((a, b) => b.startedAt - a.startedAt)
  if (list.length === 0) return null

  return (
    <section className="flex flex-col gap-3">
      <SectionTitle>{t('jane:runtimes.downloads')}</SectionTitle>
      <div className="rounded-lg border border-border/60 p-4 flex flex-col gap-4">
        {list.map((job) => (
          <div key={job.key} className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2 text-sm">
              <img src={getProviderLogo(job.runtime)} alt="" className="size-4 rounded" />
              <span className="flex-1 min-w-0 truncate text-foreground" title={job.label}>
                {job.label}
              </span>
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {job.state === 'running' &&
                  (job.progress?.totalBytes
                    ? `${formatBytes(job.progress.completedBytes)} / ${formatBytes(job.progress.totalBytes)}`
                    : job.progress?.status || t('jane:runtimes.downloading'))}
                {job.state === 'done' && t('jane:runtimes.done')}
                {job.state === 'cancelled' && t('jane:runtimes.cancelled')}
                {job.state === 'error' && (
                  <span className="text-destructive">{t('jane:runtimes.failed')}</span>
                )}
              </span>
              {job.state === 'running' ? (
                <Button variant="ghost" size="xs" onClick={() => cancel(job.key)}>
                  {t('jane:runtimes.cancel')}
                </Button>
              ) : (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => dismiss(job.key)}
                  aria-label={t('jane:runtimes.dismiss')}
                >
                  <X />
                </Button>
              )}
            </div>
            {job.state === 'running' && <Progress value={jobPercent(job)} className="h-1.5 border" />}
            {job.state === 'error' && job.error && (
              <p className="text-xs text-destructive break-words">{job.error}</p>
            )}
          </div>
        ))}
      </div>
    </section>
  )
}

type AddSource = 'ollama' | 'hf'

/** Pull into a runtime: from the Ollama library by tag, or a GGUF from Hugging Face. */
function AddModels() {
  const { t } = useTranslation()
  const [source, setSource] = useState<AddSource>('ollama')
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SectionTitle>{t('jane:runtimes.addModels')}</SectionTitle>
        <div className="flex items-center gap-1.5" role="tablist">
          {(['ollama', 'hf'] as AddSource[]).map((s) => (
            <button
              key={s}
              type="button"
              role="tab"
              aria-selected={source === s}
              onClick={() => setSource(s)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors',
                source === s
                  ? 'border-primary/60 text-foreground'
                  : 'border-border text-muted-foreground hover:border-foreground/40 hover:text-foreground'
              )}
            >
              <img
                src={s === 'ollama' ? getProviderLogo('ollama') : '/images/model-provider/huggingface.svg'}
                alt=""
                className="size-3.5 rounded-sm"
              />
              {s === 'ollama' ? t('jane:runtimes.ollamaLibrary') : t('jane:runtimes.searchTitle')}
            </button>
          ))}
        </div>
      </div>
      <div className="rounded-lg border border-border/60 p-4">
        {source === 'ollama' ? <OllamaLibraryPull /> : <HuggingFaceSearch />}
      </div>
    </section>
  )
}

function OllamaLibraryPull() {
  const { t } = useTranslation()
  const running = useLocalRuntimes((s) => s.runtimes.ollama.running)
  const startDownload = useLocalRuntimes((s) => s.startDownload)
  const [tag, setTag] = useState('')

  const pull = (value: string) => {
    const model = value.trim().replace(/:$/, '')
    if (!model) return
    void startDownload('ollama', { model, label: `${model} (Ollama)` })
    setTag('')
  }

  return (
    <div className="flex flex-col gap-4">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          pull(tag)
        }}
      >
        <OllamaModelCombobox
          value={tag}
          onChange={setTag}
          onSubmit={pull}
          placeholder={t('jane:runtimes.ollamaLibraryPlaceholder')}
          disabled={!running}
        />
        <Button type="submit" disabled={!running || !tag.trim()}>
          <Download className="size-3.5" />
          {t('jane:runtimes.pull')}
        </Button>
      </form>
      {!running && (
        <p className="text-xs text-muted-foreground">
          {t('jane:runtimes.needsRunning', { name: 'Ollama' })}
        </p>
      )}
      <div className="flex flex-col gap-2">
        <span className="text-xs text-muted-foreground">{t('jane:runtimes.suggestions')}</span>
        <div className="flex flex-wrap gap-1.5">
          {OLLAMA_SUGGESTIONS.map((s) => (
            <button
              key={s.tag}
              type="button"
              disabled={!running}
              onClick={() => pull(s.tag)}
              className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs transition-colors hover:border-foreground/40 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <span className="font-mono text-foreground">{s.tag}</span>
              <span className="text-muted-foreground">{s.note}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

function HuggingFaceSearch() {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const [results, setResults] = useState<HfGgufRepo[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Results come a page at a time; "Load more" asks for the next page.
  const [limit, setLimit] = useState(HF_PAGE)

  useEffect(() => {
    const h = setTimeout(() => {
      setDebounced(query)
      setLimit(HF_PAGE)
    }, 400)
    return () => clearTimeout(h)
  }, [query])

  useEffect(() => {
    if (!debounced.trim()) {
      setResults([])
      setError(null)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    searchHuggingFace(debounced, 'gguf', controller.signal, limit)
      .then(setResults)
      .catch((e) => {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [debounced, limit])

  return (
    <div className="flex flex-col gap-3">
      <div className="relative">
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('jane:runtimes.searchPlaceholder')}
          className="pr-8"
          data-testid="runtime-hf-search"
        />
        {loading && (
          <Loader className="absolute right-2.5 top-1/2 -translate-y-1/2 size-4 animate-spin text-muted-foreground" />
        )}
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {!loading && debounced.trim() && results.length === 0 && !error && (
        <p className="text-sm text-muted-foreground">{t('jane:runtimes.noResults')}</p>
      )}
      {results.length > 0 && (
        <ul className="flex flex-col divide-y divide-border/40">
          {results.map((repo) => (
            <RepoRow key={repo.id} repo={repo} />
          ))}
        </ul>
      )}
      {results.length >= limit && (
        <Button
          variant="outline"
          size="sm"
          className="self-center"
          disabled={loading}
          onClick={() => setLimit((n) => n + HF_PAGE)}
        >
          {loading && <Loader className="size-3.5 animate-spin" />}
          {t('jane:list.loadMore')}
        </Button>
      )}
    </div>
  )
}

const RepoRow = memo(function RepoRow({ repo }: { repo: HfGgufRepo }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [files, setFiles] = useState<HfGgufFile[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open || files) return
    const controller = new AbortController()
    listGgufFiles(repo.id, controller.signal)
      .then(setFiles)
      .catch((e) => {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e))
      })
    return () => controller.abort()
  }, [open, files, repo.id])

  return (
    <li className="py-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-2 text-left text-sm"
      >
        {open ? <ChevronDown className="size-4 shrink-0" /> : <ChevronRight className="size-4 shrink-0" />}
        <span className="flex-1 min-w-0 truncate text-foreground" title={repo.id}>
          {repo.id}
        </span>
        <span className="text-xs text-muted-foreground whitespace-nowrap">
          {t('jane:runtimes.downloadsCount', { n: repo.downloads.toLocaleString() })}
        </span>
      </button>
      {open && (
        <div className="pl-6 pt-2 flex flex-col gap-1">
          {error && <p className="text-xs text-destructive">{error}</p>}
          {!files && !error && (
            <p className="text-xs text-muted-foreground">{t('jane:runtimes.loadingQuants')}</p>
          )}
          {files?.map((f) => <QuantRow key={f.fileName} repoId={repo.id} file={f} />)}
        </div>
      )}
    </li>
  )
})

const QuantRow = memo(function QuantRow({ repoId, file }: { repoId: string; file: HfGgufFile }) {
  const { t } = useTranslation()
  // Only this row's jobs and the runtimes' up/down state: progress ticks of
  // other downloads should not re-render every quant row.
  const running = useLocalRuntimes(
    useShallow((s) => ({ ollama: s.runtimes.ollama.running, lmstudio: s.runtimes.lmstudio.running }))
  )
  const pulls = useMemo(
    () =>
      Object.fromEntries(RUNTIME_IDS.map((rid) => [rid, hfPullName(rid, repoId, file.quant)])) as Record<
        LocalRuntimeId,
        ReturnType<typeof hfPullName>
      >,
    [repoId, file.quant]
  )
  const jobs = useLocalRuntimes(
    useShallow((s) =>
      Object.fromEntries(
        RUNTIME_IDS.map((rid) => [rid, s.jobs[`${rid}::${pulls[rid].model}::${pulls[rid].quantization ?? ''}`]])
      ) as Record<LocalRuntimeId, DownloadJob | undefined>
    )
  )
  const startDownload = useLocalRuntimes((s) => s.startDownload)
  const label = useMemo(() => `${repoId.split('/').pop()} ${file.quant}`, [repoId, file.quant])

  return (
    <div className="flex flex-wrap items-center gap-2 text-sm py-1">
      <span className="font-mono text-foreground w-24">{file.quant}</span>
      <span className="font-mono tabular-nums text-muted-foreground w-20">{formatBytes(file.sizeBytes)}</span>
      <DeviceFitBadge compact modelBytes={file.sizeBytes} />
      <div className="flex gap-1.5 ml-auto">
        {RUNTIME_IDS.map((rid) => {
          const isRunning = running[rid]
          const name = LOCAL_RUNTIMES[rid].name
          const pull = pulls[rid]
          const job = jobs[rid]
          if (job?.state === 'running') {
            return (
              <span key={rid} className="flex w-28 items-center gap-1.5 text-xs text-muted-foreground">
                <img src={getProviderLogo(rid)} alt="" className="size-3 rounded-sm" />
                <Progress value={jobPercent(job)} className="h-1.5 flex-1 border" />
              </span>
            )
          }
          if (job?.state === 'done') {
            return (
              <span key={rid} className="flex items-center gap-1 text-xs text-green-700 dark:text-green-400">
                <Check className="size-3.5" />
                {name}
              </span>
            )
          }
          return (
            <Button
              key={rid}
              size="xs"
              variant="outline"
              disabled={!isRunning}
              title={
                isRunning
                  ? t('jane:runtimes.downloadTo', { name })
                  : t('jane:runtimes.needsRunning', { name })
              }
              onClick={() => {
                void startDownload(rid, { ...pull, label: `${label} (${name})` })
                toast.success(t('jane:runtimes.downloadStarted', { model: label, name }))
              }}
            >
              <Download className="size-3" />
              {name}
            </Button>
          )
        })}
      </div>
    </div>
  )
})

/** RAM an installed runtime model needs at 8K context, against free RAM now. */
function RuntimeModelMemory({
  runtime,
  modelId,
  sizeBytes,
}: {
  runtime: LocalRuntimeId
  modelId: string
  sizeBytes: number
}) {
  const { t } = useTranslation()
  useLiveResourcesPolling()
  const availableRam = useLiveResourcesStore((s) => s.availableRam)
  const [arch, setArch] = useState<GgufArch | null>(null)
  useEffect(() => {
    if (runtime !== 'ollama') return
    let cancelled = false
    void fetchOllamaArch(modelId, runtimeHost('ollama')).then((a) => {
      if (!cancelled) setArch(a)
    })
    return () => {
      cancelled = true
    }
  }, [runtime, modelId])
  const est = estimateMemory({ weightsBytes: sizeBytes, ctx: 8192, arch })
  const short = availableRam != null && est.total > availableRam
  return (
    <span
      className={cn('whitespace-nowrap', short ? 'text-yellow-700 dark:text-yellow-400' : 'text-muted-foreground')}
      title={t(est.method === 'architecture' ? 'jane:memory.methodArch' : 'jane:memory.methodHeuristic', {
        layers: arch?.blockCount,
        kvHeads: Array.isArray(arch?.headCountKv) ? Math.max(...(arch?.headCountKv ?? [0])) : arch?.headCountKv,
        headDim: arch?.keyLength,
      })}
    >
      {t('jane:memory.ramAt8k', { size: formatBytes(est.total) })}
    </span>
  )
}
