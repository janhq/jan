import { useMemo } from 'react'
import { parseFileSize, sumMlxModelBytes } from '@/lib/modelCompatibility'
import { assessModel, type DeviceFit } from '@/lib/deviceProfile'
import { quantFromFileName } from '@/lib/localRuntimes'
import { isSpecSidecar } from '@/lib/specDraft'
import { useHardware } from '@/hooks/useHardware'
import { useMeasuredProfile } from '@/hooks/useDeviceProfile'
import type { CatalogModel } from '@/services/models/types'

export interface SizedVariant {
  /** The quant's model_id, as the Variants table keys its rows. */
  id: string
  label: string
  bytes: number
  /** GGUF file URL, for reading the architecture from its header. */
  url?: string
}

/** The variants a user can pick, with their sizes, smallest first. */
function sizedVariants(model: CatalogModel | undefined): SizedVariant[] {
  if (!model) return []
  if (model.is_mlx) {
    const bytes = sumMlxModelBytes(model)
    return bytes ? [{ id: model.model_name, label: 'MLX', bytes }] : []
  }
  return (model.quants ?? [])
    .filter((q) => !isSpecSidecar(q))
    .map((q) => ({
      id: q.model_id,
      label: quantFromFileName(q.model_id) ?? q.model_id,
      bytes: parseFileSize(q.file_size) ?? 0,
      url: q.path,
    }))
    .filter((v) => v.bytes > 0)
    .sort((a, b) => a.bytes - b.bytes)
}

const FIT_RANK: Record<DeviceFit, number> = { smooth: 3, ok: 2, heavy: 1, unknown: 0 }

/**
 * The model's variants and the one to recommend on this device: the biggest
 * (best quality) variant at the best speed tier any variant reaches here.
 */
export function useModelVariants(model: CatalogModel | undefined) {
  const hardware = useHardware((s) => s.hardwareData)
  const profile = useMeasuredProfile()
  const variants = useMemo(() => sizedVariants(model), [model])
  const recommended = useMemo(() => {
    let best: (SizedVariant & { fit: DeviceFit }) | null = null
    for (const v of variants) {
      const { fit } = assessModel(v.bytes, hardware, profile)
      if (fit === 'heavy' || fit === 'unknown') continue
      if (
        !best ||
        FIT_RANK[fit] > FIT_RANK[best.fit] ||
        (FIT_RANK[fit] === FIT_RANK[best.fit] && v.bytes > best.bytes)
      ) {
        best = { ...v, fit }
      }
    }
    return best
  }, [variants, hardware, profile])
  return { variants, recommended }
}

