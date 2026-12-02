import { DEFAULT_MODEL_QUANTIZATIONS } from '@/constants/models'
import { parseFileSize, sumMlxModelBytes } from '@/lib/modelCompatibility'
import { selectDefaultQuant } from '@/lib/models'
import type { CatalogModel } from '@/services/models/types'

type QuantTier = { label: string; className: string }

export function getQuantTier(modelId: string): QuantTier | null {
  const id = modelId.toLowerCase()
  if (/(^|[-_.])(f32|bf16|f16|q8|q6)([-_.]|$)/.test(id)) {
    return { label: 'Large', className: 'bg-amber-500/10 text-amber-700 dark:text-amber-400' }
  }
  if (/(^|[-_.])(q5|q4_k|iq4)/.test(id)) {
    return {
      label: 'Balanced',
      className: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
    }
  }
  if (/(^|[-_.])(iq2|iq3|q2|q3|q4_0|q4_1)/.test(id)) {
    return { label: 'Small', className: 'bg-blue-500/10 text-blue-600 dark:text-blue-400' }
  }
  return null
}

/** Bytes of the variant a hub card represents: its MLX shards, or the default GGUF quant. */
export function hubModelBytes(model: CatalogModel): number | null {
  if (model.is_mlx) return sumMlxModelBytes(model) || null
  const quant = selectDefaultQuant(model.quants, DEFAULT_MODEL_QUANTIZATIONS)
  return parseFileSize(quant?.file_size)
}
