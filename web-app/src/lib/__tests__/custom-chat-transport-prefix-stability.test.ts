import { describe, expect, it, vi, beforeEach, afterAll } from 'vitest'
import type { UIMessage } from '@ai-sdk/react'
import type * as ProviderCaps from '@/lib/providerCaps'

// Capture every streamText({...}) call so we can compare the prompt prefix
// (system + tools + prior model messages) across consecutive turns.
const streamTextCalls: Array<Record<string, unknown>> = []
// What each request stamps on its reply's start part.
const startMetadata: unknown[] = []

const h = vi.hoisted(() => ({
  disabledTools: [] as string[],
  servers: ['srv'] as string[],
  getRelevantTools: vi.fn(),
  getModelProps: vi.fn(),
  assistantParameters: null as Record<string, unknown> | null,
  providerId: 'openai',
  serviceHub: null as unknown,
  predefinedRemote: false,
  // Input tokens each request's first step reports, when set.
  stepInputTokens: undefined as number | undefined,
}))

const mcpService = {
  getTools: vi.fn(async () => []),
  getToolsForServers: vi.fn(async () => []),
  getServerSummaries: vi.fn(async () =>
    h.servers.map((name) => ({ name, capabilities: [], description: '' }))
  ),
}

const providersService = {
  fetchModelContextWindows: vi.fn(async () => ({}) as Record<string, number>),
}

h.serviceHub = {
  mcp: () => mcpService,
  rag: () => ({ getTools: async () => [] }),
  providers: () => providersService,
}

vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return {
    ...actual,
    streamText: (args: Record<string, unknown>) => {
      streamTextCalls.push(args)
      return {
        toUIMessageStream: (opts?: {
          messageMetadata?: (o: {
            part: { type: string; usage?: { inputTokens?: number } }
          }) => unknown
        }) => {
          startMetadata.push(
            opts?.messageMetadata?.({ part: { type: 'start' } })
          )
          if (h.stepInputTokens !== undefined) {
            opts?.messageMetadata?.({
              part: {
                type: 'finish-step',
                usage: { inputTokens: h.stepInputTokens },
              },
            })
          }
          return new ReadableStream({
            start(controller) {
              controller.close()
            },
          })
        },
      }
    },
  }
})

const provider = {
  provider: 'openai',
  active: true,
  api_key: 'k',
  base_url: undefined as string | undefined,
  models: [{ id: 'gpt', capabilities: ['tools'] }],
  settings: [] as Array<{ key: string; controller_props: { value: boolean } }>,
}
const selectedModel = {
  id: 'gpt',
  capabilities: ['tools'],
  context_window: undefined as number | undefined,
}

