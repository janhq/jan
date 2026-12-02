/**
 * Plain-language labels for a catalog model, so a user can tell what a model
 * is *for* before downloading it.
 *
 * Use cases are the input -> output a model handles (what the Hub filters by).
 * Capabilities are what it is especially good at, or a warning worth knowing.
 * Everything is derived from catalog fields (Hugging Face pipeline tag, tool
 * flag, vision projector files) plus well-known naming conventions.
 */
import type { CatalogModel } from '@/services/models/types'

export const USE_CASES = ['chat', 'vision', 'audio', 'embedding', 'image-gen'] as const
export type UseCase = (typeof USE_CASES)[number]

export const CAPABILITIES = [
  'tools',
  'reasoning',
  'coding',
  'math',
  'long-context',
  'multilingual',
  'small',
  'moe',
  'uncensored',
] as const
export type Capability = (typeof CAPABILITIES)[number]

export interface ModelParams {
  /** Total parameters, billions. */
  total: number
  /** Active parameters per token for mixture-of-experts models, billions. */
  active?: number
}

export interface ModelTags {
  useCases: UseCase[]
  capabilities: Capability[]
  params: ModelParams | null
  format: 'gguf' | 'mlx' | 'other'
}

/** Use cases Jane can run today with its built-in engine or Ollama/LM Studio. */
export const RUNNABLE_USE_CASES: UseCase[] = ['chat', 'vision', 'embedding']

const num = (s: string) => parseFloat(s)

/** "Qwen3-30B-A3B" -> 30/3, "gemma-4-E4B" -> 4, "Llama-3.2-3B-4bit" -> 3. */
export function parseParams(name: string): ModelParams | null {
  const moe = name.match(/(?:^|[-_.\s])(\d+(?:\.\d+)?)B[-_]A(\d+(?:\.\d+)?)B(?=$|[-_.\s])/i)
  if (moe) return { total: num(moe[1]), active: num(moe[2]) }
  const dense = name.match(/(?:^|[-_.\s])[Ee]?(\d+(?:\.\d+)?)[Bb](?=$|[-_.\s])/)
  if (dense) return { total: num(dense[1]) }
  const mxn = name.match(/(?:^|[-_.\s])(\d+)x(\d+(?:\.\d+)?)B(?=$|[-_.\s])/i)
  if (mxn) return { total: num(mxn[1]) * num(mxn[2]) }
  return null
}

function has(re: RegExp, ...texts: (string | undefined | null)[]) {
  return texts.some((t) => !!t && re.test(t))
}

export function deriveModelTags(model: CatalogModel): ModelTags {
  const name = model.model_name ?? ''
  const desc = model.description ?? ''
  const pipeline = (model.pipeline_tag ?? '').toLowerCase()
  const hfTags = (model.hf_tags ?? []).join(' ')
  const params = parseParams(name.split('/').pop() ?? name)

  const useCases = new Set<UseCase>()
  const caps = new Set<Capability>()

  const isEmbedding =
    pipeline === 'feature-extraction' ||
    pipeline === 'sentence-similarity' ||
    has(/embed|(^|[-_/])(bge|gte|e5)[-_]/i, name)
  const isImageGen =
    pipeline === 'text-to-image' ||
    pipeline === 'image-to-image' ||
    has(/flux|stable-diffusion|sdxl|z-image|text-to-image/i, name, hfTags)
  const isAudio =
    pipeline === 'any-to-any' ||
    pipeline === 'automatic-speech-recognition' ||
    pipeline === 'audio-text-to-text' ||
    has(/whisper|voxtral|audio/i, name)
  const isVision =
    pipeline === 'image-text-to-text' ||
    pipeline === 'any-to-any' ||
    (model.num_mmproj ?? model.mmproj_models?.length ?? 0) > 0 ||
    has(/(^|[-_])vl([-_]|$)|vision|llava|pixtral|minicpm-v/i, name)

  if (isEmbedding) useCases.add('embedding')
  if (isImageGen) useCases.add('image-gen')
  if (!isEmbedding && !isImageGen) useCases.add('chat')
  if (isVision && !isImageGen) useCases.add('vision')
  if (isAudio && !isImageGen && !isEmbedding) useCases.add('audio')

  if (model.tools) caps.add('tools')
  if (has(/think|reason|(^|[-_])r1([-_]|$)|qwq|chain[- ]of[- ]thought|gpt-oss|magistral/i, name, desc))
    caps.add('reasoning')
  if (has(/coder|codestral|devstral|starcoder|code(?!x)|program/i, name) || has(/\bcoding\b|\bcode generation\b/i, desc))
    caps.add('coding')
  if (has(/math/i, name, desc)) caps.add('math')
  if (has(/\b(128|200|256|512)k\b|\b1m\b context|long[- ]context|long-horizon/i, desc, name))
    caps.add('long-context')
  if (has(/multilingual|\b\d{2,3}\+? languages\b/i, desc)) caps.add('multilingual')
  if (params && (params.active ?? params.total) <= 4) caps.add('small')
  if (params?.active || has(/\bmoe\b|mixture[- ]of[- ]experts|\(\d+(\.\d+)?B activ/i, desc, name))
    caps.add('moe')
  if (has(/uncensored|abliterat|heretic/i, name, desc)) caps.add('uncensored')

  return {
    useCases: USE_CASES.filter((u) => useCases.has(u)),
    capabilities: CAPABILITIES.filter((c) => caps.has(c)),
    params,
    format: model.is_mlx ? 'mlx' : (model.quants?.length ?? 0) > 0 ? 'gguf' : 'other',
  }
}

/** A filter value from the Hub URL, e.g. `vision` or `coding`. */
export type ModelTagFilter = UseCase | Capability

export function isModelTagFilter(v: unknown): v is ModelTagFilter {
  return (
    typeof v === 'string' &&
    ((USE_CASES as readonly string[]).includes(v) ||
      (CAPABILITIES as readonly string[]).includes(v))
  )
}

export function matchesTags(
  tags: ModelTags,
  useCase: UseCase | 'all',
  capabilities: Capability[]
): boolean {
  if (useCase !== 'all' && !tags.useCases.includes(useCase)) return false
  return capabilities.every((c) => tags.capabilities.includes(c))
}
