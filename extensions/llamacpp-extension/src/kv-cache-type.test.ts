import { describe, it, expect } from 'vitest'
import settingsJson from '../settings.json'
import { KV_CACHE_TYPES, parseKvCacheType } from './kv-cache-type'

const engineWideOptions = (key: string): string[] => {
  const setting = (settingsJson as Array<Record<string, any>>).find(
    (s) => s.key === key
  )
  return setting?.controllerProps.options.map((o: { value: string }) => o.value)
}

describe('parseKvCacheType', () => {
  // The per-model override must offer exactly what the engine-wide dropdowns
  // do, or a model could pick a type the global setting cannot express.
  it.each(['cache_type_k', 'cache_type_v'])(
    'accepts exactly the types the engine-wide %s offers',
    (key) => {
      expect([...KV_CACHE_TYPES]).toEqual(engineWideOptions(key))
      for (const type of KV_CACHE_TYPES) expect(parseKvCacheType(type)).toBe(type)
    }
  )

  it('rejects anything else, including the empty inherit value', () => {
    for (const bad of ['', 'Q8_0', ' q8_0', 'q8', 'fp8', 'f16 ', 8, true, null, undefined]) {
      expect(parseKvCacheType(bad)).toBeNull()
    }
  })
})