vi.mock('@/hooks/useServiceHub', () => ({
  useServiceStore: { getState: () => ({ serviceHub: h.serviceHub }) },
}))
vi.mock('@/hooks/useToolAvailable', () => ({
  useToolAvailable: {
    getState: () => ({ getDisabledTools: () => h.disabledTools }),
  },
}))
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: {
    getState: () => ({
      selectedModel,
      selectedProvider: h.providerId,
      getProviderByName: () => provider,
    }),
  },
}))
vi.mock('@/hooks/useAssistant', () => ({
  useAssistant: {
    getState: () => ({
      currentAssistant: h.assistantParameters
        ? { parameters: h.assistantParameters }
        : null,
    }),
  },
}))
vi.mock('@/hooks/useThreads', () => ({
  useThreads: { getState: () => ({ threads: {} }) },
}))
vi.mock('@/hooks/useAttachments', () => ({
  useAttachments: { getState: () => ({ enabled: false }) },
}))
vi.mock('@/hooks/useMCPServers', () => ({
  useMCPServers: {
    getState: () => ({ settings: { enableSmartToolRouting: true } }),
  },
}))
// Every getState() setter is a no-op; unknown reads (currentStreamThreadId)
// resolve to undefined. No extension contributes tools.
vi.mock('@/hooks/useAppState', () => ({
  useAppState: {
    getState: () =>
      new Proxy(
        {},
        {
          get: (_target, key) =>
            key === 'extensionTools' ? [] : () => undefined,
        }
      ),
  },
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }))
vi.mock('@janhq/tauri-plugin-llamacpp-api', () => ({
  getLoadedModels: vi.fn(async () => ['llama-local']),
  unloadLlamaModel: vi.fn(),
}))
vi.mock('@/lib/llamacppRouterProps', () => ({
  getLlamacppExtension: () => ({ getModelProps: h.getModelProps }),
}))
vi.mock('@/lib/mcp-orchestrator', () => ({
  mcpOrchestrator: { getRelevantTools: h.getRelevantTools },
}))
vi.mock('@/lib/mcp-router-model-filter', () => ({
  isRouterModelSelectable: () => false,
}))
vi.mock('@/lib/reasoningProviderOptions', () => ({
  buildReasoningProviderOptions: () => undefined,
}))
vi.mock('@/lib/providerCaps', async (importOriginal) => ({
  ...(await importOriginal<typeof ProviderCaps>()),
  isPredefinedRemoteProvider: () => h.predefinedRemote,
  getProviderApiType: () => 'openai',
}))
vi.mock('../model-factory', () => ({
  ModelFactory: { createModel: vi.fn(async () => ({ modelId: 'gpt' })) },
}))

import { CustomChatTransport } from '../custom-chat-transport'
import { CoworkChatTransport } from '../coworkTransport'
import { ModelFactory } from '../model-factory'
import { OUT_OF_CONTEXT_SIZE } from '@/utils/error'

const user = (id: string, text: string): UIMessage =>
  ({ id, role: 'user', parts: [{ type: 'text', text }] }) as UIMessage
const assistant = (id: string, text: string): UIMessage =>
  ({ id, role: 'assistant', parts: [{ type: 'text', text }] }) as UIMessage

async function drain(stream: ReadableStream): Promise<void> {
  const reader = stream.getReader()
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { done } = await reader.read()
    if (done) break
  }
}

const send = (transport: CustomChatTransport, messages: UIMessage[]) =>
  transport.sendMessages({
    chatId: 'thread-1',
    messages,
    abortSignal: undefined,
    trigger: 'submit-message',
    messageId: undefined,
  })

