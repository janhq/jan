import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { UIMessage } from 'ai'

// #9222: a user who turns the chat shell off must get neither the tool nor the
// prompt paragraph that describes it.
const h = vi.hoisted(() => ({
  shellEnabled: true,
  globalBypass: false,
  chatBypass: {} as Record<string, boolean | null>,
  getProject: vi.fn(),
  schemas: vi.fn(),
  fetch: vi.fn<typeof fetch>(),
  capabilities: ['tools'],
  threads: {} as Record<string, unknown>,
}))

vi.mock('@/hooks/useChatShell', () => ({
  useChatShell: { getState: () => ({ shellEnabled: h.shellEnabled }) },
}))
vi.mock('@/hooks/useCoworkConfig', () => ({
  useCoworkConfig: {
    getState: () => ({
      dangerBypassSandbox: h.globalBypass,
      chatBypassSandbox: h.chatBypass,
    }),
  },
}))
vi.mock('@/lib/agentTools', () => ({
  CHAT_AGENT_TOOL_NAMES: new Set(['shell']),
  getAgentToolSchemas: h.schemas,
  memoryDigestNow: () => '',
  refreshMemoryDigest: async () => '',
}))
vi.mock('@/hooks/useServiceHub', () => ({
  useServiceStore: {
    getState: () => ({
      serviceHub: {
        mcp: () => ({ getTools: async () => [] }),
        rag: () => ({ getTools: async () => [] }),
        projects: () => ({ getProjectById: h.getProject }),
        models: () => ({ startModel: async () => {} }),
      },
    }),
  },
}))
vi.mock('@/hooks/useToolAvailable', () => ({
  useToolAvailable: { getState: () => ({ getDisabledTools: () => [] }) },
}))
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: {
    getState: () => ({
      selectedModel: { id: 'Jan-v3.5-4B-Q4_K_XL', capabilities: h.capabilities },
      selectedProvider: 'llamacpp',
      getProviderByName: () => ({ provider: 'llamacpp', models: [] }),
    }),
  },
}))
vi.mock('@/hooks/useAssistant', () => ({
  useAssistant: { getState: () => ({ currentAssistant: null }) },
}))
vi.mock('@/hooks/useThreads', () => ({
  useThreads: { getState: () => ({ threads: h.threads }) },
}))
vi.mock('@/hooks/useAttachments', () => ({
  useAttachments: { getState: () => ({ enabled: false }) },
}))
vi.mock('@/hooks/useMCPServers', () => ({
  useMCPServers: {
    getState: () => ({ settings: { enableSmartToolRouting: false } }),
  },
}))
vi.mock('@/hooks/useWebSearchConfig', () => ({
  useWebSearchConfig: { getState: () => ({ webSearchEnabled: false }) },
}))
vi.mock('@/lib/mcp-orchestrator', () => ({
  mcpOrchestrator: { getRelevantTools: vi.fn() },
}))
vi.mock('@/lib/mcp-router-model-filter', () => ({
  isRouterModelSelectable: () => false,
}))
vi.mock('@/lib/extensions/host', () => ({
  getExtensionHost: () => ({ services: new Map() }),
}))
vi.mock('@janhq/tauri-plugin-llamacpp-api', () => ({
  getLoadedModels: async () => ['Jan-v3.5-4B-Q4_K_XL'],
  findSessionByModel: async () => ({ port: 12345, api_key: 'fixture' }),
}))
vi.mock('../loopback-fetch', () => ({ loopbackFetch: h.fetch }))

import { CustomChatTransport } from '../custom-chat-transport'
import { TEMPORARY_CHAT_ID } from '@/constants/chat'

const request = 'whats in my downloads folder'
const message = (id: string, role: 'user' | 'assistant', text: string): UIMessage =>
  ({ id, role, parts: [{ type: 'text', text }] })

async function send(
  transport: CustomChatTransport,
  messages = [message('user', 'user', request)]
) {
  const stream = await transport.sendMessages({
    chatId: 'thread-1',
    messages,
    trigger: 'submit-message',
    messageId: undefined,
    abortSignal: undefined,
  })
  const reader = stream.getReader()
  let chunk = await reader.read()
  while (!chunk.done) {
    if (chunk.value.type === 'error') throw new Error(chunk.value.errorText)
    chunk = await reader.read()
  }
  const [url, init] = h.fetch.mock.lastCall!
  expect(url).toBe('http://localhost:12345/v1/chat/completions')
  return JSON.parse(String(init?.body))
}

