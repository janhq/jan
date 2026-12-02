/** Share of the free disk the saved conversation caches may take. */
export const CACHE_SHARE_OF_FREE_DISK = 0.1
/** Below this a cache holds too little to be worth writing. */
export const MIN_USEFUL_CACHE_MIB = 256

const MIB = 1024 * 1024

/**
 * The conversation-cache budget to give the worker: the user's setting, but
 * never more than a tenth of the disk space that is actually free, so a full
 * disk is not filled further by a cache. `freeBytes` null (unknown) keeps the
 * setting as is.
 */
export function fitCacheBudget(configuredMib: number, freeBytes: number | null): number {
  if (!Number.isFinite(configuredMib) || configuredMib <= 0) return 0
  if (freeBytes == null || !Number.isFinite(freeBytes)) return Math.floor(configuredMib)
  const cap = Math.floor((freeBytes / MIB) * CACHE_SHARE_OF_FREE_DISK)
  if (cap < MIN_USEFUL_CACHE_MIB) return 0
  return Math.min(Math.floor(configuredMib), cap)
}