describe('CustomChatTransport prompt-prefix stability across turns', () => {
  beforeEach(() => {
    streamTextCalls.length = 0
    h.disabledTools = []
    h.servers = ['srv']
    h.providerId = 'openai'
    h.assistantParameters = null
    h.getModelProps.mockReset()
    provider.provider = 'openai'
    provider.settings = []
    selectedModel.id = 'gpt'
    selectedModel.capabilities = ['tools']
    h.getRelevantTools.mockReset()
    h.getRelevantTools.mockResolvedValue([
      { name: 'tool_a', description: 'a', inputSchema: {}, server: 'srv' },
    ])
  })

  it('sends a byte-identical prefix (system + tools + prior turns) on the next turn', async () => {
    const transport = new CustomChatTransport('you are jan', 'thread-1')

    const turn1 = [user('u1', 'hello')]
    await drain(await send(transport, turn1))

    // A new turn: prior turn + assistant reply + new user question.
    const turn2 = [
      ...turn1,
      assistant('a1', 'hi there'),
      user('u2', 'again'),
    ]
    await drain(await send(transport, turn2))

    expect(streamTextCalls).toHaveLength(2)
    const [first, second] = streamTextCalls

    // System prompt is byte-identical.
    expect(JSON.stringify(second.system)).toBe(JSON.stringify(first.system))

    // Tool set is byte-identical (frozen for the thread's lifetime).
    expect(JSON.stringify(Object.keys(second.tools as object))).toBe(
      JSON.stringify(Object.keys(first.tools as object))
    )

    // The prior turn's model messages are re-serialized byte-for-byte, so the
    // second request's message array starts with turn 1's exact prefix.
    const firstMessages = first.messages as unknown[]
    const secondMessages = second.messages as unknown[]
    expect(secondMessages.length).toBeGreaterThan(firstMessages.length)
    expect(
      JSON.stringify(secondMessages.slice(0, firstMessages.length))
    ).toBe(JSON.stringify(firstMessages))
  })

  it('trims history to the loaded llama.cpp context window before streaming', async () => {
    h.providerId = 'llamacpp'
    h.getModelProps.mockResolvedValue({ nCtx: 4096 })
    provider.provider = 'llamacpp'
    provider.settings = [
      { key: 'ctx_shift', controller_props: { value: true } },
    ]
    selectedModel.id = 'llama-local'

    const transport = new CustomChatTransport('you are jan', 'thread-1')
    await drain(
      await send(transport, [
        user('u1', `old-user ${'context '.repeat(1_200)}`),
        assistant('a1', `old-assistant ${'context '.repeat(1_200)}`),
        user('u2', `latest-user ${'context '.repeat(1_200)}`),
      ])
    )

    const requestMessages = streamTextCalls[0].messages as unknown[]
    const serialized = JSON.stringify(requestMessages)
    expect(h.getModelProps).toHaveBeenCalledWith('llama-local')
    expect(requestMessages).toHaveLength(1)
    expect(serialized).not.toContain('old-user')
    expect(serialized).toContain('latest-user')
  })

  it('keeps the prefix stable when the third turn extends the second', async () => {
    const transport = new CustomChatTransport('you are jan', 'thread-1')

    const turn2 = [
      user('u1', 'hello'),
      assistant('a1', 'hi there'),
      user('u2', 'again'),
    ]
    await drain(await send(transport, turn2))

    const turn3 = [...turn2, assistant('a2', 'sure'), user('u3', 'more')]
    await drain(await send(transport, turn3))

    expect(streamTextCalls).toHaveLength(2)
    const [second, third] = streamTextCalls
    const secondMessages = second.messages as unknown[]
    const thirdMessages = third.messages as unknown[]
    expect(
      JSON.stringify(thirdMessages.slice(0, secondMessages.length))
    ).toBe(JSON.stringify(secondMessages))
  })

  it('keeps the configured limit when llama.cpp context shift is disabled', async () => {
    h.providerId = 'llamacpp'
    h.getModelProps.mockResolvedValue({ nCtx: 4096 })
    h.assistantParameters = {
      max_context_tokens: 12_000,
      max_output_tokens: 2048,
    }
    provider.provider = 'llamacpp'
    selectedModel.id = 'llama-local'

    const transport = new CustomChatTransport('you are jan', 'thread-1')
    await drain(
      await send(transport, [
        user('u1', `first-user ${'context '.repeat(1_200)}`),
        assistant('a1', `first-assistant ${'context '.repeat(1_200)}`),
        user('u2', `latest-user ${'context '.repeat(1_200)}`),
      ])
    )

    const requestMessages = streamTextCalls[0].messages as unknown[]
    expect(h.getModelProps).not.toHaveBeenCalled()
    expect(requestMessages).toHaveLength(3)
  })

  describe('remote model context window', () => {
    // The transport caches each provider's listing for the session, so every
    // test reaches its provider at its own base URL.
    let serverCount = 0
    const longHistory = [
      user('u1', `old-user ${'context '.repeat(1_200)}`),
      assistant('a1', `old-assistant ${'context '.repeat(1_200)}`),
      user('u2', `latest-user ${'context '.repeat(1_200)}`),
    ]

    beforeEach(() => {
      provider.base_url = `http://vllm-${++serverCount}.test/v1`
      selectedModel.context_window = undefined
      h.stepInputTokens = undefined
      providersService.fetchModelContextWindows.mockReset()
      providersService.fetchModelContextWindows.mockResolvedValue({})
    })

    it('clamps the assistant limit to the window the provider reports', async () => {
      providersService.fetchModelContextWindows.mockResolvedValue({ gpt: 4096 })
      h.assistantParameters = {
        max_context_tokens: 200_000,
        max_output_tokens: 2048,
      }

      const transport = new CustomChatTransport('you are jan', 'thread-1')
      await drain(await send(transport, longHistory))

      const requestMessages = streamTextCalls[0].messages as unknown[]
      expect(requestMessages).toHaveLength(1)
      expect(JSON.stringify(requestMessages)).toContain('latest-user')
    })

    it("prefers the model's own context window over the listing", async () => {
      providersService.fetchModelContextWindows.mockResolvedValue({
        gpt: 200_000,
      })
      selectedModel.context_window = 4096
      h.assistantParameters = { max_context_tokens: 200_000 }

      const transport = new CustomChatTransport('you are jan', 'thread-1')
      await drain(await send(transport, longHistory))

      expect(providersService.fetchModelContextWindows).not.toHaveBeenCalled()
      expect(streamTextCalls[0].messages as unknown[]).toHaveLength(1)
    })

    it('keeps the reserve the assistant sets free of history', async () => {
      providersService.fetchModelContextWindows.mockResolvedValue({
        gpt: 12_000,
      })
      h.assistantParameters = {
        max_context_tokens: 12_000,
        compaction_reserve_tokens: 6_000,
      }

      const transport = new CustomChatTransport('you are jan', 'thread-1')
      await drain(await send(transport, longHistory))

      // Each message is ~2.7K tokens: the 6K left beside the reserve holds
      // the latest two, where the default 20% reserve would hold all three.
      const requestMessages = streamTextCalls[0].messages as unknown[]
      expect(requestMessages).toHaveLength(2)
      expect(JSON.stringify(requestMessages)).not.toContain('old-user')
    })

    it('reads the listing once per provider for the session', async () => {
      providersService.fetchModelContextWindows.mockResolvedValue({ gpt: 4096 })
      h.assistantParameters = { max_context_tokens: 200_000 }

      const transport = new CustomChatTransport('you are jan', 'thread-1')
      await drain(await send(transport, longHistory))
      await drain(await send(transport, longHistory))

      expect(providersService.fetchModelContextWindows).toHaveBeenCalledTimes(1)
    })

    it('learns the window from an overflow and retries within it', async () => {
      providersService.fetchModelContextWindows.mockResolvedValue({
        gpt: 200_000,
      })
      h.assistantParameters = { max_context_tokens: 200_000 }
      const overflow =
        "This model's maximum context length is 4096 tokens. Please reduce the length of the messages."

      const transport = new CustomChatTransport('you are jan', 'thread-1')
      await drain(await send(transport, longHistory))
      expect(streamTextCalls[0].messages as unknown[]).toHaveLength(3)

      expect(transport.learnFromContextOverflow(overflow)).toBe(true)
      await drain(await send(transport, longHistory))
      expect(streamTextCalls[1].messages as unknown[]).toHaveLength(1)

      // Already within that window: the same overflow again is not retried.
      expect(transport.learnFromContextOverflow(overflow)).toBe(false)
    })

    it('learns how far the estimate undercounts from an overflow', async () => {
      providersService.fetchModelContextWindows.mockResolvedValue({
        gpt: 12_000,
      })
      h.assistantParameters = { max_context_tokens: 12_000 }
      // Three ~2.7K-token messages the server counted as twice that.
      const overflow =
        "This model's maximum context length is 12000 tokens. However, your request has 16600 input tokens."

      const transport = new CustomChatTransport('you are jan', 'thread-1')
      await drain(await send(transport, longHistory))
      expect(streamTextCalls[0].messages as unknown[]).toHaveLength(3)

      expect(transport.learnFromContextOverflow(overflow)).toBe(true)
      await drain(await send(transport, longHistory))
      expect(
        (streamTextCalls[1].messages as unknown[]).length
      ).toBeLessThan(3)
    })

    // Tool results are sized from the window: a share of a small assistant
    // budget is too short to use, and the model keeps fetching the rest.
    it('gives the tool loop the model window, not the assistant budget', async () => {
      providersService.fetchModelContextWindows.mockResolvedValue({
        gpt: 131_072,
      })
      h.assistantParameters = { max_context_tokens: 8_000 }

      const transport = new CustomChatTransport('you are jan', 'thread-1')
      await drain(await send(transport, longHistory))

      expect(transport.getModelWindowTokens()).toBe(131_072)
    })

    it('does not retry an overflow of a chat that leaves context alone', async () => {
      const transport = new CustomChatTransport('you are jan', 'thread-1')
      await drain(await send(transport, longHistory))
      expect(
        transport.learnFromContextOverflow(
          "This model's maximum context length is 4096 tokens."
        )
      ).toBe(false)
    })

    it('budgets by the usage the provider reported for the last turn', async () => {
      providersService.fetchModelContextWindows.mockResolvedValue({
        gpt: 12_000,
      })
      h.assistantParameters = { max_context_tokens: 12_000 }
      const billedTwice = [
        longHistory[0],
        {
          ...longHistory[1],
          metadata: { usage: { totalTokens: 11_000 } },
        } as UIMessage,
        longHistory[2],
      ]

      const transport = new CustomChatTransport('you are jan', 'thread-1')
      await drain(await send(transport, billedTwice))

      // By estimate all three fit; billed at twice that, they do not.
      expect(
        (streamTextCalls[0].messages as unknown[]).length
      ).toBeLessThan(3)
      expect(JSON.stringify(streamTextCalls[0].messages)).toContain(
        'latest-user'
      )
    })

    // Within an agentic turn no reply has stored usage yet, and each step
    // adds tool results the estimate may undercount.
    it('budgets by the input tokens the last request was billed', async () => {
      providersService.fetchModelContextWindows.mockResolvedValue({
        gpt: 12_000,
      })
      h.assistantParameters = { max_context_tokens: 12_000 }
      // The three ~2.7K-token messages billed as twice that.
      h.stepInputTokens = 16_600

      const transport = new CustomChatTransport('you are jan', 'thread-1')
      await drain(await send(transport, longHistory))
      expect(streamTextCalls[0].messages as unknown[]).toHaveLength(3)

      await drain(await send(transport, longHistory))
      expect(
        (streamTextCalls[1].messages as unknown[]).length
      ).toBeLessThan(3)
      expect(JSON.stringify(streamTextCalls[1].messages)).toContain(
        'latest-user'
      )
    })

    // A Continue replays the stopped reply after the history: a thinking
    // model that reasoned until the window was full cannot have its reasoning
    // sent back beside the prompt it answered.
    describe('continuation prefill', () => {
      const lastContent = (call: Record<string, unknown>) => {
        const messages = call.messages as Array<{
          role: string
          content: unknown
        }>
        return messages[messages.length - 1].content
      }

      beforeEach(() => {
        providersService.fetchModelContextWindows.mockResolvedValue({
          gpt: 12_000,
        })
        h.assistantParameters = { max_context_tokens: 12_000 }
      })

      it('trims older history to make room for the prefill', async () => {
        const transport = new CustomChatTransport('you are jan', 'thread-1')
        transport.setContinueFromContent({ text: 'more '.repeat(1_000) })
        await drain(await send(transport, longHistory))

        // The three messages fit alone; beside the prefill the oldest goes.
        const requestMessages = streamTextCalls[0].messages as unknown[]
        expect(requestMessages).toHaveLength(3)
        expect(JSON.stringify(requestMessages)).not.toContain('old-user')
        expect(lastContent(streamTextCalls[0])).toEqual([
          { type: 'text', text: 'more '.repeat(1_000) },
        ])
      })

      it('drops the reasoning when only the text fits', async () => {
        const transport = new CustomChatTransport('you are jan', 'thread-1')
        transport.setContinueFromContent({
          reasoning: 'thinking '.repeat(5_000),
          text: 'Roses are red,',
        })
        await drain(await send(transport, longHistory))

        expect(lastContent(streamTextCalls[0])).toEqual([
          { type: 'text', text: 'Roses are red,' },
        ])
      })

      it('sends nothing when even the text cannot fit', async () => {
        const transport = new CustomChatTransport('you are jan', 'thread-1')
        transport.setContinueFromContent({ text: 'x'.repeat(40_000) })

        await expect(send(transport, longHistory)).rejects.toThrow(
          OUT_OF_CONTEXT_SIZE
        )
        expect(streamTextCalls).toHaveLength(0)
      })
    })

    // The window tells a reply that filled it apart from the output cap, and
    // fits a Continue, whether or not the assistant manages its context.
    it('reads the window once for a chat that leaves context alone, and trims nothing', async () => {
      providersService.fetchModelContextWindows.mockResolvedValue({ gpt: 4096 })

      const transport = new CustomChatTransport('you are jan', 'thread-1')
      await drain(await send(transport, longHistory))
      await drain(await send(transport, longHistory))

      expect(providersService.fetchModelContextWindows).toHaveBeenCalledTimes(1)
      expect(transport.getServerWindowTokens()).toBe(4096)
      // Tool results keep the user's cap alone, as before.
      expect(transport.getModelWindowTokens()).toBeUndefined()
      expect(streamTextCalls[0].messages as unknown[]).toHaveLength(3)
      expect(streamTextCalls[1].messages as unknown[]).toHaveLength(3)
    })

    describe('continuation prefill of a chat that leaves context alone', () => {
      const shortHistory = [
        user('u1', 'write a poem'),
        assistant('a1', 'here goes'),
        user('u2', 'continue'),
      ]
      const lastContent = (call: Record<string, unknown>) => {
        const messages = call.messages as Array<{ content: unknown }>
        return messages[messages.length - 1].content
      }

      beforeEach(() => {
        providersService.fetchModelContextWindows.mockResolvedValue({
          gpt: 4096,
        })
        h.assistantParameters = { max_output_tokens: 2048 }
      })

      it('sends the whole partial when it fits beside the history', async () => {
        const transport = new CustomChatTransport('you are jan', 'thread-1')
        transport.setContinueFromContent({
          reasoning: 'let me think',
          text: 'Roses are red,',
        })
        await drain(await send(transport, shortHistory))

        expect(lastContent(streamTextCalls[0])).toEqual([
          { type: 'reasoning', text: 'let me think' },
          { type: 'text', text: 'Roses are red,' },
        ])
      })

      it('drops the reasoning, keeping the whole history, when only the text fits', async () => {
        const transport = new CustomChatTransport('you are jan', 'thread-1')
        transport.setContinueFromContent({
          reasoning: 'thinking '.repeat(1_000),
          text: 'Roses are red,',
        })
        await drain(await send(transport, shortHistory))

        expect(streamTextCalls[0].messages as unknown[]).toHaveLength(4)
        expect(lastContent(streamTextCalls[0])).toEqual([
          { type: 'text', text: 'Roses are red,' },
        ])
      })

      it('sends nothing rather than trim the history to fit the prefill', async () => {
        const transport = new CustomChatTransport('you are jan', 'thread-1')
        transport.setContinueFromContent({ text: 'Roses are red,' })

        await expect(send(transport, longHistory)).rejects.toThrow(
          OUT_OF_CONTEXT_SIZE
        )
        expect(streamTextCalls).toHaveLength(0)
      })
    })
  })
})

