import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { localStorageKey } from '@/constants/localStorage'
import { backendStorage } from '@/lib/backendStorage'

type CoworkConfigState = {
  /**
   * Open the sandboxed shell's network namespace for Cowork runs. On by
   * default: an agent surface without package installs or curl is crippled
   * for the work it exists to do, and the OS sandbox still confines the
   * filesystem either way. Chat's shell is unaffected — its network is closed
   * unconditionally.
   */
  networkEnabled: boolean
  setNetworkEnabled: (value: boolean) => void
  dangerBypassSandbox: boolean
  setDangerBypassSandbox: (value: boolean) => void
  permission_bar_dialog: boolean
  setPermissionBarDialog: (value: boolean) => void
  chatBypassSandbox: Record<string, boolean | null>
  setChatBypassSandbox: (threadId: string, value: boolean | null) => void
}

export const useCoworkConfig = create<CoworkConfigState>()(
  persist(
    (set) => ({
      networkEnabled: true,
      setNetworkEnabled: (networkEnabled) => set({ networkEnabled }),
      dangerBypassSandbox: false,
      setDangerBypassSandbox: (dangerBypassSandbox) => set({ dangerBypassSandbox }),
      permission_bar_dialog: true,
      setPermissionBarDialog: (permission_bar_dialog) => set({ permission_bar_dialog }),
      chatBypassSandbox: {},
      setChatBypassSandbox: (threadId, value) =>
        set((state) => ({
          chatBypassSandbox: { ...state.chatBypassSandbox, [threadId]: value },
        })),
    }),
    {
      name: localStorageKey.settingCowork,
      storage: createJSONStorage(() => backendStorage),
      skipHydration: true,
      merge: (persistedState, currentState) => {
        const saved = persistedState as Partial<CoworkConfigState> | undefined
        return {
          ...currentState,
          ...saved,
          permission_bar_dialog: saved?.permission_bar_dialog ?? true,
        }
      },
    }
  )
)
