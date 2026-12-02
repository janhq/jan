import { create } from 'zustand'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { useLocalRuntimes } from '@/hooks/useLocalRuntimes'

/** Tools Jane can detect and install; mirrors `core::local_tools::LocalTool`. */
export type LocalToolId = 'ollama' | 'lmstudio' | 'hf'
export const LOCAL_TOOL_IDS: LocalToolId[] = ['ollama', 'lmstudio', 'hf']

export interface LocalToolStatus {
  id: LocalToolId
  installed: boolean
  path: string | null
  version: string | null
  can_install: boolean
}

export interface ToolInstall {
  state: 'installing' | 'done' | 'error'
  /** Last lines of installer output, newest last. */
  log: string[]
  /** Percent parsed from a progress bar, when the installer draws one. */
  percent: number | null
  error?: string
}

interface LocalToolsState {
  tools: Partial<Record<LocalToolId, LocalToolStatus>>
  detecting: boolean
  detectedAt: number | null
  installs: Partial<Record<LocalToolId, ToolInstall>>
  detect: () => Promise<void>
  install: (id: LocalToolId) => Promise<void>
  start: (id: Exclude<LocalToolId, 'hf'>) => Promise<void>
}

const LOG_LINES = 6
const PERCENT_RE = /(\d{1,3}(?:\.\d+)?)\s?%/

export function percentFromLine(line: string): number | null {
  const m = line.match(PERCENT_RE)
  if (!m) return null
  const v = Number(m[1])
  return v >= 0 && v <= 100 ? v : null
}

let listening: Promise<unknown> | null = null

function ensureListener() {
  if (listening) return
  listening = listen<{ id: LocalToolId; line: string }>('local-tool-install', (e) => {
    const { id, line } = e.payload
    useLocalTools.setState((s) => {
      const cur = s.installs[id]
      if (!cur) return s
      const percent = percentFromLine(line)
      // A progress-bar redraw replaces the previous redraw instead of piling up.
      const prev = cur.log.at(-1)
      const log =
        percent != null && prev != null && percentFromLine(prev) != null
          ? [...cur.log.slice(0, -1), line]
          : [...cur.log, line].slice(-LOG_LINES)
      return {
        installs: { ...s.installs, [id]: { ...cur, log, percent: percent ?? cur.percent } },
      }
    })
  }).catch(() => {
    listening = null
  })
}

/** Waits until a just-started runtime answers its API, up to `ms`. */
async function waitForRuntime(id: 'ollama' | 'lmstudio', ms = 30_000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    await useLocalRuntimes.getState().refresh(id)
    if (useLocalRuntimes.getState().runtimes[id].running) return
    await new Promise((r) => setTimeout(r, 2000))
  }
}

export const useLocalTools = create<LocalToolsState>()((set, get) => ({
  tools: {},
  detecting: false,
  detectedAt: null,
  installs: {},

  detect: async () => {
    set({ detecting: true })
    try {
      const list = await invoke<LocalToolStatus[]>('detect_local_tools')
      set({
        tools: Object.fromEntries(list.map((t) => [t.id, t])),
        detectedAt: Date.now(),
      })
    } catch (error) {
      console.warn('detect_local_tools failed', error)
    } finally {
      set({ detecting: false })
    }
  },

  install: async (id) => {
    if (get().installs[id]?.state === 'installing') return
    console.info(`[local-tools] install ${id}: start`)
    set((s) => ({
      installs: { ...s.installs, [id]: { state: 'installing', log: [], percent: null } },
    }))
    try {
      ensureListener()
      await invoke('install_local_tool', { tool: id })
      await get().detect()
      // An installer can exit cleanly without leaving the tool behind (e.g. it
      // wrote somewhere Jane does not look); say so instead of going quiet.
      if (!get().tools[id]?.installed) {
        throw new Error('The installer finished, but the tool was not found afterwards.')
      }
      console.info(`[local-tools] install ${id}: done`)
      set((s) => ({
        installs: { ...s.installs, [id]: { ...s.installs[id]!, state: 'done', percent: 100 } },
      }))
      if (id !== 'hf') await waitForRuntime(id)
    } catch (error) {
      console.error(`[local-tools] install ${id}: failed`, error)
      set((s) => ({
        installs: {
          ...s.installs,
          [id]: {
            ...s.installs[id]!,
            state: 'error',
            error: error instanceof Error ? error.message : String(error),
          },
        },
      }))
    }
  },

  start: async (id) => {
    await invoke('start_local_tool', { tool: id })
    await waitForRuntime(id, 20_000)
  },
}))