describe('CustomChatTransport assistant completion (continuation prefill)', () => {
  beforeEach(() => {
    streamTextCalls.length = 0
    h.disabledTools = []
    h.servers = ['srv']
    h.providerId = 'openai'
    h.assistantParameters = null
    h.getModelProps.mockReset()
    provider.provider = 'openai'
    provider.settings = []
    selectedModel.id = 'gpt'
    selectedModel.capabilities = ['tools']
    h.getRelevantTools.mockReset()
    h.getRelevantTools.mockResolvedValue([
      { name: 'tool_a', description: 'a', inputSchema: {}, server: 'srv' },
    ])
  })

  const history: UIMessage[] = [
    user('u1', 'write a poem'),
    assistant('a1', 'here goes'),
    user('u2', 'continue'),
  ]

  it('appends the partial content as a trailing assistant prefill message', async () => {
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    transport.setContinueFromContent('Roses are red,')
    await drain(await send(transport, history))

    expect(streamTextCalls).toHaveLength(1)
    const messages = streamTextCalls[0].messages as Array<{
      role: string
      content: unknown
    }>
    const last = messages[messages.length - 1]
    expect(last.role).toBe('assistant')
    expect(last.content).toEqual([{ type: 'text', text: 'Roses are red,' }])
  })

  it('prefills reasoning so a turn stopped mid-thinking resumes inside <think>', async () => {
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    transport.setContinueFromContent({ reasoning: 'let me think', text: '' })
    await drain(await send(transport, history))

    const messages = streamTextCalls[0].messages as Array<{
      role: string
      content: unknown
    }>
    const last = messages[messages.length - 1]
    expect(last.role).toBe('assistant')
    expect(last.content).toEqual([{ type: 'reasoning', text: 'let me think' }])
  })

  it('leaves the cached prefix byte-identical (prefill only appends)', async () => {
    const transport = new CustomChatTransport('you are jan', 'thread-1')

    // Normal send seeds the cache prefix.
    await drain(await send(transport, history))
    // Continuation send of the same history appends the prefill.
    transport.setContinueFromContent('Roses are red,')
    await drain(await send(transport, history))

    expect(streamTextCalls).toHaveLength(2)
    const [normal, cont] = streamTextCalls
    const normalMessages = normal.messages as unknown[]
    const contMessages = cont.messages as unknown[]

    // The prefill adds exactly one trailing message; everything before it is
    // re-serialized byte-for-byte, so llama.cpp reuses the KV cache.
    expect(contMessages).toHaveLength(normalMessages.length + 1)
    expect(JSON.stringify(contMessages.slice(0, normalMessages.length))).toBe(
      JSON.stringify(normalMessages)
    )
  })

  // The continued reply replaces the stopped one, so it has to keep that
  // reply's author even when it now runs on a built-in model.
  it('stamps the continued reply with the partial reply author', async () => {
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    startMetadata.length = 0
    transport.setContinueFromContent({
      text: 'Roses are red,',
      extensionAuthor: 'acme.provider',
    })
    await drain(await send(transport, history))
    await drain(await send(transport, history))
    expect(startMetadata).toEqual([
      { extensionAuthor: 'acme.provider' },
      undefined,
    ])
  })

  it('consumes the prefill once (next send appends nothing)', async () => {
    const transport = new CustomChatTransport('you are jan', 'thread-1')

    transport.setContinueFromContent('Roses are red,')
    await drain(await send(transport, history))
    // A second send without re-setting must not re-append the prefill.
    await drain(await send(transport, history))

    expect(streamTextCalls).toHaveLength(2)
    const [withPrefill, without] = streamTextCalls
    const withMessages = withPrefill.messages as unknown[]
    const withoutMessages = without.messages as unknown[]
    expect(withMessages).toHaveLength(withoutMessages.length + 1)
    const last = (withoutMessages[withoutMessages.length - 1] as {
      role: string
    }).role
    expect(last).toBe('user')
  })
})

