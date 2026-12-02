import { describe, it, expect, vi, beforeEach } from 'vitest'

const invoke = vi.fn()
const listeners: ((e: { payload: unknown }) => void)[] = []
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invoke(...a) }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: (_: string, cb: (e: { payload: unknown }) => void) => {
    listeners.push(cb)
    return Promise.resolve(() => {})
  },
}))
vi.mock('@/hooks/useLocalRuntimes', () => ({
  useLocalRuntimes: {
    getState: () => ({
      refresh: vi.fn(async () => {}),
      runtimes: { ollama: { running: true }, lmstudio: { running: true } },
    }),
  },
}))

import { percentFromLine, useLocalTools } from '../useLocalTools'

const emit = (payload: unknown) => listeners.forEach((cb) => cb({ payload }))

beforeEach(() => {
  invoke.mockReset()
  useLocalTools.setState({ tools: {}, installs: {}, detectedAt: null, detecting: false })
})

describe('percentFromLine', () => {
  it('reads curl and pip style progress', () => {
    expect(percentFromLine('######        42.5%')).toBe(42.5)
    expect(percentFromLine('Downloading 100 %')).toBe(100)
    expect(percentFromLine('Installing hf')).toBeNull()
  })
})

describe('useLocalTools', () => {
  it('maps detection results by tool id', async () => {
    invoke.mockResolvedValueOnce([
      { id: 'ollama', installed: true, path: '/usr/local/bin/ollama', version: '0.12.3', can_install: true },
      { id: 'hf', installed: false, path: null, version: null, can_install: true },
    ])
    await useLocalTools.getState().detect()
    const { tools } = useLocalTools.getState()
    expect(tools.ollama?.version).toBe('0.12.3')
    expect(tools.hf?.installed).toBe(false)
  })

  it('streams installer output, collapsing progress redraws', async () => {
    let finish!: () => void
    invoke.mockImplementation((cmd: string) =>
      cmd === 'install_local_tool'
        ? new Promise<void>((r) => (finish = r))
        : Promise.resolve([{ id: 'hf', installed: true, path: '/x/hf', version: '1.2.0', can_install: true }])
    )
    const done = useLocalTools.getState().install('hf')
    await Promise.resolve()
    emit({ id: 'hf', line: 'Resolved 12 packages' })
    emit({ id: 'hf', line: '##   10.0%' })
    emit({ id: 'hf', line: '###### 60.0%' })
    const job = useLocalTools.getState().installs.hf!
    expect(job.state).toBe('installing')
    expect(job.log).toEqual(['Resolved 12 packages', '###### 60.0%'])
    expect(job.percent).toBe(60)
    finish()
    await done
    expect(useLocalTools.getState().installs.hf?.state).toBe('done')
    expect(useLocalTools.getState().tools.hf?.installed).toBe(true)
  })

  it('keeps the installer error for the user', async () => {
    invoke.mockRejectedValueOnce('The installer exited with code 1: curl: (6) Could not resolve host')
    await useLocalTools.getState().install('lmstudio')
    const job = useLocalTools.getState().installs.lmstudio!
    expect(job.state).toBe('error')
    expect(job.error).toMatch(/resolve host/)
  })
})
