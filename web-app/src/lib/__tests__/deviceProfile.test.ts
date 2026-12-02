import { describe, it, expect } from 'vitest'
import type { HardwareData, GPU } from '@/hooks/useHardware'
import {
  assessModel,
  classifyFit,
  estimateBandwidth,
  predictTokensPerSecond,
  updateCalibration,
} from '../deviceProfile'

const GB = 1024 ** 3

const hw = (overrides: Partial<HardwareData> = {}): HardwareData => ({
  cpu: { arch: 'x86_64', core_count: 8, extensions: [], name: 'Intel Core i7', usage: 0 },
  gpus: [],
  os_type: 'windows',
  os_name: 'windows',
  total_memory: 16 * 1024,
  ...overrides,
})

const mac = (name: string, ramGb: number) =>
  hw({
    cpu: { arch: 'aarch64', core_count: 10, extensions: [], name, usage: 0 },
    os_type: 'macos',
    total_memory: ramGb * 1024,
  })

const gpu = (name: string, vramGb: number): GPU => ({
  name,
  total_memory: vramGb * 1024,
  vendor: 'NVIDIA',
  uuid: 'x',
  driver_version: '1',
  nvidia_info: null,
  vulkan_info: null,
})

describe('estimateBandwidth', () => {
  it('reads Apple chip tiers, most specific first', () => {
    expect(estimateBandwidth(mac('Apple M1', 8), GB).gbps).toBe(68)
    expect(estimateBandwidth(mac('Apple M4 Pro', 24), GB).gbps).toBe(273)
    expect(estimateBandwidth(mac('Apple M3 Max', 64), GB).gbps).toBe(400)
  })

  it('uses the GPU when the model fits in VRAM', () => {
    const b = estimateBandwidth(hw({ gpus: [gpu('NVIDIA GeForce RTX 4090', 24)] }), 8 * GB)
    expect(b.source).toBe('gpu')
    expect(b.gbps).toBe(1008)
  })

  it('blends GPU and RAM bandwidth when the model spills out of VRAM', () => {
    const b = estimateBandwidth(hw({ gpus: [gpu('RTX 3060', 8)] }), 16 * GB, { cpuGbps: 40 })
    // Effective (already includes efficiency): between pure-RAM and pure-GPU speed.
    expect(b.gbps * b.efficiency).toBeGreaterThan(40 * 0.85)
    expect(b.gbps * b.efficiency).toBeLessThan(360 * 0.6)
  })

  it('prefers a measured CPU figure over the default', () => {
    expect(estimateBandwidth(hw(), GB, { cpuGbps: 55 })).toMatchObject({ gbps: 55, source: 'cpu-benchmark' })
    expect(estimateBandwidth(hw(), GB, {}).source).toBe('cpu-default')
  })

  it('prefers a measured GPU figure over the chip spec table', () => {
    expect(estimateBandwidth(mac('Apple M1', 8), GB, { gpuGbps: 61 })).toMatchObject({
      gbps: 61,
      source: 'gpu-benchmark',
    })
    expect(
      estimateBandwidth(hw({ gpus: [gpu('Some Unknown GPU', 12)] }), GB, { gpuGbps: 410 })
    ).toMatchObject({ gbps: 410, source: 'gpu-benchmark' })
  })

  it('applies less loss to measured figures than to specs', () => {
    const spec = estimateBandwidth(mac('Apple M2', 16), GB)
    const measured = estimateBandwidth(mac('Apple M2', 16), GB, { gpuGbps: 100 })
    expect(measured.efficiency).toBeGreaterThan(spec.efficiency)
  })
})

describe('predictTokensPerSecond', () => {
  it('scales inversely with model size and linearly with calibration', () => {
    const bw = { gbps: 100, efficiency: 0.6 }
    const small = predictTokensPerSecond(2 * GB, bw)
    const big = predictTokensPerSecond(8 * GB, bw)
    expect(small / big).toBeCloseTo(4)
    expect(predictTokensPerSecond(2 * GB, bw, 0.5)).toBeCloseTo(small / 2)
  })

  it('returns 0 for missing inputs', () => {
    expect(predictTokensPerSecond(0, { gbps: 100, efficiency: 0.6 })).toBe(0)
    expect(predictTokensPerSecond(GB, { gbps: 0, efficiency: 0.6 })).toBe(0)
  })
})

describe('classifyFit', () => {
  it('never calls a model that does not fit in memory anything but heavy', () => {
    expect(classifyFit('red', 100)).toBe('heavy')
  })
  it('downgrades on speed', () => {
    expect(classifyFit('green', 2)).toBe('heavy')
    expect(classifyFit('green', 8)).toBe('ok')
    expect(classifyFit('green', 30)).toBe('smooth')
    expect(classifyFit('yellow', 30)).toBe('ok')
  })
  it('passes unknown through', () => {
    expect(classifyFit('unknown', 30)).toBe('unknown')
  })
})

describe('assessModel', () => {
  it('rates a small model smooth and a huge one heavy on a 16 GB M2', () => {
    const m2 = mac('Apple M2', 16)
    expect(assessModel(2.5 * GB, m2).fit).toBe('smooth')
    expect(assessModel(20 * GB, m2).fit).toBe('heavy')
  })

  it('is unknown without a size', () => {
    expect(assessModel(null, hw()).fit).toBe('unknown')
  })
})

describe('updateCalibration', () => {
  it('moves toward the observed ratio and clamps outliers', () => {
    const next = updateCalibration(1, 0, 10, 20)
    expect(next).toBeCloseTo(0.75)
    expect(updateCalibration(1, 10, 1000, 1)).toBeCloseTo(0.8 + 3 * 0.2)
  })
  it('ignores empty observations', () => {
    expect(updateCalibration(1.2, 5, 0, 10)).toBe(1.2)
  })
})
