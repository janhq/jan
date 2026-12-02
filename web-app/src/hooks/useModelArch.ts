import { useEffect, useState } from 'react'
import { fetchGgufArch, fetchHfConfigArch, type GgufArch } from '@/lib/ggufMetadata'

/** Architecture of a model from its GGUF header or config.json, cached. */
export function useModelArch(source: { ggufUrl?: string; configUrl?: string }) {
  const [arch, setArch] = useState<GgufArch | null>(null)
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setArch(null)
    const load = source.ggufUrl
      ? fetchGgufArch(source.ggufUrl, controller.signal)
      : source.configUrl
        ? fetchHfConfigArch(source.configUrl, controller.signal)
        : null
    if (!load) return
    setLoading(true)
    load
      .then((a) => !controller.signal.aborted && setArch(a))
      .catch(() => {})
      .finally(() => !controller.signal.aborted && setLoading(false))
    return () => controller.abort()
  }, [source.ggufUrl, source.configUrl])
  return { arch, loading }
}
