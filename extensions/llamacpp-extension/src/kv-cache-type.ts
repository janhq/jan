/**
 * The values `--cache-type-k` / `--cache-type-v` (INI keys `cache-type-k` /
 * `cache-type-v`) accept at the pinned build, the same list the engine-wide
 * dropdowns in settings.json offer. Anything else makes llama.cpp stop with
 * "Unsupported cache type", so a per-model value is checked against this list
 * before it reaches model.yml or the preset.
 */
export const KV_CACHE_TYPES = [
  'f32',
  'f16',
  'bf16',
  'f8_e4m3',
  'q8_0',
  'q4_0',
  'q4_1',
  'iq4_nl',
  'q5_0',
  'q5_1',
] as const

export type KvCacheType = (typeof KV_CACHE_TYPES)[number]

/** Narrows a persisted value to a KV cache type, or null when it is not one. */
export function parseKvCacheType(value: unknown): KvCacheType | null {
  return KV_CACHE_TYPES.find((type) => type === value) ?? null
}
