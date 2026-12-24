import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { UIMessage } from '@ai-sdk/react'
import type * as ProviderCaps from '@/lib/providerCaps'
import type { StreamedTokenEstimate } from '@/lib/streamed-tokens'

// A remote provider reports usage only when the step finishes, so the context
// meter reads the transport's estimate of what the request has streamed until
// then. The transport publishes it per thread while the parts arrive and drops
// it when the stream is released, where the reported usage takes over.

type Part = { type: string; text?: string; delta?: string }
type StreamOptions = {
  messageMetadata?: (o: { part: Part }) => unknown
  onFinish?: (o: { responseMessage: UIMessage }) => void
}

const h = vi.hoisted(() => ({
  serviceHub: null as unknown,
  // The parts each request streams, in order.
  parts: [] as Part[],
  // The thread's estimate after each part, as the meter would read it.
  seen: [] as Array<StreamedTokenEstimate | undefined>,
}))

h.serviceHub = {
  mcp: () => ({ getTools: vi.fn(async () => []) }),
  rag: () => ({ getTools: async () => [] }),
}

const provider = { provider: 'vllm', models: [] }

vi.mock('@/hooks/useServiceHub', () => ({
  useServiceStore: { getState: () => ({ serviceHub: h.serviceHub }) },
  getServiceHub: () => h.serviceHub,
}))
vi.mock('@/hooks/useToolAvailable', () => ({
  useToolAvailable: {
    getState: () => ({
      getDisabledTools: () => [],
      getDefaultDisabledTools: () => [],
    }),
  },
}))
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: {
    getState: () => ({
      selectedProvider: 'vllm',
      selectedModel: { id: 'qwen', capabilities: [] },
      getProviderByName: () => provider,
    }),
  },
}))
vi.mock('@/hooks/useAssistant', () => ({
  useAssistant: { getState: () => ({ currentAssistant: null }) },
}))
vi.mock('@/hooks/useThreads', () => ({
  useThreads: { getState: () => ({ threads: {} }) },
}))
vi.mock('@/hooks/useAttachments', () => ({
  useAttachments: { getState: () => ({ enabled: false }) },
}))
vi.mock('@/hooks/useMCPServers', () => ({
  useMCPServers: { getState: () => ({ settings: {} }) },
}))
vi.mock('@janhq/tauri-plugin-llamacpp-api', () => ({
  getLoadedModels: vi.fn(async () => []),
  unloadLlamaModel: vi.fn(),
}))
vi.mock('@/lib/mcp-orchestrator', () => ({
  mcpOrchestrator: { getRelevantTools: vi.fn() },
}))
vi.mock('@/lib/mcp-router-model-filter', () => ({
  isRouterModelSelectable: () => false,
}))
vi.mock('@/lib/reasoningProviderOptions', () => ({
  buildReasoningProviderOptions: () => undefined,
}))
vi.mock('@/lib/providerCaps', async (importOriginal) => ({
  ...(await importOriginal<typeof ProviderCaps>()),
  isPredefinedRemoteProvider: () => false,
  getProviderApiType: () => 'openai',
}))
vi.mock('../model-factory', () => ({
  ModelFactory: { createModel: vi.fn(async () => ({ modelId: 'qwen' })) },
}))
vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  const { useAppState } = await import('@/hooks/useAppState')
  return {
    ...actual,
    // Like the SDK: every part goes through `messageMetadata` as it arrives,
    // and `onFinish` runs once the last one has.
    streamText: () => ({
      toUIMessageStream: (opts: StreamOptions) =>
        new ReadableStream({
          start(controller) {
            for (const part of h.parts) {
              opts.messageMetadata?.({ part })
              h.seen.push(
                useAppState.getState().streamedTokensByThread['thread-a']
              )
            }
            opts.onFinish?.({
              responseMessage: { id: 'a1', role: 'assistant', parts: [] },
            })
            controller.close()
          },
        }),
    }),
  }
})

import { CustomChatTransport } from '../custom-chat-transport'
import { useAppState } from '@/hooks/useAppState'

const user = (id: string, text: string): UIMessage =>
  ({ id, role: 'user', parts: [{ type: 'text', text }] }) as UIMessage

const send = (transport: CustomChatTransport) =>
  transport.sendMessages({
    chatId: 'thread-a',
    messages: [user('u1', 'think hard')],
    abortSignal: undefined,
    trigger: 'submit-message',
    messageId: undefined,
  })

async function drain(stream: ReadableStream): Promise<void> {
  const reader = stream.getReader()
  for (;;) {
    const { done } = await reader.read()
    if (done) break
  }
}

const streamed = () => useAppState.getState().streamedTokensByThread['thread-a']

describe('CustomChatTransport: streamed token estimate', () => {
  beforeEach(() => {
    h.parts = []
    h.seen = []
    useAppState.setState({ streamedTokensByThread: {} })
  })

  it('publishes what the request streams, reasoning apart from the reply', async () => {
    h.parts = [
      { type: 'start' },
      { type: 'reasoning-start' },
      { type: 'reasoning-delta', text: 'a'.repeat(700) },
      { type: 'reasoning-delta', text: 'a'.repeat(700) },
      { type: 'reasoning-end' },
      { type: 'text-start' },
      { type: 'text-delta', text: 'b'.repeat(35) },
      { type: 'tool-input-delta', delta: 'c'.repeat(35) },
    ]
    await drain(await send(new CustomChatTransport(undefined, 'thread-a')))

    expect(h.seen[2]).toEqual({ reasoningTokens: 200, outputTokens: 0 })
    expect(h.seen[3]).toEqual({ reasoningTokens: 400, outputTokens: 0 })
    expect(h.seen[7]).toEqual({ reasoningTokens: 400, outputTokens: 20 })
  })

  it('drops the estimate once the step finishes, for its usage to take over', async () => {
    h.parts = [{ type: 'reasoning-delta', text: 'a'.repeat(70) }]
    await drain(await send(new CustomChatTransport(undefined, 'thread-a')))

    expect(h.seen[0]).toEqual({ reasoningTokens: 20, outputTokens: 0 })
    expect(streamed()).toBeUndefined()
  })

  it('counts each request from zero', async () => {
    const transport = new CustomChatTransport(undefined, 'thread-a')
    h.parts = [{ type: 'reasoning-delta', text: 'a'.repeat(700) }]
    await drain(await send(transport))
    h.seen = []
    h.parts = [{ type: 'text-delta', text: 'b'.repeat(35) }]
    await drain(await send(transport))

    expect(h.seen[0]).toEqual({ reasoningTokens: 0, outputTokens: 10 })
  })

  it('clears an estimate a stream left behind when the next one starts', async () => {
    useAppState.setState({
      streamedTokensByThread: {
        'thread-a': { reasoningTokens: 999, outputTokens: 0 },
      },
    })
    h.parts = [{ type: 'start' }]
    await drain(await send(new CustomChatTransport(undefined, 'thread-a')))

    expect(h.seen[0]).toBeUndefined()
  })
})