// Anthropic falls back to the model's maximum max_tokens when no cap reaches
// the SDK, and counts it against the context window (janhq/jan#9227).
describe('CustomChatTransport output-token cap', () => {
  beforeEach(() => {
    streamTextCalls.length = 0
    h.providerId = 'anthropic'
    h.predefinedRemote = true
    provider.provider = 'anthropic'
    provider.settings = []
    selectedModel.id = 'gpt'
    h.getRelevantTools.mockReset()
    h.getRelevantTools.mockResolvedValue([])
  })

  it('passes the assistant cap to streamText as maxOutputTokens for a predefined remote provider', async () => {
    h.assistantParameters = { max_output_tokens: '4096' }
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    await drain(await send(transport, [user('u1', 'hello')]))

    expect(streamTextCalls[0].maxOutputTokens).toBe(4096)
    expect(streamTextCalls[0]).not.toHaveProperty('maxTokens')
  })

  it('omits maxOutputTokens when the cap is 0 ("no cap") so the SDK does not reject it', async () => {
    h.assistantParameters = { max_output_tokens: 0 }
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    await drain(await send(transport, [user('u1', 'hello')]))

    expect(streamTextCalls[0]).not.toHaveProperty('maxOutputTokens')
  })

  afterAll(() => {
    h.predefinedRemote = false
  })
})

