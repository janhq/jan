import { create } from 'zustand'
import { localStorageKey } from '@/constants/localStorage'
import { createJSONStorage, persist } from 'zustand/middleware'
import { getServiceHub } from '@/hooks/useServiceHub'
import type { CatalogModel } from '@/services/models/types'
import { sanitizeModelId } from '@/lib/utils'

/** The catalog changes a few times a day; refetching it on every Hub visit
 *  re-parsed ~500 KB, rebuilt the search index and re-rendered every card. */
const CATALOG_FRESH_MS = 15 * 60 * 1000
let lastFetchedAt = 0

// Zustand store for model sources
type ModelSourcesState = {
  sources: CatalogModel[]
  error: Error | null
  loading: boolean
  fetchSources: () => Promise<void>
  /** Fetches only when the cached catalog is empty or stale. */
  ensureSources: () => Promise<void>
}

export const useModelSources = create<ModelSourcesState>()(
  persist(
    (set, get) => ({
      sources: [],
      error: null,
      loading: false,
      ensureSources: async () => {
        if (get().sources.length && Date.now() - lastFetchedAt < CATALOG_FRESH_MS) return
        await get().fetchSources()
      },
      fetchSources: async () => {
        set({ loading: true, error: null })
        try {
          const newSources = await getServiceHub()
            .models()
            .fetchModelCatalog()
            .then((catalogs) =>
              catalogs.map((catalog) => ({
                ...catalog,
                quants: catalog.quants?.map((quant) => ({
                  ...quant,
                  model_id: sanitizeModelId(quant.model_id),
                })),
                is_mlx: catalog.library_name === 'mlx',
              })).filter(e => IS_MACOS ? true : !e.is_mlx)
            )

          lastFetchedAt = Date.now()
          set({
            sources: newSources.length ? newSources : get().sources,
            loading: false,
          })
        } catch (error) {
          set({ error: error as Error, loading: false })
        }
      },
    }),
    {
      // Kept in webview localStorage, not the backend settings store: this is a
      // re-fetchable network cache (the full Hub catalog, ~500 KB), not a user
      // setting. Persisting it to settings.json rewrote the whole file on every
      // Hub visit. localStorage is synchronous, so no skipHydration needed.
      name: localStorageKey.modelSources,
      storage: createJSONStorage(() => localStorage),
    }
  )
)
