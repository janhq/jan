import { useEffect, useRef, useState } from 'react'
import { Check, Loader, Minus } from 'lucide-react'
import { cn, formatBytes } from '@/lib/utils'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useHardware } from '@/hooks/useHardware'
import { hardwareFingerprint, useDeviceProfile } from '@/hooks/useDeviceProfile'
import { useLocalRuntimes } from '@/hooks/useLocalRuntimes'
import { useServiceHub } from '@/hooks/useServiceHub'
import { estimateBandwidth } from '@/lib/deviceProfile'

type StepState = 'pending' | 'running' | 'ok' | 'missing'

interface Step {
  key: 'hardware' | 'benchmark' | 'engine' | 'ollama' | 'lmstudio'
  state: StepState
  detail?: string
}

const INITIAL: Step[] = [
  { key: 'hardware', state: 'running' },
  { key: 'benchmark', state: 'pending' },
  { key: 'engine', state: 'pending' },
  { key: 'ollama', state: 'pending' },
  { key: 'lmstudio', state: 'pending' },
]

/** Shown once per launch; module scope survives route changes and remounts. */
let shownThisLaunch = false

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))])
}

function waitForHardware(timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (useHardware.getState().hardwareData.total_memory > 0) return resolve(true)
    const timer = setTimeout(() => {
      unsub()
      resolve(false)
    }, timeoutMs)
    const unsub = useHardware.subscribe((s) => {
      if (s.hardwareData.total_memory > 0) {
        clearTimeout(timer)
        unsub()
        resolve(true)
      }
    })
  })
}

/**
 * The startup sequence made visible: what Jane is checking, and what it found,
 * so a first-time user sees why local AI works (or which piece is missing)
 * instead of a blank wait.
 */
export function StartupSplash() {
  const { t } = useTranslation()
  const serviceHub = useServiceHub()
  const [visible, setVisible] = useState(!shownThisLaunch)
  const [leaving, setLeaving] = useState(false)
  const [steps, setSteps] = useState<Step[]>(INITIAL)
  const started = useRef(false)

  const patch = (key: Step['key'], next: Partial<Step>) =>
    setSteps((prev) => prev.map((s) => (s.key === key ? { ...s, ...next } : s)))

  const close = () => {
    setLeaving(true)
    setTimeout(() => setVisible(false), 250)
  }

  useEffect(() => {
    if (!visible || started.current) return
    started.current = true
    shownThisLaunch = true
    let cancelled = false

    ;(async () => {
      // 1. Hardware
      const ok = await waitForHardware(5000)
      const hw = useHardware.getState().hardwareData
      patch('hardware', {
        state: ok ? 'ok' : 'missing',
        detail: ok
          ? [
              hw.cpu?.name,
              hw.total_memory ? formatBytes(hw.total_memory * 1024 * 1024) + ' RAM' : null,
              hw.gpus?.[0]?.name,
            ]
              .filter(Boolean)
              .join(' · ')
          : undefined,
      })

      // 2. Memory speed: measured once, then reused for a month.
      patch('benchmark', { state: 'running' })
      await new Promise((r) => setTimeout(r, 50)) // let the row paint first
      const profile = useDeviceProfile.getState()
      const hwNow = useHardware.getState().hardwareData
      if (!profile.benchmarkedAt || profile.benchmarkedOn !== hardwareFingerprint(hwNow)) {
        await profile.runBenchmark()
      }
      const measured = useDeviceProfile.getState()
      const bw = estimateBandwidth(hwNow, 4 * 1024 ** 3, {
        cpuGbps: measured.cpuBenchmarkGbps,
        gpuGbps: measured.gpuBenchmarkGbps,
      })
      patch('benchmark', {
        state: 'ok',
        detail: `~${Math.round(bw.gbps)} GB/s · ${t(`jane:performance.bandwidthSource.${bw.source}`)}`,
      })

      // 3. Built-in engine
      patch('engine', { state: 'running' })
      const version = await withTimeout(
        serviceHub
          .models()
          .getEngineVersion()
          .catch(() => null),
        6000
      )
      patch('engine', {
        state: version ? 'ok' : 'missing',
        detail: version ? `llama.cpp ${version.version} (${version.tag})` : undefined,
      })

      // 4-5. External runtimes, probed together.
      patch('ollama', { state: 'running' })
      patch('lmstudio', { state: 'running' })
      await useLocalRuntimes.getState().refresh()
      const rt = useLocalRuntimes.getState().runtimes
      for (const id of ['ollama', 'lmstudio'] as const) {
        patch(id, {
          state: rt[id].running ? 'ok' : 'missing',
          detail: rt[id].running ? `${rt[id].models.length} models` : undefined,
        })
      }

      if (!cancelled) setTimeout(close, 900)
    })()

    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible])

  if (!visible) return null

  return (
    <div
      data-testid="startup-splash"
      className={cn(
        'fixed inset-0 z-50 flex items-center justify-center bg-background/95 backdrop-blur-sm transition-opacity duration-250',
        leaving ? 'opacity-0' : 'opacity-100'
      )}
    >
      <div className="w-full max-w-sm px-6">
        <h1 className="text-foreground font-studio text-lg font-medium mb-5">
          {t('jane:splash.title')}
        </h1>
        <ol className="flex flex-col gap-3">
          {steps.map((step) => (
            <li key={step.key} className="flex items-start gap-3 text-sm">
              <span className="mt-0.5 size-4 shrink-0 flex items-center justify-center">
                {step.state === 'running' && (
                  <Loader className="size-4 animate-spin text-muted-foreground" />
                )}
                {step.state === 'ok' && <Check className="size-4 text-green-600" />}
                {step.state === 'missing' && <Minus className="size-4 text-muted-foreground" />}
                {step.state === 'pending' && (
                  <span className="size-1.5 rounded-full bg-muted-foreground/40" />
                )}
              </span>
              <div className="flex-1 min-w-0">
                <div
                  className={cn(
                    'text-foreground',
                    step.state === 'pending' && 'text-muted-foreground'
                  )}
                >
                  {t(`jane:splash.${step.key}`)}
                </div>
                {(step.detail || step.state === 'missing') && (
                  <div className="text-xs text-muted-foreground truncate">
                    {step.detail ||
                      (step.key === 'ollama' || step.key === 'lmstudio'
                        ? t('jane:splash.notFound')
                        : '')}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ol>
        <button
          type="button"
          onClick={close}
          className="mt-6 text-xs text-muted-foreground hover:text-foreground"
        >
          {t('jane:splash.skip')}
        </button>
      </div>
    </div>
  )
}

/** Keeps Ollama/LM Studio model lists in sync while the app is open. */
export function LocalRuntimesWatcher() {
  useEffect(() => {
    const refresh = () => void useLocalRuntimes.getState().refresh()
    // Providers are loaded asynchronously at startup; a probe that lands before
    // them has nowhere to put the models, so check again shortly after.
    const initial = setTimeout(refresh, 3000)
    const interval = setInterval(refresh, 30_000)
    window.addEventListener('focus', refresh)
    return () => {
      clearTimeout(initial)
      clearInterval(interval)
      window.removeEventListener('focus', refresh)
    }
  }, [])
  return null
}
