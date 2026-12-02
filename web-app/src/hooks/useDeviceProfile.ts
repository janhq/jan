import { useMemo } from 'react'
import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { localStorageKey } from '@/constants/localStorage'
import {
  assessModel,
  benchmarkGpuBandwidth,
  benchmarkMemoryBandwidth,
  estimateBandwidth,
  predictTokensPerSecond,
  updateCalibration,
  type FitResult,
} from '@/lib/deviceProfile'
import { useHardware, type HardwareData } from '@/hooks/useHardware'

interface DeviceProfileState {
  /** Multi-core RAM bandwidth measured on this machine, GB/s. */
  cpuBenchmarkGbps: number | null
  /** GPU (or unified) memory bandwidth measured with WebGPU, GB/s. */
  gpuBenchmarkGbps: number | null
  benchmarkedAt: number | null
  /** Identifies the hardware the benchmark ran on, to re-run after changes. */
  benchmarkedOn: string | null
  /** observed tok/s / predicted tok/s, learned from real chats. */
  calibration: number
  calibrationSamples: number
  running: boolean
  runBenchmark: () => Promise<void>
  ensureBenchmark: () => void
  recordObservation: (
    hardware: HardwareData,
    modelBytes: number,
    observedTps: number
  ) => void
  resetCalibration: () => void
}

const BENCHMARK_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** Changes when RAM, CPU or GPUs change, so a new machine gets measured anew. */
export function hardwareFingerprint(hw: HardwareData): string {
  return [
    hw.cpu?.name,
    hw.total_memory,
    ...(hw.gpus ?? []).map((g) => `${g.name}:${g.total_memory}`),
  ].join('|')
}

export const useDeviceProfile = create<DeviceProfileState>()(
  persist(
    (set, get) => ({
      cpuBenchmarkGbps: null,
      gpuBenchmarkGbps: null,
      benchmarkedAt: null,
      benchmarkedOn: null,
      calibration: 1,
      calibrationSamples: 0,
      running: false,

      runBenchmark: async () => {
        if (get().running) return
        set({ running: true })
        let cpu: number | null = null
        try {
          cpu = benchmarkMemoryBandwidth()
        } catch (error) {
          // Allocation can fail on a low-memory machine; fall back to specs.
          console.warn('Memory benchmark failed', error)
        }
        const gpu = await benchmarkGpuBandwidth()
        const hw = useHardware.getState().hardwareData
        const changed = get().benchmarkedOn !== hardwareFingerprint(hw)
        set({
          cpuBenchmarkGbps: cpu,
          gpuBenchmarkGbps: gpu,
          benchmarkedAt: Date.now(),
          benchmarkedOn: hardwareFingerprint(hw),
          running: false,
          // Calibration learned on other hardware does not transfer.
          ...(changed ? { calibration: 1, calibrationSamples: 0 } : {}),
        })
      },

      ensureBenchmark: () => {
        const { benchmarkedAt, benchmarkedOn } = get()
        const hw = useHardware.getState().hardwareData
        const fresh =
          benchmarkedAt &&
          Date.now() - benchmarkedAt < BENCHMARK_MAX_AGE_MS &&
          (!hw.total_memory || benchmarkedOn === hardwareFingerprint(hw))
        if (fresh) return
        const run = () => void get().runBenchmark()
        if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
          window.requestIdleCallback(run, { timeout: 5000 })
        } else {
          setTimeout(run, 1500)
        }
      },

      recordObservation: (hardware, modelBytes, observedTps) => {
        const { calibration, calibrationSamples, cpuBenchmarkGbps, gpuBenchmarkGbps } = get()
        const bw = estimateBandwidth(hardware, modelBytes, {
          cpuGbps: cpuBenchmarkGbps,
          gpuGbps: gpuBenchmarkGbps,
        })
        const predicted = predictTokensPerSecond(modelBytes, bw, 1)
        const next = updateCalibration(calibration, calibrationSamples, observedTps, predicted)
        set({ calibration: next, calibrationSamples: calibrationSamples + 1 })
      },

      resetCalibration: () => set({ calibration: 1, calibrationSamples: 0 }),
    }),
    {
      name: localStorageKey.deviceProfile,
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({
        cpuBenchmarkGbps: s.cpuBenchmarkGbps,
        gpuBenchmarkGbps: s.gpuBenchmarkGbps,
        benchmarkedAt: s.benchmarkedAt,
        benchmarkedOn: s.benchmarkedOn,
        calibration: s.calibration,
        calibrationSamples: s.calibrationSamples,
      }),
    }
  )
)

/** The measured inputs every fit/speed estimate should use. */
export function useMeasuredProfile() {
  const cpuBenchmarkGbps = useDeviceProfile((s) => s.cpuBenchmarkGbps)
  const gpuBenchmarkGbps = useDeviceProfile((s) => s.gpuBenchmarkGbps)
  const calibration = useDeviceProfile((s) => s.calibration)
  return useMemo(
    () => ({ cpuBenchmarkGbps, gpuBenchmarkGbps, calibration }),
    [cpuBenchmarkGbps, gpuBenchmarkGbps, calibration]
  )
}

/** Assess one model against this device with the current profile. */
export function assessWithProfile(
  modelBytes: number | null,
  hardware: HardwareData,
  ctxLength?: number
): FitResult {
  const { cpuBenchmarkGbps, gpuBenchmarkGbps, calibration } = useDeviceProfile.getState()
  return assessModel(modelBytes, hardware, {
    ctxLength,
    cpuBenchmarkGbps,
    gpuBenchmarkGbps,
    calibration,
  })
}

/** The device-fit verdict for a model size, subscribed to profile updates. */
export function useDeviceFit(modelBytes: number | null | undefined, ctxLength?: number) {
  const hardware = useHardware((s) => s.hardwareData)
  const profile = useMeasuredProfile()
  return useMemo(
    () => assessModel(modelBytes ?? null, hardware, { ctxLength, ...profile }),
    [modelBytes, hardware, ctxLength, profile]
  )
}
