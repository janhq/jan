import { useEffect } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/shallow'
import { getServiceHub } from '@/hooks/useServiceHub'

const MIB = 1024 * 1024
const POLL_MS = 10_000

/**
 * What this machine has free *right now*. Free RAM and disk change with every
 * app the user opens and every model they download, so these are read live
 * instead of being derived from totals.
 */
export interface LiveResources {
  availableRam: number | null
  totalRam: number | null
  /** Free memory on discrete GPUs, summed; null on unified-memory machines. */
  freeVram: number | null
  diskFree: number | null
  diskTotal: number | null
  updatedAt: number | null
}

interface LiveResourcesState extends LiveResources {
  refresh: () => Promise<void>
}

export const useLiveResourcesStore = create<LiveResourcesState>()((set) => ({
  availableRam: null,
  totalRam: null,
  freeVram: null,
  diskFree: null,
  diskTotal: null,
  updatedAt: null,
  refresh: async () => {
    const hub = getServiceHub()
    const [usage, folder] = await Promise.all([
      hub.hardware().getSystemUsage().catch(() => null),
      hub.app().getJanDataFolder().catch(() => undefined),
    ])
    const disk = folder
      ? await hub.hardware().getDiskSpace(folder).catch(() => null)
      : null
    const gpus = (usage?.gpus ?? []).filter((g) => g.total_memory > 0)
    set({
      availableRam: usage
        ? (usage.available_memory ?? usage.total_memory - usage.used_memory) * MIB
        : null,
      totalRam: usage ? usage.total_memory * MIB : null,
      freeVram: gpus.length
        ? gpus.reduce((s, g) => s + (g.total_memory - g.used_memory), 0) * MIB
        : null,
      diskFree: disk?.available ?? null,
      diskTotal: disk?.total ?? null,
      updatedAt: Date.now(),
    })
  },
}))

let subscribers = 0
let timer: ReturnType<typeof setInterval> | null = null

/** Keeps the live numbers polled while the calling component is mounted. */
export function useLiveResourcesPolling() {
  useEffect(() => {
    subscribers++
    const { refresh } = useLiveResourcesStore.getState()
    void refresh()
    if (!timer) timer = setInterval(() => void refresh(), POLL_MS)
    return () => {
      subscribers--
      if (subscribers === 0 && timer) {
        clearInterval(timer)
        timer = null
      }
    }
  }, [])
}

/** Live free RAM/VRAM/disk, polled while at least one component shows it. */
export function useLiveResources(): LiveResources {
  useLiveResourcesPolling()
  return useLiveResourcesStore(
    useShallow((s) => ({
      availableRam: s.availableRam,
      totalRam: s.totalRam,
      freeVram: s.freeVram,
      diskFree: s.diskFree,
      diskTotal: s.diskTotal,
      updatedAt: s.updatedAt,
    }))
  )
}
