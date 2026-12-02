/**
 * How well a model will run on this machine, in words a non-technical user
 * can act on: "smooth", "ok", "heavy".
 *
 * Two signals are combined:
 *   1. Memory fit -- `estimateModelFit` (weights + KV cache vs. usable RAM/VRAM).
 *   2. Speed -- token generation is memory-bandwidth bound, so
 *        tok/s ~= effective bandwidth / bytes read per token (~ model size).
 *      Bandwidth comes from a chip/GPU lookup, a short in-app memory benchmark
 *      for CPU-only machines, and is then calibrated against the tok/s this
 *      machine actually achieved in chat.
 */
import type { HardwareData } from '@/hooks/useHardware'
import {
  DEFAULT_CTX_LENGTH,
  estimateModelFit,
  isAppleSilicon,
  type FitTier,
} from '@/lib/modelCompatibility'

export type DeviceFit = 'smooth' | 'ok' | 'heavy' | 'unknown'

export interface BandwidthEstimate {
  /** GB/s of the memory the model would be read from. */
  gbps: number
  /**
   * Where the figure came from. `*-benchmark` values were measured on this
   * machine; the rest are the published spec of the detected chip/GPU and are
   * only used when measuring is not possible.
   */
  source: 'gpu-benchmark' | 'apple-chip' | 'gpu' | 'cpu-benchmark' | 'cpu-default'
  label: string
  /** Fraction of `gbps` a decoder actually sustains. */
  efficiency: number
}

/** Bandwidth this machine measured itself (null when it could not). */
export interface MeasuredBandwidth {
  cpuGbps?: number | null
  gpuGbps?: number | null
}

export interface FitResult {
  fit: DeviceFit
  memoryTier: FitTier
  /** Predicted decode speed, already calibrated. */
  tokensPerSecond: number | null
}

/** Fraction of *spec* bandwidth llama.cpp-class engines reach while decoding. */
const SPEC_EFFICIENCY = 0.6
/** Measured copy bandwidth is already an achieved figure, so less is lost. */
const MEASURED_EFFICIENCY = 0.85

/** tok/s below this feels broken in chat; above SMOOTH it reads like typing. */
export const HEAVY_TPS = 4
export const SMOOTH_TPS = 12

const APPLE_CHIPS: [RegExp, number][] = [
  [/M1 Ultra/i, 800],
  [/M1 Max/i, 400],
  [/M1 Pro/i, 200],
  [/M1/i, 68],
  [/M2 Ultra/i, 800],
  [/M2 Max/i, 400],
  [/M2 Pro/i, 200],
  [/M2/i, 100],
  [/M3 Ultra/i, 800],
  [/M3 Max/i, 400],
  [/M3 Pro/i, 150],
  [/M3/i, 100],
  [/M4 Max/i, 546],
  [/M4 Pro/i, 273],
  [/M4/i, 120],
  [/M5 Max/i, 614],
  [/M5 Pro/i, 307],
  [/M5/i, 153],
]

const GPUS: [RegExp, number][] = [
  [/5090/, 1792],
  [/5080/, 960],
  [/5070 Ti/i, 896],
  [/5070/, 672],
  [/5060 Ti/i, 448],
  [/5060/, 448],
  [/4090/, 1008],
  [/4080/, 717],
  [/4070 Ti/i, 504],
  [/4070/, 504],
  [/4060 Ti/i, 288],
  [/4060/, 272],
  [/3090/, 936],
  [/3080/, 760],
  [/3070/, 448],
  [/3060 Ti/i, 448],
  [/3060/, 360],
  [/3050/, 224],
  [/2080/, 448],
  [/2070/, 448],
  [/2060/, 336],
  [/1660/, 192],
  [/1080/, 320],
  [/1070/, 256],
  [/7900 XTX/i, 960],
  [/7900/i, 800],
  [/7800/i, 624],
  [/7700/i, 432],
  [/7600/i, 288],
  [/6900|6950/i, 512],
  [/6800/i, 512],
  [/6700/i, 384],
  [/6600/i, 224],
  [/Arc A770/i, 560],
  [/Arc A750/i, 512],
  [/Arc B580/i, 456],
]

/** Typical dual-channel DDR4/DDR5 desktop or laptop. */
const CPU_DEFAULT_GBPS = 40

