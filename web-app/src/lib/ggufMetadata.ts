/**
 * Reads the architecture block of a GGUF file's header without downloading
 * the weights: a few hundred KB via HTTP Range requests is enough, because the
 * header lists metadata key/values before any tensor data.
 *
 * Only the fields the memory formula needs are kept (layer count, attention
 * heads, head dims, embedding size, vocab size, trained context).
 *
 * Format: https://github.com/ggml-org/ggml/blob/master/docs/gguf.md
 */
import { fetch as fetchTauri } from '@tauri-apps/plugin-http'

export interface GgufArch {
  architecture: string
  blockCount: number
  contextLength?: number
  embeddingLength?: number
  headCount?: number
  /** Per-layer for models whose layers differ (array in the file). */
  headCountKv?: number | number[]
  keyLength?: number
  valueLength?: number
  vocabSize?: number
  expertCount?: number
  expertUsedCount?: number
  slidingWindow?: number
}

const enum T {
  U8 = 0,
  I8 = 1,
  U16 = 2,
  I16 = 3,
  U32 = 4,
  I32 = 5,
  F32 = 6,
  BOOL = 7,
  STRING = 8,
  ARRAY = 9,
  U64 = 10,
  I64 = 11,
  F64 = 12,
}

const SCALAR_SIZE: Record<number, number> = {
  [T.U8]: 1,
  [T.I8]: 1,
  [T.U16]: 2,
  [T.I16]: 2,
  [T.U32]: 4,
  [T.I32]: 4,
  [T.F32]: 4,
  [T.BOOL]: 1,
  [T.U64]: 8,
  [T.I64]: 8,
  [T.F64]: 8,
}

class NeedMoreBytes extends Error {}