it('keeps a Cowork run on its chosen model when the viewed model changes between steps', async () => {
  provider.provider = 'openai'
  h.providerId = 'openai'
  selectedModel.id = 'gpt'
  const transport = new CoworkChatTransport('session-a', {
    model: { provider: 'openai', id: 'gpt' },
    workspacePath: null,
    readOnlyFolder: null,
    planMode: false,
    webSearch: false,
    allowSubagents: false,
    subagentNames: [],
  })
  vi.mocked(ModelFactory.createModel).mockClear()
  await drain(await send(transport, [user('first', 'First step')]))
  selectedModel.id = 'other-session-model'
  await drain(await send(transport, [user('next', 'Next step')]))
  expect(vi.mocked(ModelFactory.createModel).mock.calls.map(([id]) => id)).toEqual(['gpt', 'gpt'])
})

// The filesystem server's `read_media_file` result, stored as its MCP content
// array. Sent as-is, the SDK stringifies it and the model gets the base64 as
// text; the transport must turn it into a tool image first.
const mcpImageTurn = (): UIMessage[] => [
  user('u1', 'look at the frame'),
  {
    id: 'a1',
    role: 'assistant',
    parts: [
      {
        type: 'tool-read_media_file',
        toolCallId: 'c1',
        state: 'output-available',
        input: { path: '/frames/a.png' },
        output: [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }],
      },
    ],
  } as unknown as UIMessage,
]

