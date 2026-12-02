import { useEffect, useState } from 'react'
import { Check, Download, ExternalLink, Loader, Play, RotateCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { openExternalUrl } from '@/lib/externalLink'
import { cn } from '@/lib/utils'
import { useLocalRuntimes } from '@/hooks/useLocalRuntimes'
import { LOCAL_TOOL_IDS, useLocalTools, type LocalToolId } from '@/hooks/useLocalTools'

const TOOL_META: Record<LocalToolId, { name: string; logo: string; manualUrl: string }> = {
  ollama: {
    name: 'Ollama',
    logo: '/images/model-provider/ollama.svg',
    manualUrl: 'https://ollama.com/download',
  },
  lmstudio: {
    name: 'LM Studio CLI',
    logo: '/images/model-provider/lmstudio.svg',
    manualUrl: 'https://lmstudio.ai/docs/developer/core/headless_llmster',
  },
  hf: {
    name: 'Hugging Face CLI',
    logo: '/images/model-provider/huggingface.svg',
    manualUrl: 'https://huggingface.co/docs/huggingface_hub/guides/cli',
  },
}

/**
 * Ollama, the LM Studio CLI and the Hugging Face CLI: whether each is on this
 * machine, and a one-click install for the ones that are not.
 */
export function LocalToolsPanel({
  className,
  compact,
  only,
}: {
  className?: string
  /** Fewer words, for the first-run wizard. */
  compact?: boolean
  /** Show a single tool, e.g. inside that runtime's card. */
  only?: LocalToolId
}) {
  const detect = useLocalTools((s) => s.detect)
  const detectedAt = useLocalTools((s) => s.detectedAt)

  useEffect(() => {
    void detect()
  }, [detect])

  return (
    <ul className={cn('flex flex-col gap-2', className)} data-testid="local-tools">
      {(only ? [only] : LOCAL_TOOL_IDS).map((id) => (
        <ToolRow key={id} id={id} compact={compact} checking={detectedAt === null} />
      ))}
    </ul>
  )
}

function ToolRow({
  id,
  compact,
  checking,
}: {
  id: LocalToolId
  compact?: boolean
  checking: boolean
}) {
  const { t } = useTranslation()
  const meta = TOOL_META[id]
  const status = useLocalTools((s) => s.tools[id])
  const job = useLocalTools((s) => s.installs[id])
  const install = useLocalTools((s) => s.install)
  const start = useLocalTools((s) => s.start)
  const running = useLocalRuntimes((s) =>
    id === 'hf' ? null : s.runtimes[id].running
  )
  const [starting, setStarting] = useState(false)

  const installing = job?.state === 'installing'
  const installed = Boolean(status?.installed)
  const canStart = id !== 'hf' && installed && running === false

  const onStart = async () => {
    if (id === 'hf') return
    setStarting(true)
    try {
      await start(id)
    } finally {
      setStarting(false)
    }
  }

  return (
    <li
      className="flex flex-col gap-2 rounded-lg border border-border/60 px-4 py-3"
      data-testid={`local-tool-${id}`}
    >
      <div className="flex items-center gap-3">
        <img src={meta.logo} alt="" className="size-7 shrink-0 rounded-md" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium text-foreground">{meta.name}</span>
            {compact && !installed && !checking && (
              <span className="shrink-0 rounded border border-border/60 px-1.5 py-px text-[10px] uppercase tracking-wider text-muted-foreground">
                {t('jane:tools.optional')}
              </span>
            )}
            {status?.version && (
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                v{status.version}
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {checking
              ? t('jane:tools.checking')
              : installed
                ? running === true
                  ? t('jane:tools.running')
                  : running === false
                    ? t('jane:tools.installedStopped')
                    : t('jane:tools.installed')
                : compact
                  ? t(`jane:tools.short.${id}`)
                  : t(`jane:tools.desc.${id}`)}
          </p>
        </div>
        <div className="shrink-0">
          {checking ? (
            <Loader className="size-4 animate-spin text-muted-foreground" />
          ) : installing ? (
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader className="size-3.5 animate-spin" />
              {t('jane:tools.installing')}
            </span>
          ) : canStart ? (
            <Button size="sm" variant="outline" disabled={starting} onClick={() => void onStart()}>
              {starting ? <Loader className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
              {t('jane:tools.start')}
            </Button>
          ) : installed ? (
            <span className="flex items-center gap-1 text-xs text-green-700 dark:text-green-400">
              <Check className="size-3.5" />
              {t('jane:tools.ready')}
            </span>
          ) : status?.can_install === false ? (
            <Button size="sm" variant="outline" onClick={() => openExternalUrl(meta.manualUrl)}>
              <ExternalLink className="size-3.5" />
              {t('jane:tools.howTo')}
            </Button>
          ) : job?.state === 'error' ? (
            <Button size="sm" variant="outline" onClick={() => void install(id)}>
              <RotateCw className="size-3.5" />
              {t('jane:tools.retry')}
            </Button>
          ) : (
            <Button size="sm" onClick={() => void install(id)}>
              <Download className="size-3.5" />
              {t('jane:tools.install')}
            </Button>
          )}
        </div>
      </div>

      {installing && (
        <div className="flex flex-col gap-1">
          {job.percent != null && <Progress value={job.percent} />}
          <p className="truncate font-mono text-[11px] text-muted-foreground" title={job.log.at(-1)}>
            {job.log.at(-1) ?? t('jane:tools.starting')}
          </p>
        </div>
      )}
      {job?.state === 'error' && (
        <div className="flex flex-col gap-1 text-xs">
          <p className="break-words text-destructive">{job.error}</p>
          <button
            type="button"
            className="self-start text-muted-foreground underline underline-offset-2 hover:text-foreground"
            onClick={() => openExternalUrl(meta.manualUrl)}
          >
            {t('jane:tools.manual')}
          </button>
        </div>
      )}
      {job?.state === 'done' && id !== 'hf' && running === false && (
        <p className="text-xs text-muted-foreground">{t('jane:tools.waitingServer')}</p>
      )}
    </li>
  )
}
