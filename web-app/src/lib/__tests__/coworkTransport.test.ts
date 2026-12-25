import { describe, it, expect, vi, beforeEach } from 'vitest'

const { sandboxEnforces, buildCoworkTools, getMemoryCatalog } = vi.hoisted(
  () => ({
    sandboxEnforces: vi.fn(() => true),
    buildCoworkTools: vi.fn(),
    getMemoryCatalog: vi.fn(async () => [] as unknown[]),
  })
)
vi.mock('@/lib/agentTools', () => ({ sandboxEnforces, getMemoryCatalog }))
vi.mock('@/lib/coworkTools', async (orig) => ({
  ...(await orig<typeof import('../coworkTools')>()),
  buildCoworkTools,
}))

import { CoworkChatTransport } from '../coworkTransport'
import { CHAT_SLOT_ID } from '@/constants/models'
import { MAX_STEP_OUTPUT_TOKENS } from '../coworkBudget'
import { EngineManager, type AIEngine } from '@janhq/core'

const config = (over = {}) => ({
  model: { provider: 'test', id: 'test-model' },
  planMode: false,
  webSearch: false,
  subagentNames: ['researcher'],
  allowSubagents: true,
  workspacePath: '/ws/s1',
  readOnlyFolder: null,
  ...over,
})

// Reaching in on purpose: these are protected seams whose whole job is to be
// different from the parent's, and both fail silently in production.
const slotParamsOf = (t: CoworkChatTransport, id: string) =>
  (t as unknown as {
    slotParams: (s?: string) => Record<string, unknown>
  }).slotParams(id)

describe('CoworkChatTransport', () => {
  beforeEach(() => {
    buildCoworkTools.mockReset()
    buildCoworkTools.mockResolvedValue({ read: {} })
    sandboxEnforces.mockReturnValue(true)
  })

  // Cowork reserves no slot of its own: it shares the chat slot and is told
  // apart by thread_id, which is what makes the engine park the outgoing
  // thread's KV cache instead of overwriting it. Nothing surfaces a regression
  // here but a slowdown, so it is asserted.
  it('shares the chat slot, under its own thread identity', () => {
    const t = new CoworkChatTransport('s1', config())
    const params = slotParamsOf(t, 's1')
    expect(params.id_slot).toBe(CHAT_SLOT_ID)
    expect(params.thread_id).toBe('cowork:s1')
    expect(params.thread_id).not.toBe('s1')
  })

  it('namespaces thread_id so a session cannot collide with a chat thread', () => {
    const t = new CoworkChatTransport('abc', config())
    expect(slotParamsOf(t, 'abc').thread_id).toBe('cowork:abc')
  })

  it('builds the tool set once and reuses it for the rest of the run', async () => {
    const t = new CoworkChatTransport('s1', config())
    await t.refreshTools()
    await t.refreshTools()
    await t.refreshTools()
    expect(buildCoworkTools).toHaveBeenCalledTimes(1)
  })

  // A config change must not take effect mid-run: it would change the tool JSON
  // and throw away the prompt prefix on the very next step.
  it('ignores a config change until the freeze is lifted', async () => {
    const t = new CoworkChatTransport('s1', config())
    await t.refreshTools()
    t.setConfig(config({ planMode: true }))
    await t.refreshTools()
    expect(buildCoworkTools).toHaveBeenCalledTimes(1)

    t.unfreezeTools()
    await t.refreshTools()
    expect(buildCoworkTools).toHaveBeenCalledTimes(2)
    expect(buildCoworkTools).toHaveBeenLastCalledWith(
      expect.objectContaining({ planMode: true })
    )
  })

  // Memory moves independently of the tool config: a note written during one
  // run must reach the next run's prompt even when the tool set is reused, and
  // must not move mid-run, which would discard the prompt prefix.
  it('re-snapshots the memory catalog at run boundaries, not mid-run', async () => {
    getMemoryCatalog.mockReset()
    getMemoryCatalog.mockResolvedValue([])
    const t = new CoworkChatTransport('s1', config())
    await t.refreshTools()
    await t.refreshTools()
    expect(getMemoryCatalog).toHaveBeenCalledTimes(1)

    t.unfreezeTools()
    await t.refreshTools()
    expect(getMemoryCatalog).toHaveBeenCalledTimes(2)
    // Same config, so the tool set was reused -- the catalog still refreshed.
    expect(buildCoworkTools).toHaveBeenCalledTimes(1)
  })

  it('rebuilds when the sandbox appears, since shell joins the set', async () => {
    sandboxEnforces.mockReturnValue(false)
    const t = new CoworkChatTransport('s1', config())
    await t.refreshTools()
    sandboxEnforces.mockReturnValue(true)
    t.unfreezeTools()
    await t.refreshTools()
    expect(buildCoworkTools).toHaveBeenCalledTimes(2)
  })

  // The parent throws when a window has no user turn. That is right for chat,
  // where it means eviction ate the question, and wrong for a long agent run
  // whose recent traffic is all tool results.
  it('does not abort a window whose recent traffic is all tool results', () => {
    const t = new CoworkChatTransport('s1', config())
    expect(() =>
      (t as unknown as { assertSendable: (m: unknown[]) => void }).assertSendable(
        []
      )
    ).not.toThrow()
  })

  // A hosted provider can reject a cap above its model's own output limit.
  it("caps a step's output only on Jan's own engines", () => {
    const manager = new EngineManager()
    for (const provider of ['llamacpp', 'mlx'])
      manager.register({ provider, load: vi.fn() } as unknown as AIEngine)
    const instance = vi
      .spyOn(EngineManager, 'instance')
      .mockReturnValue(manager)
    const t = new CoworkChatTransport('s1', config()) as unknown as {
      defaultMaxOutputTokens: (providerId: string) => number | undefined
    }
    expect(t.defaultMaxOutputTokens('llamacpp')).toBe(MAX_STEP_OUTPUT_TOKENS)
    expect(t.defaultMaxOutputTokens('mlx')).toBe(MAX_STEP_OUTPUT_TOKENS)
    expect(t.defaultMaxOutputTokens('openai')).toBeUndefined()
    expect(t.defaultMaxOutputTokens('my-server')).toBeUndefined()
    instance.mockRestore()
  })
})

describe('CoworkChatTransport.advertisedTools', () => {
  beforeEach(() => {
    buildCoworkTools.mockReset()
    buildCoworkTools.mockResolvedValue({ read: {}, task: {} })
    sandboxEnforces.mockReturnValue(true)
  })

  // A subagent's allowlist intersects with this, so plan mode and a withheld
  // `shell` reach children without a second policy check.
  it('reports the set frozen for the run', async () => {
    const t = new CoworkChatTransport('s1', config())
    await t.refreshTools()
    expect(Object.keys(t.advertisedTools)).toEqual(['read', 'task'])
  })

  it('is empty before a run advertises anything', () => {
    const t = new CoworkChatTransport('s1', config())
    expect(t.advertisedTools).toEqual({})
  })
})