function appleChipBandwidth(cpuName: string): number | null {
  for (const [re, gbps] of APPLE_CHIPS) if (re.test(cpuName)) return gbps
  return /Apple/i.test(cpuName) ? 100 : null
}

function gpuBandwidth(gpuName: string): number {
  for (const [re, gbps] of GPUS) if (re.test(gpuName)) return gbps
  return 300
}

const MIB = 1024 * 1024

/**
 * The memory a model of `modelBytes` will be read from, and its bandwidth.
 * A model that does not fit in VRAM is split, and each token then pays for
 * the slower half too -- modelled as time-weighted bandwidth.
 */
export function estimateBandwidth(
  hardware: HardwareData,
  modelBytes: number,
  measured: MeasuredBandwidth = {}
): BandwidthEstimate {
  const cpuGbps = measured.cpuGbps && measured.cpuGbps > 0 ? measured.cpuGbps : null
  const gpuMeasured = measured.gpuGbps && measured.gpuGbps > 0 ? measured.gpuGbps : null
  const cpu = {
    gbps: cpuGbps ?? CPU_DEFAULT_GBPS,
    source: (cpuGbps ? 'cpu-benchmark' : 'cpu-default') as BandwidthEstimate['source'],
    efficiency: cpuGbps ? MEASURED_EFFICIENCY : SPEC_EFFICIENCY,
  }

  if (isAppleSilicon(hardware)) {
    const label = hardware.cpu?.name || 'Apple Silicon'
    if (gpuMeasured) {
      return { gbps: gpuMeasured, source: 'gpu-benchmark', label, efficiency: MEASURED_EFFICIENCY }
    }
    const gbps = appleChipBandwidth(hardware.cpu?.name ?? '') ?? 100
    return { gbps, source: 'apple-chip', label, efficiency: SPEC_EFFICIENCY }
  }

  const gpus = (hardware.gpus ?? []).filter((g) => (g.total_memory ?? 0) > 0)
  const best = [...gpus].sort((a, b) => b.total_memory - a.total_memory)[0]
  if (best) {
    const gpu = gpuMeasured
      ? { gbps: gpuMeasured, source: 'gpu-benchmark' as const, efficiency: MEASURED_EFFICIENCY }
      : { gbps: gpuBandwidth(best.name), source: 'gpu' as const, efficiency: SPEC_EFFICIENCY }
    const vramBytes = Math.max(0, best.total_memory * MIB - 1.5 * 1024 ** 3)
    if (modelBytes <= vramBytes) return { ...gpu, label: best.name }
    // Split model: every token reads both parts, so time per byte adds up.
    const onGpu = vramBytes / modelBytes
    const effGpu = gpu.gbps * gpu.efficiency
    const effCpu = cpu.gbps * cpu.efficiency
    const effective = 1 / (onGpu / effGpu + (1 - onGpu) / effCpu)
    return { gbps: effective, source: gpu.source, label: `${best.name} + RAM`, efficiency: 1 }
  }

  return { ...cpu, label: hardware.cpu?.name || 'CPU' }
}

export function predictTokensPerSecond(
  modelBytes: number,
  bandwidth: Pick<BandwidthEstimate, 'gbps' | 'efficiency'>,
  calibration = 1
): number {
  if (!(modelBytes > 0) || !(bandwidth.gbps > 0)) return 0
  return ((bandwidth.gbps * 1e9 * bandwidth.efficiency) / modelBytes) * calibration
}

export function classifyFit(
  memoryTier: FitTier,
  tokensPerSecond: number | null
): DeviceFit {
  if (memoryTier === 'unknown') return 'unknown'
  if (memoryTier === 'red') return 'heavy'
  if (tokensPerSecond != null && tokensPerSecond < HEAVY_TPS) return 'heavy'
  if (memoryTier === 'yellow') return 'ok'
  if (tokensPerSecond != null && tokensPerSecond < SMOOTH_TPS) return 'ok'
  return 'smooth'
}