// OpenAI-compatible providers get a sentinel, which the request fetch decodes
// into an `image_url` part on the `role: tool` message.
it('sends an MCP image result to an OpenAI-compatible provider as a sentinel', async () => {
  streamTextCalls.length = 0
  provider.provider = 'groq'
  h.providerId = 'groq'
  selectedModel.id = 'gpt'
  selectedModel.capabilities = ['tools', 'vision']
  const transport = new CustomChatTransport('you are jan', 'thread-1')
  await drain(await send(transport, mcpImageTurn()))
  const sent = JSON.stringify(streamTextCalls[0].messages)
  expect(sent).toMatch(
    /__JAN_TOOL_IMAGE__[0-9a-f]{32}:data:image\/png;base64,iVBORw0KGgo=/
  )
  expect(sent).not.toContain('mimeType')
})

// Anthropic, Gemini and OpenAI Responses build their own request, so the
// image must reach the SDK as structured tool output.
it.each(['anthropic', 'google', 'openai'])(
  'sends an MCP image result to %s as an image-data tool output',
  async (name) => {
    streamTextCalls.length = 0
    provider.provider = name
    h.providerId = name
    selectedModel.id = 'gpt'
    selectedModel.capabilities = ['tools', 'vision']
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    await drain(await send(transport, mcpImageTurn()))
    const sent = JSON.stringify(streamTextCalls[0].messages)
    expect(sent).toContain(
      '"type":"image-data","mediaType":"image/png","data":"iVBORw0KGgo="'
    )
    expect(sent).not.toContain('__JAN_TOOL_IMAGE__')
  }
)
