import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { ThreadMessage } from '@janhq/core'
import { useTokensCount } from '../useTokensCount'
import { useAppState } from '../useAppState'
import { useThreads } from '../useThreads'
import { AGENT_CONTEXT_POLICY } from '@/lib/model-window'

const mockGetModelProps = vi.fn()

// Both local engines answer through their host service.
vi.mock('@/lib/extensions/host', () => ({
  getExtensionHost: () => ({
    services: { get: () => ({ getModelProps: mockGetModelProps }) },
  }),
}))

const modelProviderState = {
  selectedModel: { id: 'model-1', name: 'Model One', capabilities: [], settings: {} } as Record<string, unknown>,
  selectedProvider: 'llamacpp' as string,
  provider: { settings: [] } as Record<string, unknown>,
}
const getProviderByName = () => modelProviderState.provider

vi.mock('../useModelProvider', () => ({
  useModelProvider: () => ({
    selectedModel: modelProviderState.selectedModel,
    selectedProvider: modelProviderState.selectedProvider,
    getProviderByName,
  }),
}))

const mockFetchModelContextWindows = vi.fn()

vi.mock('../useServiceHub', () => ({
  useServiceStore: {
    getState: () => ({
      serviceHub: {
        providers: () => ({
          fetchModelContextWindows: mockFetchModelContextWindows,
        }),
      },
    }),
  },
}))

function makeMessage(
  overrides: Partial<ThreadMessage> = {}
): ThreadMessage {
  return {
    id: 'm1',
    object: 'thread.message',
    thread_id: 'thread-1',
    role: 'assistant',
    content: [],
    status: 'ready' as ThreadMessage['status'],
    created_at: 1,
    completed_at: 1,
    metadata: {},
    ...overrides,
  } as ThreadMessage
}

