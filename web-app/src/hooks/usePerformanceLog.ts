import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { localStorageKey } from '@/constants/localStorage'

export interface PerformanceSample {
  at: number
  modelId: string
  provider: string
  /** Generation speed, tokens/s. */
  tokensPerSecond: number
  /** Prompt processing speed when the engine reports it. */
  promptTokensPerSecond?: number
  outputTokens: number
  durationMs: number
}

interface PerformanceLogState {
  samples: PerformanceSample[]
  record: (sample: PerformanceSample) => void
  clear: () => void
}

const MAX_SAMPLES = 300

export const usePerformanceLog = create<PerformanceLogState>()(
  persist(
    (set) => ({
      samples: [],
      record: (sample) =>
        set((state) => ({
          samples: [...state.samples, sample].slice(-MAX_SAMPLES),
        })),
      clear: () => set({ samples: [] }),
    }),
    {
      name: localStorageKey.performanceLog,
      storage: createJSONStorage(() => localStorage),
    }
  )
)

export interface ModelPerformanceSummary {
  key: string
  modelId: string
  provider: string
  runs: number
  avgTps: number
  bestTps: number
  lastTps: number
  avgPromptTps: number | null
  lastAt: number
}

/** Per-model averages, most recently used first. */
export function summarizeByModel(
  samples: PerformanceSample[]
): ModelPerformanceSummary[] {
  const byKey = new Map<string, PerformanceSample[]>()
  for (const s of samples) {
    const key = `${s.provider}::${s.modelId}`
    const list = byKey.get(key)
    if (list) list.push(s)
    else byKey.set(key, [s])
  }
  const out: ModelPerformanceSummary[] = []
  for (const [key, list] of byKey) {
    const tps = list.map((s) => s.tokensPerSecond)
    const prompt = list
      .map((s) => s.promptTokensPerSecond)
      .filter((v): v is number => typeof v === 'number' && v > 0)
    const last = list[list.length - 1]
    out.push({
      key,
      modelId: last.modelId,
      provider: last.provider,
      runs: list.length,
      avgTps: tps.reduce((a, b) => a + b, 0) / tps.length,
      bestTps: Math.max(...tps),
      lastTps: last.tokensPerSecond,
      avgPromptTps: prompt.length
        ? prompt.reduce((a, b) => a + b, 0) / prompt.length
        : null,
      lastAt: last.at,
    })
  }
  return out.sort((a, b) => b.lastAt - a.lastAt)
}
