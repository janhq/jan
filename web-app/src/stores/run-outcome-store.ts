import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { backendStorage } from '@/lib/backendStorage'
import { localStorageKey } from '@/constants/localStorage'

/**
 * How a conversation's last run ended, kept until the user has seen it. A
 * spinner only says what is running now: without this, a run that ends while
 * the user is elsewhere leaves no trace of where it was. Persisted, so a result
 * nobody opened is still pointed at after a restart.
 */
export type RunOutcomeKind = 'finish' | 'error'
export type UnseenOutcome = { kind: RunOutcomeKind; at: number }

const MAX_ENTRIES = 100

type RunOutcomeState = {
  /** Thread or Cowork session id -> its unseen outcome. */
  outcomes: Record<string, UnseenOutcome>
  record: (id: string, kind: RunOutcomeKind) => void
  dismiss: (id: string) => void
}

export const useRunOutcomes = create<RunOutcomeState>()(
  persist(
    (set) => ({
      outcomes: {},
      record: (id, kind) =>
        set((state) => {
          const next = { ...state.outcomes, [id]: { kind, at: Date.now() } }
          const ids = Object.keys(next)
          // Bounded: an entry whose conversation was deleted is never shown,
          // so nothing would ever dismiss it.
          if (ids.length > MAX_ENTRIES) {
            ids.sort((a, b) => next[a].at - next[b].at)
            for (const old of ids.slice(0, ids.length - MAX_ENTRIES)) {
              delete next[old]
            }
          }
          return { outcomes: next }
        }),
      dismiss: (id) =>
        set((state) => {
          if (!(id in state.outcomes)) return state
          const next = { ...state.outcomes }
          delete next[id]
          return { outcomes: next }
        }),
    }),
    {
      name: localStorageKey.runOutcomes,
      storage: createJSONStorage(() => backendStorage),
      // Rehydrated in hydrateBackendStores(), like the other backend stores.
      skipHydration: true,
    }
  )
)
