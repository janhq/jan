import { describe, it, expect } from 'vitest'
import { summarizeByModel, type PerformanceSample } from '../usePerformanceLog'

const s = (modelId: string, tps: number, at: number, prompt?: number): PerformanceSample => ({
  at,
  modelId,
  provider: 'llamacpp',
  tokensPerSecond: tps,
  promptTokensPerSecond: prompt,
  outputTokens: 100,
  durationMs: 1000,
})

describe('summarizeByModel', () => {
  it('averages per model and orders by most recent use', () => {
    const out = summarizeByModel([
      s('a', 10, 1, 200),
      s('b', 30, 2),
      s('a', 20, 3, 400),
    ])
    expect(out.map((r) => r.modelId)).toEqual(['a', 'b'])
    expect(out[0]).toMatchObject({ runs: 2, avgTps: 15, bestTps: 20, lastTps: 20, avgPromptTps: 300 })
    expect(out[1].avgPromptTps).toBeNull()
  })
})