describe('useTokensCount', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetModelProps.mockResolvedValue({ nCtx: 1000 })
    mockFetchModelContextWindows.mockResolvedValue({})
    modelProviderState.selectedProvider = 'llamacpp'
    modelProviderState.provider = { settings: [] }
    modelProviderState.selectedModel = {
      id: 'model-1',
      name: 'Model One',
      capabilities: [],
      settings: {},
    }
    act(() => {
      useAppState.setState({
        liveTokenStats: undefined,
        liveTokenStatsByThread: {},
        streamedTokensByThread: {},
      })
    })
  })

  it('falls back to the last message usage when no live stats are present', async () => {
    const messages = [
      makeMessage({ metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } }),
    ]
    const { result } = renderHook(() => useTokensCount(messages))
    await waitFor(() => expect(result.current.modelProps).toBeDefined())
    expect(result.current.tokenCount).toBe(15)
  })

  it('prefers live per-thread token stats over the static last-message usage while streaming', async () => {
    const messages = [
      makeMessage({ metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } }),
    ]
    act(() => {
      useAppState.getState().updateThreadLiveTokenStats('thread-1', {
        promptTokens: 900,
        completionTokens: 40,
        tokensPerSecond: 30,
        promptPerSecond: 60,
      })
    })
    const { result } = renderHook(() => useTokensCount(messages))
    await waitFor(() => expect(result.current.modelProps).toBeDefined())
    expect(result.current.tokenCount).toBe(940)
    expect(result.current.inputTokens).toBe(900)
    expect(result.current.outputTokens).toBe(40)
  })

  it('context overflow still takes priority over live stats', async () => {
    const messages = [
      makeMessage({
        metadata: {
          contextError: 'Context length exceeded (1200 tokens) is greater than context size (1000 tokens)',
        },
      }),
    ]
    act(() => {
      useAppState.getState().updateThreadLiveTokenStats('thread-1', {
        promptTokens: 50,
        completionTokens: 5,
        tokensPerSecond: 30,
        promptPerSecond: 60,
      })
    })
    const { result } = renderHook(() => useTokensCount(messages))
    await waitFor(() => expect(result.current.modelProps).toBeDefined())
    expect(result.current.isOverflow).toBe(true)
    expect(result.current.tokenCount).toBe(1200)
    expect(result.current.maxTokens).toBe(1000)
  })

  it('reports total usage for a remote provider without a percentage', async () => {
    modelProviderState.selectedProvider = 'openai'
    modelProviderState.selectedModel = {
      id: 'gpt-x',
      name: 'GPT X',
      capabilities: [],
      settings: {},
    }
    const messages = [
      makeMessage({ metadata: { usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 } } }),
    ]
    const { result } = renderHook(() => useTokensCount(messages))
    expect(result.current.tokenCount).toBe(140)
    expect(result.current.inputTokens).toBe(100)
    expect(result.current.outputTokens).toBe(40)
    expect(result.current.maxTokens).toBeUndefined()
    expect(result.current.percentage).toBeUndefined()
    expect(result.current.isNearLimit).toBe(false)
    expect(result.current.modelDisplayName).toBe('GPT X')
  })

  describe('remote model context window', () => {
    // The listing is cached per provider and base URL for the session.
    let serverCount = 0
    const usage = (totalTokens: number) => [
      makeMessage({ metadata: { usage: { totalTokens } } }),
    ]

    beforeEach(() => {
      modelProviderState.selectedProvider = 'vllm'
      modelProviderState.provider = {
        provider: 'vllm',
        base_url: `http://vllm-${++serverCount}.test/v1`,
        settings: [],
      }
      modelProviderState.selectedModel = {
        id: 'qwen',
        name: 'Qwen',
        capabilities: [],
        settings: {},
      }
    })

    it('measures a remote run against the window its server reports', async () => {
      mockFetchModelContextWindows.mockResolvedValue({ qwen: 1000 })

      const { result } = renderHook(() => useTokensCount(usage(900)))

      await waitFor(() => expect(result.current.maxTokens).toBe(1000))
      expect(result.current.percentage).toBe(90)
      expect(result.current.isNearLimit).toBe(true)
    })

    it("prefers the model's own context window", () => {
      modelProviderState.selectedModel = {
        ...modelProviderState.selectedModel,
        context_window: 2000,
      }

      const { result } = renderHook(() => useTokensCount(usage(500)))

      expect(result.current.maxTokens).toBe(2000)
      expect(result.current.percentage).toBe(25)
      expect(mockFetchModelContextWindows).not.toHaveBeenCalled()
    })

    describe('compaction point', () => {
      const withAssistant = (parameters: Record<string, unknown>) =>
        act(() => {
          useThreads.setState({
            threads: {
              'thread-1': {
                id: 'thread-1',
                assistants: [{ id: 'helper', parameters }],
              },
            },
          } as unknown as Partial<ReturnType<typeof useThreads.getState>>)
        })

      it("follows the thread's assistant within the reported window", async () => {
        mockFetchModelContextWindows.mockResolvedValue({ qwen: 10_000 })
        withAssistant({ auto_compact: true })

        const { result } = renderHook(() => useTokensCount(usage(500)))

        await waitFor(() =>
          expect(result.current.compaction).toEqual({
            mode: 'compact',
            atTokens: 7_952,
            budgetTokens: 10_000,
          })
        )
      })

      it('is absent when the assistant leaves context alone', async () => {
        mockFetchModelContextWindows.mockResolvedValue({ qwen: 10_000 })
        withAssistant({})

        const { result } = renderHook(() => useTokensCount(usage(500)))

        await waitFor(() => expect(result.current.maxTokens).toBe(10_000))
        expect(result.current.compaction).toBeUndefined()
      })

      it("takes the surface's own policy over the assistant", async () => {
        mockFetchModelContextWindows.mockResolvedValue({ qwen: 10_000 })
        withAssistant({})

        const { result } = renderHook(() =>
          useTokensCount([], {
            threadId: 'thread-1',
            usage: { totalTokens: 500 },
            contextPolicy: AGENT_CONTEXT_POLICY,
          })
        )

        await waitFor(() =>
          expect(result.current.compaction?.atTokens).toBe(7_952)
        )
      })
    })

    it('shows usage alone when the server reports no window', async () => {
      const { result } = renderHook(() => useTokensCount(usage(500)))

      await waitFor(() =>
        expect(mockFetchModelContextWindows).toHaveBeenCalledTimes(1)
      )
      expect(result.current.maxTokens).toBeUndefined()
      expect(result.current.tokenCount).toBe(500)
    })
  })

  it('does not call llamacpp getModelProps for a remote provider', async () => {
    modelProviderState.selectedProvider = 'openai'
    const messages = [
      makeMessage({ metadata: { usage: { totalTokens: 10 } } }),
    ]
    renderHook(() => useTokensCount(messages))
    await Promise.resolve()
    expect(mockGetModelProps).not.toHaveBeenCalled()
  })

  it('treats mlx as local: uses getModelProps nCtx for a real percentage', async () => {
    modelProviderState.selectedProvider = 'mlx'
    modelProviderState.selectedModel = {
      id: 'mlx-model',
      name: 'MLX Model',
      capabilities: [],
      settings: {},
    }
    mockGetModelProps.mockResolvedValue({ nCtx: 8192, modelAlias: 'MLX Model' })
    const messages = [
      makeMessage({ metadata: { usage: { inputTokens: 3000, outputTokens: 1096, totalTokens: 4096 } } }),
    ]
    const { result } = renderHook(() => useTokensCount(messages))
    await waitFor(() => expect(result.current.modelProps).toBeDefined())
    expect(mockGetModelProps).toHaveBeenCalledWith('mlx-model')
    expect(result.current.tokenCount).toBe(4096)
    expect(result.current.maxTokens).toBe(8192)
    expect(result.current.percentage).toBeCloseTo(50, 5)
    expect(result.current.isNearLimit).toBe(false)
  })

  it('flags mlx near-limit when usage exceeds 85% of nCtx', async () => {
    modelProviderState.selectedProvider = 'mlx'
    modelProviderState.selectedModel = {
      id: 'mlx-model',
      name: 'MLX Model',
      capabilities: [],
      settings: {},
    }
    mockGetModelProps.mockResolvedValue({ nCtx: 1000 })
    const messages = [
      makeMessage({ metadata: { usage: { inputTokens: 800, outputTokens: 100, totalTokens: 900 } } }),
    ]
    const { result } = renderHook(() => useTokensCount(messages))
    await waitFor(() => expect(result.current.modelProps).toBeDefined())
    expect(result.current.isNearLimit).toBe(true)
  })

  it('reports zero tokens for a remote provider before any turn completes', async () => {
    modelProviderState.selectedProvider = 'anthropic'
    const messages = [makeMessage({ metadata: {} })]
    const { result } = renderHook(() => useTokensCount(messages))
    expect(result.current.tokenCount).toBe(0)
    expect(result.current.percentage).toBeUndefined()
  })

  // Cowork keeps its own turns, not ThreadMessages, so it reports usage
  // directly rather than synthesising messages to carry it.
  describe('direct usage source', () => {
    it('counts tokens for a remote provider with no messages at all', () => {
      modelProviderState.selectedProvider = 'anthropic'
      const { result } = renderHook(() =>
        useTokensCount([], {
          threadId: 'session-1',
          usage: { inputTokens: 900, outputTokens: 100, totalTokens: 1000 },
        })
      )
      expect(result.current.tokenCount).toBe(1000)
      expect(result.current.inputTokens).toBe(900)
    })

    it('measures a local run against the context window', async () => {
      modelProviderState.selectedProvider = 'llamacpp'
      const { result } = renderHook(() =>
        useTokensCount([], {
          threadId: 'session-1',
          usage: { inputTokens: 400, outputTokens: 100, totalTokens: 500 },
        })
      )
      await waitFor(() => expect(result.current.modelProps).toBeDefined())
      expect(result.current.tokenCount).toBe(500)
      expect(result.current.maxTokens).toBe(1000)
      expect(result.current.percentage).toBe(50)
    })

    // Otherwise a surface passing both would read a stale number off the
    // messages while its own is fresher.
    it('wins over usage found on the messages', () => {
      modelProviderState.selectedProvider = 'anthropic'
      const messages = [makeMessage({ metadata: { usage: { totalTokens: 7 } } })]
      const { result } = renderHook(() =>
        useTokensCount(messages, { usage: { totalTokens: 4242 } })
      )
      expect(result.current.tokenCount).toBe(4242)
    })

    // "Increase context" (Cowork's recovery chip, the model settings sheet's
    // form) writes the new size and reloads the router with it. The meter
    // divides by the launched window, so it has to refetch or it keeps
    // reporting the previous one for the rest of the session.
    it('refetches the launched window when the configured context size grows', async () => {
      modelProviderState.selectedModel = {
        id: 'model-1',
        name: 'Model One',
        capabilities: [],
        settings: { ctx_len: { controller_props: { value: 8192 } } },
      }
      mockGetModelProps.mockResolvedValue({ nCtx: 8192 })
      const { result, rerender } = renderHook(() =>
        useTokensCount([], {
          threadId: 'session-1',
          usage: { totalTokens: 500 },
        })
      )
      await waitFor(() => expect(result.current.maxTokens).toBe(8192))

      modelProviderState.selectedModel = {
        id: 'model-1',
        name: 'Model One',
        capabilities: [],
        settings: { ctx_len: { controller_props: { value: 16384 } } },
      }
      mockGetModelProps.mockResolvedValue({ nCtx: 16384 })
      rerender()

      await waitFor(() => expect(result.current.maxTokens).toBe(16384))
      expect(result.current.percentage).toBeCloseTo((500 / 16384) * 100, 3)
    })

    // Cowork mirrors loads onto useCoworkRun under the session id, so the
    // thread-keyed slots the hook reads itself never move for a session. The
    // surface has to be able to report its own mirror.
    it('refetches when the surface reports its own model load', async () => {
      mockGetModelProps.mockResolvedValue({ nCtx: 8192 })
      const { result, rerender } = renderHook(
        ({ loading }: { loading: boolean }) =>
          useTokensCount([], {
            threadId: 'session-1',
            usage: { totalTokens: 500 },
            loadingModel: loading,
          }),
        { initialProps: { loading: true } }
      )
      await waitFor(() => expect(result.current.maxTokens).toBe(8192))

      mockGetModelProps.mockResolvedValue({ nCtx: 16384 })
      rerender({ loading: false })

      await waitFor(() => expect(result.current.maxTokens).toBe(16384))
    })
  })

  it('context overflow still works when there are no live stats at all', async () => {
    const messages = [
      makeMessage({
        metadata: {
          contextError: 'Context length exceeded (1200 tokens) is greater than context size (1000 tokens)',
        },
      }),
    ]
    const { result } = renderHook(() => useTokensCount(messages))
    await waitFor(() => expect(result.current.modelProps).toBeDefined())
    expect(result.current.isOverflow).toBe(true)
    expect(result.current.tokenCount).toBe(1200)
    expect(result.current.maxTokens).toBe(1000)
  })

  describe('streamed estimate', () => {
    const streaming = { reasoningTokens: 300, outputTokens: 20 }
    const settled = [
      makeMessage({ metadata: { usage: { totalTokens: 400 } } }),
    ]
    const publish = () =>
      act(() => {
        useAppState
          .getState()
          .updateThreadStreamedTokens('thread-1', streaming)
      })

    it('rides apart from the settled count of a remote run', () => {
      modelProviderState.selectedProvider = 'vllm'
      modelProviderState.selectedModel = {
        id: 'qwen',
        name: 'Qwen',
        capabilities: [],
        settings: {},
        context_window: 1000,
      }
      publish()
      const { result } = renderHook(() => useTokensCount(settled))
      expect(result.current.tokenCount).toBe(400)
      expect(result.current.streamedTokens).toEqual(streaming)
    })

    it('reaches a surface that reports its own usage', () => {
      modelProviderState.selectedProvider = 'vllm'
      act(() => {
        useAppState
          .getState()
          .updateThreadStreamedTokens('session-1', streaming)
      })
      const { result } = renderHook(() =>
        useTokensCount([], {
          threadId: 'session-1',
          usage: { totalTokens: 400 },
        })
      )
      expect(result.current.tokenCount).toBe(400)
      expect(result.current.streamedTokens).toEqual(streaming)
    })

    it('rides on a local engine that streams no timings', async () => {
      modelProviderState.selectedProvider = 'mlx'
      publish()
      const { result } = renderHook(() => useTokensCount(settled))
      await waitFor(() => expect(result.current.modelProps).toBeDefined())
      expect(result.current.streamedTokens).toEqual(streaming)
    })

    it("gives way to the engine's own live count", async () => {
      publish()
      act(() => {
        useAppState.getState().updateThreadLiveTokenStats('thread-1', {
          promptTokens: 400,
          completionTokens: 320,
          tokensPerSecond: 30,
          promptPerSecond: 60,
        })
      })
      const { result } = renderHook(() => useTokensCount(settled))
      await waitFor(() => expect(result.current.modelProps).toBeDefined())
      expect(result.current.tokenCount).toBe(720)
      expect(result.current.streamedTokens).toBeUndefined()
    })

    it('is absent once the stream is released', () => {
      modelProviderState.selectedProvider = 'vllm'
      publish()
      const { result } = renderHook(() => useTokensCount(settled))
      act(() => {
        useAppState.getState().updateThreadStreamedTokens('thread-1', undefined)
      })
      expect(result.current.streamedTokens).toBeUndefined()
    })
  })
})
