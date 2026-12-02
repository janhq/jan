import { useEffect, useMemo } from 'react'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { Button } from '@/components/ui/button'
import { useHardware } from '@/hooks/useHardware'
import { useDeviceProfile } from '@/hooks/useDeviceProfile'
import { summarizeByModel, usePerformanceLog } from '@/hooks/usePerformanceLog'
import { estimateBandwidth } from '@/lib/deviceProfile'
import { getProviderTitle } from '@/lib/utils'
import { localStorageKey } from '@/constants/localStorage'

const fmt = (n: number | null | undefined) =>
  n == null ? '–' : n >= 100 ? Math.round(n).toString() : n.toFixed(1)

/** A row of bars, one per recent reply, height = tok/s. */
function Sparkline({ values }: { values: number[] }) {
  const max = Math.max(1, ...values)
  return (
    <div className="flex items-end gap-px h-10" aria-hidden>
      {values.map((v, i) => (
        <div
          key={i}
          className="w-1.5 rounded-t-sm bg-primary/70"
          style={{ height: `${Math.max(4, (v / max) * 100)}%` }}
        />
      ))}
    </div>
  )
}

export function PerformancePanel() {
  const { t } = useTranslation()
  const samples = usePerformanceLog((s) => s.samples)
  const clear = usePerformanceLog((s) => s.clear)
  const hardware = useHardware((s) => s.hardwareData)
  const {
    cpuBenchmarkGbps,
    gpuBenchmarkGbps,
    calibration,
    calibrationSamples,
    runBenchmark,
    running,
  } = useDeviceProfile()

  // This page can live in its own window; pick up chats from the main one.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === localStorageKey.performanceLog) {
        void usePerformanceLog.persist.rehydrate()
      }
      if (e.key === localStorageKey.deviceProfile) {
        void useDeviceProfile.persist.rehydrate()
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const summary = useMemo(() => summarizeByModel(samples), [samples])
  const recent = samples.slice(-40).map((s) => s.tokensPerSecond)
  const bandwidth = estimateBandwidth(hardware, 4 * 1024 ** 3, {
    cpuGbps: cpuBenchmarkGbps,
    gpuGbps: gpuBenchmarkGbps,
  })

  return (
    <section className="bg-secondary/50 rounded-lg p-6 shadow-sm flex flex-col gap-5">
      <div>
        <h2 className="text-base font-semibold">{t('jane:performance.title')}</h2>
        <p className="text-sm text-muted-foreground">{t('jane:performance.subtitle')}</p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-sm">
        <div className="flex flex-col gap-1">
          <span className="text-muted-foreground">{t('jane:performance.bandwidth')}</span>
          <span className="text-foreground font-medium">
            ~{Math.round(bandwidth.gbps)} GB/s
          </span>
          <span className="text-xs text-muted-foreground">
            {bandwidth.label} · {t(`jane:performance.bandwidthSource.${bandwidth.source}`)}
          </span>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-muted-foreground">{t('jane:performance.calibration')}</span>
          <span className="text-foreground font-medium">
            {calibrationSamples > 0
              ? t('jane:performance.calibrationValue', {
                  value: calibration.toFixed(2),
                  count: calibrationSamples,
                })
              : t('jane:performance.calibrationNone')}
          </span>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-muted-foreground">{t('jane:performance.recent')}</span>
          {recent.length ? <Sparkline values={recent} /> : <span>–</span>}
        </div>
      </div>

      {summary.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('jane:performance.empty')}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-muted-foreground text-left">
              <tr>
                <th className="font-normal py-1 pr-3">{t('jane:performance.model')}</th>
                <th className="font-normal py-1 pr-3 text-right">{t('jane:performance.runs')}</th>
                <th className="font-normal py-1 pr-3 text-right">{t('jane:performance.avg')}</th>
                <th className="font-normal py-1 pr-3 text-right">{t('jane:performance.best')}</th>
                <th className="font-normal py-1 pr-3 text-right">{t('jane:performance.last')}</th>
                <th className="font-normal py-1 text-right">{t('jane:performance.prompt')}</th>
              </tr>
            </thead>
            <tbody>
              {summary.map((row) => (
                <tr key={row.key} className="border-t border-border/40">
                  <td className="py-1.5 pr-3 max-w-64">
                    <div className="truncate text-foreground" title={row.modelId}>
                      {row.modelId}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {getProviderTitle(row.provider)}
                    </div>
                  </td>
                  <td className="py-1.5 pr-3 text-right font-mono">{row.runs}</td>
                  <td className="py-1.5 pr-3 text-right font-mono">{fmt(row.avgTps)}</td>
                  <td className="py-1.5 pr-3 text-right font-mono">{fmt(row.bestTps)}</td>
                  <td className="py-1.5 pr-3 text-right font-mono">{fmt(row.lastTps)}</td>
                  <td className="py-1.5 text-right font-mono">{fmt(row.avgPromptTps)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="flex gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={running}
          onClick={() => void runBenchmark()}
        >
          {t('jane:performance.rerun')}
        </Button>
        {samples.length > 0 && (
          <Button variant="ghost" size="sm" onClick={clear}>
            {t('jane:performance.clear')}
          </Button>
        )}
      </div>
    </section>
  )
}