describe('chat shell switch (#9222)', () => {
  let transport: CustomChatTransport

  beforeEach(() => {
    h.shellEnabled = true
    h.globalBypass = false
    h.chatBypass = {}
    h.capabilities = ['tools']
    h.getProject.mockReset()
    h.threads = {}
    h.fetch.mockReset()
    h.fetch.mockImplementation(async () =>
      new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"Fixture"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } }
      )
    )
    h.schemas.mockReset()
    h.schemas.mockResolvedValue(
      ['shell', 'read', 'write', 'memory'].map((name) => ({
        type: 'function',
        function: {
          name,
          description: 'run',
          parameters: {
            type: 'object',
            properties: { command: { type: 'string' } },
          },
        },
      }))
    )
    transport = new CustomChatTransport('sys', 'thread-1')
  })

  it('offers the shell and describes it while the switch is on', async () => {
    const body = await send(transport)
    expect(body.tools).toMatchObject([
      { type: 'function', function: { name: 'shell' } },
    ])
    expect(body.tool_choice).toBe('auto')
    expect(body.messages[0].content).toContain('# Shell')
  })

  it('withholds the shell and its prompt text once the switch is off', async () => {
    h.shellEnabled = false
    const body = await send(transport)
    expect(body.tools).toBeUndefined()
    expect(body.messages[0].content).toBe('sys')
  })

  it('does not even ask the sandbox for schemas when the switch is off', async () => {
    h.shellEnabled = false
    await send(transport)
    expect(h.schemas).not.toHaveBeenCalled()
  })

  it('takes effect on the very next send without a new transport', async () => {
    expect((await send(transport)).tools).toHaveLength(1)
    h.shellEnabled = false
    expect((await send(transport)).tools).toBeUndefined()
  })

  // #9649: a folder the user attached to the thread adds the file tools, and
  // the prompt names it; the shell switch still governs the shell alone.
  it('offers the file tools on an attached folder, and only then', async () => {
    expect((await send(transport)).tools).toHaveLength(1)

    h.shellEnabled = false
    h.threads = { 'thread-1': { metadata: { folder: '/Users/me/project' } } }
    const body = await send(transport)
    expect(Object.keys(transport.getTools()).sort()).toEqual(['read', 'write'])
    const prompt = body.messages[0].content
    expect(prompt).toContain('/Users/me/project')
    expect(prompt).not.toContain('# Shell')

    h.threads = {}
    await transport.refreshTools()
    expect(Object.keys(transport.getTools())).toEqual([])
  })

  it('uses the original Default paragraph when a stored choice is null or blocked', async () => {
    const original = '# Shell shell runs commands in an isolated scratch workspace under an OS sandbox: it starts there, can only write there, and cannot read files in the user\'s home directory. The workspace belongs to this conversation alone and is deleted with it, so do not keep anything there that should last. It has no network access, so commands that download or upload will fail.'
    h.globalBypass = true
    h.chatBypass = { 'thread-1': null }
    expect((await send(transport)).messages[0].content).toBe('sys\n\n' + original)
    h.globalBypass = false
    h.chatBypass['thread-1'] = true
    expect((await send(transport)).messages[0].content).toBe('sys\n\n' + original)
  })

  it('describes Bypass only while it is active and the shell is enabled', async () => {
    h.globalBypass = true
    h.chatBypass = { 'thread-1': true, [TEMPORARY_CHAT_ID]: true }
    expect((await send(transport)).messages[0].content).toContain(
      'with the current OS account'
    )
    const temporaryChat = new CustomChatTransport('sys', TEMPORARY_CHAT_ID)
    expect((await send(temporaryChat)).messages[0].content).toContain('under an OS sandbox')
    h.shellEnabled = false
    expect((await send(transport)).messages[0].content).toBe('sys')
  })

  it('uses the saved project mode rather than a chat override', async () => {
    h.globalBypass = true
    h.chatBypass = { 'thread-1': true }
    h.threads = { 'thread-1': { metadata: { folder: '/Users/me/project', project: { id: 'p1' } } } }
    h.getProject.mockResolvedValue({ danger_bypass_sandbox: null })
    expect((await send(transport)).messages[0].content).toContain('attached folder under an OS sandbox')
    h.getProject.mockResolvedValue({ danger_bypass_sandbox: true })
    const prompt = (await send(transport)).messages[0].content
    expect(prompt).toContain('/Users/me/project')
    expect(prompt).toContain('with the current OS account')
    h.getProject.mockRejectedValue(new Error('project unavailable'))
    expect((await send(transport)).messages[0].content).toContain('attached folder under an OS sandbox')
  })

  it('omits the Shell instructions when the model cannot use tools', async () => {
    h.globalBypass = true
    h.chatBypass = { 'thread-1': true }
    h.capabilities = []
    const body = await send(transport, [
      message('u1', 'user', 'Can you see my local files?'),
      message('a1', 'assistant', 'I cannot access local files.'),
      message('u2', 'user', request),
    ])
    expect(h.schemas).not.toHaveBeenCalled()
    expect(body.tools).toBeUndefined()
    expect(body.messages[0].content).toBe('sys')
  })

  it('omits the Shell instructions if the next schema response has no Shell', async () => {
    h.globalBypass = true
    h.chatBypass = { 'thread-1': true }
    expect((await send(transport)).tools).toHaveLength(1)
    h.schemas.mockResolvedValue([])
    const body = await send(transport)
    expect(body.tools).toBeUndefined()
    expect(body.messages[0].content).toBe('sys')
  })

  it('keeps the original tool offer when the selected model changes during project lookup', async () => {
    h.globalBypass = true
    h.threads = { 'thread-1': { metadata: { project: { id: 'p1' } } } }
    let finishLookup = () => {}
    h.getProject.mockImplementationOnce(
      () => new Promise((resolve) => {
        finishLookup = () => resolve({ danger_bypass_sandbox: true })
      })
    )

    const pending = send(transport)
    await vi.waitFor(() => expect(h.getProject).toHaveBeenCalledWith('p1'))
    h.capabilities = []
    await transport.refreshTools()
    finishLookup()

    const body = await pending
    expect(body.tools).toMatchObject([{ function: { name: 'shell' } }])
    expect(body.messages[0].content).toContain('with the current OS account')
  })

  it.each([false, true])(
    'keeps the requested path and the real tool-role response (denied: %s)',
    async (denied) => {
      h.globalBypass = true
      h.chatBypass = { 'thread-1': true }
      const path = 'C:\\Fixture\\Sample Downloads'
      const command = `Get-ChildItem -LiteralPath '${path}' -Name -ErrorAction Stop`
      const output = denied
        ? 'Error: Access is denied.\n[exit 1]'
        : 'sample-a.txt\nsample-b.txt\n[exit 0]'
      const body = await send(transport, [
        message('u1', 'user', 'Can you see my local files?'),
        message('a1', 'assistant', 'I cannot access local files.'),
        message('u2', 'user', `List the names in ${path}`),
        {
          id: 'a2',
          role: 'assistant',
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'shell',
              toolCallId: 'fixture-call',
              input: { command },
              ...(denied
                ? { state: 'output-error', errorText: output }
                : { state: 'output-available', output }),
            },
          ],
        },
      ])
      expect(body.messages[0].content).toContain('against the requested path')
      expect(body.messages[0].content).toContain('without echo')
      expect(body.messages.slice(1, 4)).toEqual([
        { role: 'user', content: 'Can you see my local files?' },
        { role: 'assistant', content: 'I cannot access local files.' },
        { role: 'user', content: `List the names in ${path}` },
      ])
      const [call] = body.messages[4].tool_calls
      expect(call).toMatchObject({ id: 'fixture-call', function: { name: 'shell' } })
      expect(JSON.parse(call.function.arguments)).toEqual({ command })
      expect(body.messages[5]).toMatchObject({
        role: 'tool',
        tool_call_id: 'fixture-call',
        content: output,
      })
    }
  )
})
