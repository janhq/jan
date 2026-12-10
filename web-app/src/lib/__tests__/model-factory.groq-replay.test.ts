import { streamText, type ModelMessage } from 'ai'
import type { ProviderObject } from '@janhq/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ModelFactory } from '../model-factory'

const modelId = 'openai/gpt-oss-120b'
const groqUrl = 'https://api.groq.com/openai/v1'
const messages: ModelMessage[] = [
  { role: 'user', content: 'Check the studio status.' },
  {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'Check the tool first.' },
      {
        type: 'tool-call',
        toolCallId: 'call_status',
        toolName: 'studio_status',
        input: {},
      },
    ],
  },
  {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: 'call_status',
        toolName: 'studio_status',
        output: { type: 'text', value: 'Ready' },
      },
    ],
  },
]

describe('replaying reasoning after a tool call', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    { name: 'groq', baseUrl: groqUrl, rejectsReasoning: true },
    { name: 'Groq Cloud', baseUrl: groqUrl, rejectsReasoning: true },
    {
      name: 'Compatible provider',
      baseUrl: 'https://api.groq.com.example/openai/v1',
      rejectsReasoning: false,
    },
  ])('continues streaming with $name', async ({ name, baseUrl, rejectsReasoning }) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body))
      if (rejectsReasoning && body.messages[1].reasoning_content !== undefined) {
        return Response.json(
          { error: { message: "property 'reasoning_content' is unsupported" } },
          { status: 400 }
        )
      }

      const chunk = JSON.stringify({
        id: 'response',
        created: 0,
        model: modelId,
        choices: [
          { index: 0, delta: { content: 'The studio is ready.' }, finish_reason: 'stop' },
        ],
      })
      return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    })
    vi.stubGlobal('fetch', fetch)
    // Older desktop webviews have the URL constructor but lack URL.canParse.
    vi.stubGlobal('URL', Object.defineProperty(class extends URL {}, 'canParse', {
      value: undefined,
    }))
    const provider: ProviderObject = {
      provider: name,
      base_url: baseUrl,
      api_key: 'test-key',
      active: true,
      settings: [],
      models: [],
    }

    const model = await ModelFactory.createModel(modelId, provider)
    const onError = vi.fn()
    const result = streamText({ model, messages, maxRetries: 0, onError })
    await result.consumeStream()

    expect(onError).not.toHaveBeenCalled()
    expect(await result.text).toBe('The studio is ready.')
    const sent = JSON.parse(String(fetch.mock.calls[0][1]?.body)).messages
    expect(sent[1]).toMatchObject({
      role: 'assistant',
      tool_calls: [
        { id: 'call_status', type: 'function', function: { name: 'studio_status' } },
      ],
    })
    expect(sent[2]).toMatchObject({
      role: 'tool',
      tool_call_id: 'call_status',
      content: 'Ready',
    })
    if (rejectsReasoning) {
      expect(sent[1]).not.toHaveProperty('reasoning_content')
    } else {
      expect(sent[1]).toHaveProperty('reasoning_content', 'Check the tool first.')
    }
  })
})