export function assessModel(
  modelBytes: number | null,
  hardware: HardwareData,
  opts: {
    ctxLength?: number
    cpuBenchmarkGbps?: number | null
    gpuBenchmarkGbps?: number | null
    calibration?: number
  } = {}
): FitResult {
  const memoryTier = estimateModelFit(
    modelBytes,
    opts.ctxLength ?? DEFAULT_CTX_LENGTH,
    hardware
  )
  if (memoryTier === 'unknown' || !modelBytes) {
    return { fit: 'unknown', memoryTier, tokensPerSecond: null }
  }
  const bw = estimateBandwidth(hardware, modelBytes, {
    cpuGbps: opts.cpuBenchmarkGbps,
    gpuGbps: opts.gpuBenchmarkGbps,
  })
  const tps = predictTokensPerSecond(modelBytes, bw, opts.calibration ?? 1)
  return {
    fit: classifyFit(memoryTier, tps),
    memoryTier,
    tokensPerSecond: Math.round(tps * 10) / 10,
  }
}

/**
 * Single-threaded copy throughput of this machine's RAM, in GB/s. The webview
 * can only drive one core, so the result is scaled to the multi-core figure
 * llama.cpp sees on CPU (it reads with every core). Runs in ~100-300 ms.
 */
export function benchmarkMemoryBandwidth(): number {
  const len = 16 * 1024 * 1024 // 128 MB per Float64Array
  const src = new Float64Array(len)
  const dst = new Float64Array(len)
  for (let i = 0; i < len; i += 4096) src[i] = i
  dst.set(src) // warm-up: fault the pages in
  const rounds = 4
  const t0 = performance.now()
  for (let r = 0; r < rounds; r++) dst.set(src)
  const seconds = (performance.now() - t0) / 1000
  // A copy reads and writes every byte.
  const singleCore = (rounds * len * 8 * 2) / seconds / 1e9
  const MULTI_CORE_FACTOR = 2.5
  return Math.round(Math.min(150, Math.max(8, singleCore * MULTI_CORE_FACTOR)))
}

/**
 * Updates a calibration factor (observed / predicted) with an exponential
 * moving average, ignoring outliers that come from tiny replies or a model
 * that was still loading.
 */
export function updateCalibration(
  current: number,
  samples: number,
  observedTps: number,
  predictedTps: number
): number {
  if (!(observedTps > 0) || !(predictedTps > 0)) return current
  const ratio = Math.min(3, Math.max(0.2, observedTps / predictedTps))
  const alpha = samples < 3 ? 0.5 : 0.2
  return current * (1 - alpha) + ratio * alpha
}

/**
 * GPU memory bandwidth measured with WebGPU buffer copies, in GB/s. On Apple
 * Silicon this is the unified memory the Metal backend reads weights from; on
 * a PC it is the VRAM of the adapter the OS calls high-performance. Returns
 * null where the webview has no WebGPU (e.g. Linux WebKitGTK).
 */
export async function benchmarkGpuBandwidth(): Promise<number | null> {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const gpu = (navigator as any).gpu
  if (!gpu) return null
  let device: any = null
  try {
    const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' })
    if (!adapter) return null
    device = await adapter.requestDevice()
    const size = Math.min(256 * 1024 * 1024, Number(adapter.limits?.maxBufferSize ?? 0) || 0)
    if (size < 32 * 1024 * 1024) return null
    const COPY_SRC = 0x0004
    const COPY_DST = 0x0008
    const a = device.createBuffer({ size, usage: COPY_SRC | COPY_DST })
    const b = device.createBuffer({ size, usage: COPY_SRC | COPY_DST })
    const run = async (n: number) => {
      const enc = device.createCommandEncoder()
      for (let i = 0; i < n; i++) {
        if (i % 2 === 0) enc.copyBufferToBuffer(a, 0, b, 0, size)
        else enc.copyBufferToBuffer(b, 0, a, 0, size)
      }
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    await run(2) // warm-up: allocate and page in both buffers
    const rounds = 12
    const t0 = performance.now()
    await run(rounds)
    const seconds = (performance.now() - t0) / 1000
    a.destroy()
    b.destroy()
    // Each copy reads and writes `size` bytes.
    const gbps = (2 * size * rounds) / seconds / 1e9
    return Number.isFinite(gbps) && gbps > 1 ? Math.round(gbps) : null
  } catch (error) {
    console.warn('GPU bandwidth benchmark failed', error)
    return null
  } finally {
    device?.destroy?.()
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */
}