class Reader {
  offset = 0
  private view: DataView
  constructor(private bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  private need(n: number) {
    if (this.offset + n > this.bytes.byteLength) throw new NeedMoreBytes()
  }
  skip(n: number) {
    this.need(n)
    this.offset += n
  }
  u32() {
    this.need(4)
    const v = this.view.getUint32(this.offset, true)
    this.offset += 4
    return v
  }
  u64() {
    this.need(8)
    const v = this.view.getBigUint64(this.offset, true)
    this.offset += 8
    return Number(v)
  }
  string() {
    const len = this.u64()
    this.need(len)
    const s = new TextDecoder().decode(this.bytes.subarray(this.offset, this.offset + len))
    this.offset += len
    return s
  }
  scalar(type: number): number | boolean | string {
    switch (type) {
      case T.STRING:
        return this.string()
      case T.BOOL:
        this.need(1)
        return this.view.getUint8(this.offset++) !== 0
    }
    const size = SCALAR_SIZE[type]
    if (!size) throw new Error(`Unknown GGUF value type ${type}`)
    this.need(size)
    const o = this.offset
    this.offset += size
    switch (type) {
      case T.U8:
        return this.view.getUint8(o)
      case T.I8:
        return this.view.getInt8(o)
      case T.U16:
        return this.view.getUint16(o, true)
      case T.I16:
        return this.view.getInt16(o, true)
      case T.U32:
        return this.view.getUint32(o, true)
      case T.I32:
        return this.view.getInt32(o, true)
      case T.F32:
        return this.view.getFloat32(o, true)
      case T.U64:
        return Number(this.view.getBigUint64(o, true))
      case T.I64:
        return Number(this.view.getBigInt64(o, true))
      default:
        return this.view.getFloat64(o, true)
    }
  }
}

type Value = number | boolean | string | number[] | { length: number }

/**
 * Parses KV pairs from the start of a GGUF file. Large arrays (the tokenizer
 * vocabulary) keep only their length. Stops early once the vocabulary has been
 * seen and the architecture block is complete.
 */
export function parseGgufHeader(bytes: Uint8Array): Map<string, Value> {
  const r = new Reader(bytes)
  if (r.u32() !== 0x46554747) throw new Error('Not a GGUF file')
  const version = r.u32()
  if (version < 2) throw new Error(`GGUF v${version} is not supported`)
  r.u64() // tensor count
  const kvCount = r.u64()
  const out = new Map<string, Value>()

  for (let i = 0; i < kvCount; i++) {
    const key = r.string()
    const type = r.u32()
    if (type === T.ARRAY) {
      const elemType = r.u32()
      const count = r.u64()
      const keep = count <= 1024 && elemType !== T.STRING && elemType !== T.ARRAY
      if (keep) {
        const arr: number[] = []
        for (let j = 0; j < count; j++) arr.push(Number(r.scalar(elemType)))
        out.set(key, arr)
      } else {
        out.set(key, { length: count })
        // The vocabulary is the last thing the memory formula needs; past it
        // come merges and the chat template, which can be megabytes.
        const arch = out.get('general.architecture')
        if (key === 'tokenizer.ggml.tokens' && typeof arch === 'string' && out.has(`${arch}.block_count`)) {
          return out
        }
        skipArray(r, elemType, count)
      }
    } else {
      out.set(key, r.scalar(type) as Value)
    }
  }
  return out
}

function skipArray(r: Reader, elemType: number, count: number) {
  if (elemType === T.STRING) {
    for (let j = 0; j < count; j++) r.string()
  } else if (elemType === T.ARRAY) {
    throw new Error('Nested GGUF arrays are not supported')
  } else {
    r.skip(SCALAR_SIZE[elemType] * count)
  }
}

const asNum = (v: Value | undefined): number | undefined =>
  typeof v === 'number' ? v : undefined

export function archFromHeader(kv: Map<string, Value>): GgufArch | null {
  const arch = kv.get('general.architecture')
  if (typeof arch !== 'string') return null
  const g = (k: string) => kv.get(`${arch}.${k}`)
  const blockCount = asNum(g('block_count'))
  if (!blockCount) return null
  const headKv = g('attention.head_count_kv')
  const tokens = kv.get('tokenizer.ggml.tokens')
  return {
    architecture: arch,
    blockCount,
    contextLength: asNum(g('context_length')),
    embeddingLength: asNum(g('embedding_length')),
    headCount: asNum(g('attention.head_count')),
    headCountKv: Array.isArray(headKv) ? headKv : asNum(headKv),
    keyLength: asNum(g('attention.key_length')),
    valueLength: asNum(g('attention.value_length')),
    vocabSize:
      asNum(g('vocab_size')) ??
      (tokens && typeof tokens === 'object' && 'length' in tokens ? tokens.length : undefined),
    expertCount: asNum(g('expert_count')),
    expertUsedCount: asNum(g('expert_used_count')),
    slidingWindow: asNum(g('attention.sliding_window')),
  }
}

const CHUNKS = [512 * 1024, 4 * 1024 * 1024, 16 * 1024 * 1024]
const CACHE_PREFIX = 'jane-gguf-arch:'

async function fetchRange(url: string, end: number, signal?: AbortSignal) {
  const res = await fetchTauri(url, {
    headers: { Range: `bytes=0-${end - 1}` },
    signal,
  })
  if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`)
  return new Uint8Array(await res.arrayBuffer())
}

/**
 * The architecture of a remote GGUF, cached per URL. Resolves to null when the
 * file cannot be read (offline, gated repo, unusual layout).
 */
export async function fetchGgufArch(
  url: string,
  signal?: AbortSignal
): Promise<GgufArch | null> {
  try {
    const cached = localStorage.getItem(CACHE_PREFIX + url)
    if (cached) return JSON.parse(cached) as GgufArch
  } catch {
    /* storage unavailable */
  }
  for (const size of CHUNKS) {
    try {
      const bytes = await fetchRange(url, size, signal)
      const arch = archFromHeader(parseGgufHeader(bytes))
      if (arch) {
        try {
          localStorage.setItem(CACHE_PREFIX + url, JSON.stringify(arch))
        } catch {
          /* quota */
        }
      }
      return arch
    } catch (error) {
      if (error instanceof NeedMoreBytes) continue
      if (signal?.aborted) throw error
      console.warn('GGUF header read failed', url, error)
      return null
    }
  }
  return null
}

/**
 * The same architecture fields from a Hugging Face `config.json` (MLX and
 * safetensors repos). Vision-language configs nest the language model under
 * `text_config`.
 */
export function archFromHfConfig(raw: Record<string, unknown>): GgufArch | null {
  const cfg = (raw.text_config as Record<string, unknown> | undefined) ?? raw
  const n = (k: string) => (typeof cfg[k] === 'number' ? (cfg[k] as number) : undefined)
  const blockCount = n('num_hidden_layers') ?? n('n_layer') ?? n('num_layers')
  if (!blockCount) return null
  const headCount = n('num_attention_heads') ?? n('n_head')
  const embeddingLength = n('hidden_size') ?? n('d_model') ?? n('n_embd')
  const headDim = n('head_dim') ?? (embeddingLength && headCount ? embeddingLength / headCount : undefined)
  return {
    architecture: String(cfg.model_type ?? raw.model_type ?? 'unknown'),
    blockCount,
    contextLength: n('max_position_embeddings'),
    embeddingLength,
    headCount,
    headCountKv: n('num_key_value_heads') ?? headCount,
    keyLength: headDim,
    valueLength: headDim,
    vocabSize: n('vocab_size') ?? (typeof raw.vocab_size === 'number' ? raw.vocab_size : undefined),
    expertCount: n('num_experts') ?? n('num_local_experts'),
    expertUsedCount: n('num_experts_per_tok'),
    slidingWindow: n('sliding_window'),
  }
}

export async function fetchHfConfigArch(
  url: string,
  signal?: AbortSignal
): Promise<GgufArch | null> {
  try {
    const cached = localStorage.getItem(CACHE_PREFIX + url)
    if (cached) return JSON.parse(cached) as GgufArch
  } catch {
    /* storage unavailable */
  }
  try {
    const res = await fetchTauri(url, { signal })
    if (!res.ok) return null
    const arch = archFromHfConfig((await res.json()) as Record<string, unknown>)
    if (arch) {
      try {
        localStorage.setItem(CACHE_PREFIX + url, JSON.stringify(arch))
      } catch {
        /* quota */
      }
    }
    return arch
  } catch (error) {
    if (signal?.aborted) throw error
    return null
  }
}
