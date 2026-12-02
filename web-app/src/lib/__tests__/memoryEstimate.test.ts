import { describe, it, expect, vi } from 'vitest'

vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }))

import { archFromHeader, archFromHfConfig, parseGgufHeader, type GgufArch } from '../ggufMetadata'
import { contextChoices, estimateMemory, kvCacheBytes } from '../memoryEstimate'

const MiB = 1024 ** 2
const GB = 1024 ** 3

/** Qwen3-4B as its GGUF header describes it. */
const qwen3_4b: GgufArch = {
  architecture: 'qwen3',
  blockCount: 36,
  contextLength: 40960,
  embeddingLength: 2560,
  headCount: 32,
  headCountKv: 8,
  keyLength: 128,
  valueLength: 128,
  vocabSize: 151936,
}

describe('kvCacheBytes', () => {
  it('matches what llama.cpp allocates for Qwen3-4B at 8K (f16)', () => {
    // 8192 ctx x 36 layers x 8 heads x (128 + 128) x 2 bytes = 1152 MiB,
    // the "KV self size" llama.cpp logs for this model.
    expect(kvCacheBytes(qwen3_4b, 8192)).toBe(1152 * MiB)
  })

  it('scales with context and cache type', () => {
    const f16 = kvCacheBytes(qwen3_4b, 4096)!
    expect(kvCacheBytes(qwen3_4b, 8192)).toBe(f16 * 2)
    expect(kvCacheBytes(qwen3_4b, 4096, 'q8_0')).toBeCloseTo(f16 * (34 / 32 / 2))
  })

  it('sums per-layer head counts and skips layers without attention', () => {
    const hybrid: GgufArch = { ...qwen3_4b, blockCount: 4, headCountKv: [8, 0, 8, 0] }
    expect(kvCacheBytes(hybrid, 1024)).toBe(1024 * 2 * 8 * 256 * 2)
  })

  it('derives head dim from embedding size when key/value lengths are absent', () => {
    const noDims: GgufArch = { ...qwen3_4b, keyLength: undefined, valueLength: undefined }
    // 2560 / 32 = 80 per head
    expect(kvCacheBytes(noDims, 1024)).toBe(1024 * 36 * 8 * 160 * 2)
  })
})

describe('estimateMemory', () => {
  it('adds weights, KV, compute and projector; disk is weights + projector', () => {
    const est = estimateMemory({
      weightsBytes: 2.5 * GB,
      projectorBytes: 0.6 * GB,
      ctx: 8192,
      arch: qwen3_4b,
    })
    expect(est.method).toBe('architecture')
    expect(est.kvCache).toBe(1152 * MiB)
    expect(est.compute).toBe(512 * 4 * (151936 + 4 * 2560))
    expect(est.total).toBeCloseTo(est.weights + est.kvCache + est.compute + est.projector)
    expect(est.disk).toBeCloseTo(3.1 * GB)
  })

  it('falls back to the size heuristic without an architecture', () => {
    const est = estimateMemory({ weightsBytes: 4 * GB, ctx: 4096 })
    expect(est.method).toBe('heuristic')
    expect(est.kvCache).toBeCloseTo(0.4 * GB)
  })
})

describe('contextChoices', () => {
  it('stops at the trained context and includes it', () => {
    expect(contextChoices(40960)).toEqual([4096, 8192, 16384, 32768, 40960])
    expect(contextChoices(8192)).toEqual([4096, 8192])
  })
})

/** Builds a minimal GGUF v3 header in memory. */
function gguf(kvs: [string, number, unknown][]): Uint8Array {
  const parts: number[] = []
  const u32 = (v: number) => {
    const b = new Uint8Array(4)
    new DataView(b.buffer).setUint32(0, v, true)
    parts.push(...b)
  }
  const u64 = (v: number) => {
    const b = new Uint8Array(8)
    new DataView(b.buffer).setBigUint64(0, BigInt(v), true)
    parts.push(...b)
  }
  const str = (s: string) => {
    const e = new TextEncoder().encode(s)
    u64(e.length)
    parts.push(...e)
  }
  u32(0x46554747)
  u32(3)
  u64(0)
  u64(kvs.length)
  for (const [key, type, value] of kvs) {
    str(key)
    u32(type)
    if (type === 4) u32(value as number)
    else if (type === 8) str(value as string)
    else if (type === 9) {
      const { elem, items } = value as { elem: number; items: unknown[] }
      u32(elem)
      u64(items.length)
      for (const it of items) elem === 8 ? str(it as string) : u32(it as number)
    }
  }
  return new Uint8Array(parts)
}

describe('parseGgufHeader', () => {
  const header = gguf([
    ['general.architecture', 8, 'llama'],
    ['llama.block_count', 4, 28],
    ['llama.context_length', 4, 131072],
    ['llama.embedding_length', 4, 3072],
    ['llama.attention.head_count', 4, 24],
    ['llama.attention.head_count_kv', 4, 8],
    ['tokenizer.ggml.tokens', 9, { elem: 8, items: Array.from({ length: 2000 }, (_, i) => `t${i}`) }],
    ['tokenizer.chat_template', 8, '{{ messages }}'],
  ])

  it('reads the architecture block and the vocabulary size', () => {
    const arch = archFromHeader(parseGgufHeader(header))
    expect(arch).toMatchObject({
      architecture: 'llama',
      blockCount: 28,
      contextLength: 131072,
      embeddingLength: 3072,
      headCount: 24,
      headCountKv: 8,
      vocabSize: 2000,
    })
  })

  it('stops at the vocabulary, so a truncated download is enough', () => {
    // Cut right after the tokens array header: key, value type, element
    // type and count are present; none of the 2000 strings are.
    const key = new TextEncoder().encode('tokenizer.ggml.tokens')
    let at = -1
    for (let i = 0; i < header.length - key.length && at < 0; i++) {
      if (key.every((b, j) => header[i + j] === b)) at = i
    }
    const cut = at + key.length + 4 + 4 + 8
    const arch = archFromHeader(parseGgufHeader(header.subarray(0, cut)))
    expect(arch).toMatchObject({ blockCount: 28, vocabSize: 2000 })
  })

  it('rejects files that are not GGUF', () => {
    expect(() => parseGgufHeader(new Uint8Array(32))).toThrow(/GGUF/)
  })
})

describe('archFromHfConfig', () => {
  it('reads nested text_config of vision-language models', () => {
    const arch = archFromHfConfig({
      model_type: 'qwen2_5_vl',
      text_config: {
        num_hidden_layers: 28,
        num_attention_heads: 28,
        num_key_value_heads: 4,
        hidden_size: 3584,
        vocab_size: 152064,
        max_position_embeddings: 128000,
      },
    })
    expect(arch).toMatchObject({ blockCount: 28, headCountKv: 4, keyLength: 128, vocabSize: 152064 })
  })
})
