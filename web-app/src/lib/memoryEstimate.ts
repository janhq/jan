/**
 * How much memory and disk a model takes, broken down the way llama.cpp
 * allocates it:
 *
 *   weights   = size of the GGUF file (loaded/mmapped as-is)
 *   KV cache  = n_ctx x sum over layers of n_kv_heads x (head_dim_k + head_dim_v)
 *               x bytes per element (f16 = 2, q8_0 ~ 1.06, q4_0 ~ 0.56)
 *   compute   = scratch for one micro-batch: logits (n_ubatch x n_vocab) plus
 *               activations (~4 x n_ubatch x n_embd), in f32
 *   projector = the vision mmproj file, when the model reads images
 *
 * With the GGUF header (see ggufMetadata.ts) every term uses the model's real
 * architecture. Without it, KV falls back to the size-proportional heuristic
 * in modelCompatibility.ts and compute to a flat allowance.
 */
import type { GgufArch } from '@/lib/ggufMetadata'
import { estimateKvCacheBytes } from '@/lib/modelCompatibility'

export type KvCacheType = 'f16' | 'q8_0' | 'q4_0'

export const KV_BYTES_PER_ELEMENT: Record<KvCacheType, number> = {
  f16: 2,
  q8_0: 34 / 32, // 32 int8 values + one f16 scale
  q4_0: 18 / 32, // 32 nibbles + one f16 scale
}

/** llama.cpp's default physical batch. */
export const DEFAULT_UBATCH = 512

const FALLBACK_COMPUTE_BYTES = 512 * 1024 ** 2

export interface MemoryEstimate {
  weights: number
  kvCache: number
  compute: number
  projector: number
  /** RAM (or unified memory / VRAM) needed to run, bytes. */
  total: number
  /** Disk space the download needs, bytes. */
  disk: number
  ctx: number
  method: 'architecture' | 'heuristic'
}

export function kvCacheBytes(
  arch: GgufArch,
  ctx: number,
  type: KvCacheType = 'f16'
): number | null {
  const headDim =
    arch.headCount && arch.embeddingLength
      ? arch.embeddingLength / arch.headCount
      : undefined
  const dk = arch.keyLength ?? headDim
  const dv = arch.valueLength ?? headDim
  if (!dk || !dv) return null
  const perLayerKv = Array.isArray(arch.headCountKv)
    ? arch.headCountKv
    : new Array(arch.blockCount).fill(arch.headCountKv ?? arch.headCount ?? 0)
  // Layers with no KV heads (recurrent/SSM layers in hybrid models) cost nothing.
  const headsTimesDims = perLayerKv.reduce((sum, h) => sum + h * (dk + dv), 0)
  if (!headsTimesDims) return null
  return ctx * headsTimesDims * KV_BYTES_PER_ELEMENT[type]
}

export function computeBufferBytes(arch: GgufArch, ubatch = DEFAULT_UBATCH): number {
  if (!arch.embeddingLength) return FALLBACK_COMPUTE_BYTES
  const vocab = arch.vocabSize ?? 32000
  return ubatch * 4 * (vocab + 4 * arch.embeddingLength)
}

export function estimateMemory(opts: {
  weightsBytes: number
  ctx: number
  arch?: GgufArch | null
  projectorBytes?: number
  kvType?: KvCacheType
}): MemoryEstimate {
  const { weightsBytes, arch, projectorBytes = 0, kvType = 'f16' } = opts
  const ctx = Math.max(1, Math.round(opts.ctx))
  const exactKv = arch ? kvCacheBytes(arch, ctx, kvType) : null
  const kvCache =
    exactKv ??
    estimateKvCacheBytes(weightsBytes, ctx) * (KV_BYTES_PER_ELEMENT[kvType] / 2)
  const compute = arch ? computeBufferBytes(arch) : FALLBACK_COMPUTE_BYTES
  return {
    weights: weightsBytes,
    kvCache,
    compute,
    projector: projectorBytes,
    total: weightsBytes + kvCache + compute + projectorBytes,
    disk: weightsBytes + projectorBytes,
    ctx,
    method: exactKv != null ? 'architecture' : 'heuristic',
  }
}

/** Context sizes offered to the user, capped by what the model was trained on. */
export function contextChoices(trained?: number): number[] {
  const base = [4096, 8192, 16384, 32768, 65536, 131072]
  if (!trained) return base.slice(0, 4)
  const choices = base.filter((c) => c <= trained)
  if (!choices.includes(trained) && trained > (choices.at(-1) ?? 0)) choices.push(trained)
  return choices.length ? choices : [trained]
}
