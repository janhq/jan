import { describe, it, expect } from 'vitest'
import type { UIMessage } from '@ai-sdk/react'
import { MockLanguageModelV3 } from 'ai/test'
import { jsonSchema, type Tool } from 'ai'
import {
  estimateTokens,
  estimateMessageTokens,
  estimateConversationTokens,
  trimMessages,
  compactMessages,
  deriveToolOutputCap,
  estimateToolSchemaTokens,
  estimateCalibration,
  createToolStepBudget,
  toolOutputChars,
  clearedToolOutputNote,
  estimatePrefillTokens,
  fitContinuation,
  type ContextManagerConfig,
} from '../context-manager'
import { encodeToolImageSentinel } from '../tool-image-sentinel'

function makeMessage(
  id: string,
  role: 'user' | 'assistant',
  text: string
): UIMessage {
  return {
    id,
    role,
    parts: [{ type: 'text' as const, text }],
  }
}

describe('estimateTokens', () => {
  it('should return 0 for empty string', () => {
    expect(estimateTokens('')).toBe(0)
  })

  it('should estimate tokens based on character count', () => {
    // 35 chars / 3.5 chars per token = 10 tokens
    const text = 'Hello, this is a test of the token.'
    const result = estimateTokens(text)
    expect(result).toBe(Math.ceil(text.length / 3.5))
  })

  it('should handle short text', () => {
    expect(estimateTokens('Hi')).toBeGreaterThan(0)
  })
})

describe('estimateConversationTokens', () => {
  it('sums every message, overhead included', () => {
    const a = makeMessage('1', 'user', 'Hello world')
    const b = makeMessage('2', 'assistant', 'Hi there')
    expect(estimateConversationTokens([a, b])).toBe(
      estimateMessageTokens(a) + estimateMessageTokens(b)
    )
  })

  it('is 0 for an empty or missing conversation', () => {
    expect(estimateConversationTokens([])).toBe(0)
    expect(estimateConversationTokens(undefined)).toBe(0)
  })
})

describe('estimateMessageTokens', () => {
  it('should estimate tokens for a simple text message', () => {
    const msg = makeMessage('1', 'user', 'Hello world')
    const tokens = estimateMessageTokens(msg)
    // text tokens + 4 overhead
    expect(tokens).toBe(estimateTokens('Hello world') + 4)
  })

  it('should include inline file contents in token count', () => {
    const msg = {
      id: '1',
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: 'Check this file' }],
      metadata: {
        inline_file_contents: [
          { name: 'readme.md', content: 'This is a long file content string' },
        ],
      },
    } as unknown as UIMessage
    const tokens = estimateMessageTokens(msg)
    expect(tokens).toBeGreaterThan(estimateTokens('Check this file') + 4)
  })

  // A thinking model's reasoning goes back with the history and is often
  // longer than its answer.
  it('counts reasoning, which is sent with the history', () => {
    const reasoning = 'step by step '.repeat(100)
    const msg = {
      id: '1',
      role: 'assistant',
      parts: [
        { type: 'reasoning', text: reasoning },
        { type: 'text', text: 'Done' },
      ],
    } as unknown as UIMessage
    expect(estimateMessageTokens(msg)).toBe(
      estimateTokens(`${reasoning}\nDone`) + 4
    )
  })

  it('should handle messages with no text parts', () => {
    const msg: UIMessage = {
      id: '1',
      role: 'assistant',
      parts: [],
    }
    const tokens = estimateMessageTokens(msg)
    expect(tokens).toBe(4) // just overhead
  })

  // An image is a fixed, small cost to the model however many base64
  // characters carry it; counting those characters would evict the user's
  // question from a local model's window as soon as a tool returned a picture.
  describe('tool images', () => {
    const b64 = 'A'.repeat(1_500_000)
    const toolMessage = (output: unknown): UIMessage =>
      ({
        id: 'a1',
        role: 'assistant',
        parts: [
          {
            type: 'tool-read_media_file',
            toolCallId: 'c1',
            state: 'output-available',
            input: { path: '/a.png' },
            output,
          },
        ],
      }) as unknown as UIMessage

    it('does not count the base64 of an MCP image result', () => {
      const tokens = estimateMessageTokens(
        toolMessage([{ type: 'image', data: b64, mimeType: 'image/png' }])
      )
      expect(tokens).toBeLessThan(10_000)
      expect(tokens).toBeGreaterThan(0)
    })

    it('does not count the base64 of a tool image sentinel', () => {
      const tokens = estimateMessageTokens(
        toolMessage(
          `Screenshot${encodeToolImageSentinel(`data:image/png;base64,${b64}`)}`
        )
      )
      expect(tokens).toBeLessThan(10_000)
    })

    it('still counts the text that rides with an image', () => {
      const text = 'caption '.repeat(2_000)
      const withImage = estimateMessageTokens(
        toolMessage([
          { type: 'text', text },
          { type: 'image', data: b64, mimeType: 'image/png' },
        ])
      )
      const imageOnly = estimateMessageTokens(
        toolMessage([{ type: 'image', data: b64, mimeType: 'image/png' }])
      )
      expect(withImage - imageOnly).toBeGreaterThanOrEqual(estimateTokens(text))
    })

    it('keeps the question that led to an image result in the window', () => {
      const messages = [
        makeMessage('u1', 'user', 'what is in the frame?'),
        toolMessage([{ type: 'image', data: b64, mimeType: 'image/png' }]),
      ]
      const { messages: kept, trimmedCount } = trimMessages(messages, {
        maxContextTokens: 16_384,
        maxOutputTokens: 2_048,
        autoCompact: false,
      })
      expect(trimmedCount).toBe(0)
      expect(kept).toHaveLength(2)
    })
  })
})

describe('trimMessages', () => {
  const defaultConfig: ContextManagerConfig = {
    maxContextTokens: 200,
    maxOutputTokens: 50,
    autoCompact: false,
  }

  it('should return all messages when they fit within budget', () => {
    const messages = [
      makeMessage('1', 'user', 'Hi'),
      makeMessage('2', 'assistant', 'Hello'),
    ]
    const result = trimMessages(messages, defaultConfig)
    expect(result.trimmedCount).toBe(0)
    expect(result.messages).toHaveLength(2)
  })

  it('should not trim when maxContextTokens is 0 (disabled)', () => {
    const messages = Array.from({ length: 100 }, (_, i) =>
      makeMessage(
        String(i),
        i % 2 === 0 ? 'user' : 'assistant',
        'A'.repeat(500)
      )
    )
    const result = trimMessages(messages, {
      maxContextTokens: 0,
      maxOutputTokens: 50,
      autoCompact: false,
    })
    expect(result.trimmedCount).toBe(0)
    expect(result.messages).toHaveLength(100)
  })

  it('should trim oldest messages when conversation exceeds budget', () => {
    // Each message: ~143 tokens text + 4 overhead = ~147 tokens
    // Budget: 200 - 50 = 150 input tokens → only 1 message fits
    const messages = [
      makeMessage('1', 'user', 'A'.repeat(500)),
      makeMessage('2', 'assistant', 'B'.repeat(500)),
      makeMessage('3', 'user', 'C'.repeat(500)),
    ]
    const result = trimMessages(messages, defaultConfig)
    expect(result.trimmedCount).toBeGreaterThan(0)
    // Most recent message should always be kept
    expect(result.messages[result.messages.length - 1].id).toBe('3')
  })

  it('should keep at least the last message even if it exceeds budget', () => {
    const messages = [
      makeMessage('1', 'user', 'A'.repeat(5000)),
    ]
    const result = trimMessages(messages, {
      maxContextTokens: 100,
      maxOutputTokens: 50,
      autoCompact: false,
    })
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0].id).toBe('1')
  })

  it('should account for system prompt tokens', () => {
    const messages = [
      makeMessage('1', 'user', 'Hello'),
      makeMessage('2', 'assistant', 'Hi there'),
    ]
    // With large system prompt, even small messages may not fit
    const result = trimMessages(messages, {
      maxContextTokens: 200,
      maxOutputTokens: 50,
      autoCompact: false,
    }, 180) // leaves only 200-50-180 = negative → only the last message, plus
    // the user query it answers, which the window must never lose
    expect(result.messages.map((m) => m.id)).toEqual(['1', '2'])
  })

  it('should preserve message order', () => {
    const messages = [
      makeMessage('1', 'user', 'First'),
      makeMessage('2', 'assistant', 'Second'),
      makeMessage('3', 'user', 'Third'),
      makeMessage('4', 'assistant', 'Fourth'),
    ]
    const result = trimMessages(messages, {
      maxContextTokens: 500,
      maxOutputTokens: 50,
      autoCompact: false,
    })
    const ids = result.messages.map((m) => m.id)
    for (let i = 1; i < ids.length; i++) {
      expect(Number(ids[i])).toBeGreaterThan(Number(ids[i - 1]))
    }
  })

  // One turn's own tool results can outgrow the whole budget. The window must
  // still hold the question, or the send is refused as having no user message.
  describe('newest user query', () => {
    it('is kept when the turn after it outgrows the budget', () => {
      // Budget: 200 - 50 = 150 input tokens; a3 alone is ~233
      const messages = [
        makeMessage('u1', 'user', 'Find regional Christmas Eve traditions'),
        makeMessage('a1', 'assistant', 'A'.repeat(500)),
        makeMessage('a2', 'assistant', 'B'.repeat(500)),
        makeMessage('a3', 'assistant', 'C'.repeat(800)),
      ]
      const result = trimMessages(messages, defaultConfig)
      expect(result.messages.map((m) => m.id)).toEqual(['u1', 'a3'])
      expect(result.trimmedCount).toBe(2)
    })

    it('is the newest one, followed by the newest messages that still fit', () => {
      const messages = [
        makeMessage('u0', 'user', 'First question'),
        makeMessage('u1', 'user', 'Second question'),
        makeMessage('a1', 'assistant', 'A'.repeat(800)),
        makeMessage('a2', 'assistant', 'B'.repeat(100)),
        makeMessage('a3', 'assistant', 'C'.repeat(100)),
      ]
      const result = trimMessages(messages, defaultConfig)
      expect(result.messages.map((m) => m.id)).toEqual(['u1', 'a2', 'a3'])
      expect(result.trimmedCount).toBe(2)
    })

    it('does not count a tool-response-only user message as the query', () => {
      const messages = [
        makeMessage('u1', 'user', 'Check the build'),
        makeMessage('a1', 'assistant', 'A'.repeat(800)),
        makeMessage('u2', 'user', '<tool_response>ok</tool_response>'),
      ]
      const result = trimMessages(messages, defaultConfig)
      expect(result.messages.map((m) => m.id)).toEqual(['u1', 'u2'])
    })

    it('leaves a window without any user query as it was', () => {
      const messages = [
        makeMessage('a1', 'assistant', 'A'.repeat(500)),
        makeMessage('a2', 'assistant', 'B'.repeat(500)),
      ]
      const result = trimMessages(messages, defaultConfig)
      expect(result.messages.map((m) => m.id)).toEqual(['a2'])
    })
  })
})

describe('fitContinuation', () => {
  // 800 tokens of history and prefill; each 350 characters are 100 tokens.
  const config: ContextManagerConfig = {
    maxContextTokens: 1000,
    maxOutputTokens: 200,
    autoCompact: false,
  }
  const history = [
    makeMessage('u1', 'user', 'Q'.repeat(700)),
    makeMessage('a1', 'assistant', 'A'.repeat(700)),
    makeMessage('u2', 'user', 'continue the essay'),
  ]

  it('counts the prefill like an assistant message after the history', () => {
    expect(
      estimatePrefillTokens({
        reasoning: 'R'.repeat(350),
        text: 'T'.repeat(350),
      })
    ).toBe(
      estimateMessageTokens({
        id: 'x',
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: 'R'.repeat(350) },
          { type: 'text', text: 'T'.repeat(350) },
        ],
      })
    )
  })

  it('keeps the whole partial when it fits beside the history', () => {
    const prefill = {
      reasoning: 'R'.repeat(350),
      text: 'T'.repeat(350),
      extensionAuthor: 'acme',
    }
    expect(fitContinuation(history, config, 0, prefill)).toBe(prefill)
  })

  it('keeps the whole partial when trimming older history makes room', () => {
    const prefill = { reasoning: 'R'.repeat(700), text: 'T'.repeat(700) }
    expect(fitContinuation(history, config, 0, prefill)).toBe(prefill)
  })

  it('drops the reasoning when only the text fits', () => {
    const prefill = {
      reasoning: 'R'.repeat(3500),
      text: 'T'.repeat(350),
      extensionAuthor: 'acme',
    }
    expect(fitContinuation(history, config, 0, prefill)).toEqual({
      reasoning: undefined,
      text: 'T'.repeat(350),
      extensionAuthor: 'acme',
    })
  })

  it('counts the system prompt and tools beside the prefill', () => {
    const prefill = { reasoning: 'R'.repeat(350), text: 'T'.repeat(350) }
    expect(fitContinuation(history, config, 700, prefill)).toBeNull()
  })

  it('keeps the history whole without trimHistory', () => {
    const prefill = { reasoning: 'R'.repeat(700), text: 'T'.repeat(700) }
    expect(fitContinuation(history, config, 0, prefill, false)).toEqual({
      reasoning: undefined,
      text: 'T'.repeat(700),
    })
  })

  it('returns null when even the text cannot fit', () => {
    expect(
      fitContinuation(history, config, 0, { text: 'T'.repeat(3500) })
    ).toBeNull()
  })

  it('returns null for reasoning alone that cannot fit', () => {
    expect(
      fitContinuation(history, config, 0, { reasoning: 'R'.repeat(3500) })
    ).toBeNull()
  })
})

describe('compactMessages', () => {
  const config: ContextManagerConfig = {
    maxContextTokens: 200,
    maxOutputTokens: 50,
    autoCompact: true,
  }

  const mockModel = {
    modelId: 'test-model',
    provider: 'test',
    specificationVersion: 'v1',
  }

  it('should pass through when no trimming needed', async () => {
    const messages = [
      makeMessage('1', 'user', 'Hi'),
      makeMessage('2', 'assistant', 'Hello'),
    ]
    const result = await compactMessages(
      messages,
      config,
      mockModel as any
    )
    expect(result.trimmedCount).toBe(0)
    expect(result.messages).toHaveLength(2)
  })

  it('should pass through when maxContextTokens is 0', async () => {
    const messages = Array.from({ length: 50 }, (_, i) =>
      makeMessage(String(i), i % 2 === 0 ? 'user' : 'assistant', 'A'.repeat(500))
    )
    const result = await compactMessages(
      messages,
      { maxContextTokens: 0, maxOutputTokens: 50, autoCompact: true },
      mockModel as any
    )
    expect(result.trimmedCount).toBe(0)
    expect(result.messages).toHaveLength(50)
  })

  it('should fall back to trim when summarization fails', async () => {
    // Use messages that exceed context
    const messages = [
      makeMessage('1', 'user', 'A'.repeat(500)),
      makeMessage('2', 'assistant', 'B'.repeat(500)),
      makeMessage('3', 'user', 'C'.repeat(100)),
    ]

    // The mock model doesn't implement the real interface, so generateText
    // will throw. compactMessages should catch and fall back to trimMessages.
    const result = await compactMessages(
      messages,
      config,
      mockModel as any
    )

    expect(result.trimmedCount).toBeGreaterThan(0)
    // Should still return valid messages (fallback to trim)
    expect(result.messages.length).toBeGreaterThan(0)
    // No summary generated on fallback
    expect(result.compactedSummary).toBeUndefined()
  })

  it('summarizes the messages dropped after the kept user query', async () => {
    const prompts: string[] = []
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        prompts.push(JSON.stringify(options.prompt))
        return {
          content: [{ type: 'text' as const, text: 'Earlier findings' }],
          finishReason: { unified: 'stop' as const, raw: 'stop' },
          usage: {
            inputTokens: {
              total: 1,
              noCache: 1,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: { total: 1, text: 1, reasoning: undefined },
          },
          warnings: [],
        }
      },
    })
    const messages = [
      makeMessage('u0', 'user', 'First question'),
      makeMessage('u1', 'user', 'Second question'),
      makeMessage('a1', 'assistant', 'A'.repeat(800)),
      makeMessage('a2', 'assistant', 'B'.repeat(100)),
      makeMessage('a3', 'assistant', 'C'.repeat(100)),
    ]

    const result = await compactMessages(messages, config, model)

    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('First question')
    expect(prompts[0]).toContain('A'.repeat(800))
    expect(prompts[0]).not.toContain('Second question')
    expect(result.compactedSummary).toBe('Earlier findings')
    expect(result.messages.map((m) => m.id).slice(1)).toEqual([
      'u1',
      'a2',
      'a3',
    ])
  })
})

describe('deriveToolOutputCap', () => {
  it('scales the budget with the model context window', () => {
    const small = deriveToolOutputCap(8_192)
    const large = deriveToolOutputCap(1_000_000)

    expect(small).toBeGreaterThan(0)
    expect(large).toBeGreaterThan(small!)
  })

  it('leaves most of the window for the conversation itself', () => {
    // A single tool result must not be allowed to fill the context it lives in.
    const ctxTokens = 100_000
    const cap = deriveToolOutputCap(ctxTokens)!

    expect(estimateTokens('x'.repeat(cap))).toBeLessThan(ctxTokens / 2)
  })

  it('returns undefined when the context window is unknown', () => {
    // Remote providers often report no window; the user's setting then governs
    // alone rather than a fabricated budget taking over.
    expect(deriveToolOutputCap(undefined)).toBeUndefined()
    expect(deriveToolOutputCap(0)).toBeUndefined()
    expect(deriveToolOutputCap(-1)).toBeUndefined()
  })

  it('returns a whole number of characters', () => {
    expect(Number.isInteger(deriveToolOutputCap(8_191))).toBe(true)
  })
})

describe('estimateToolSchemaTokens', () => {
  const tool = (description: string, properties: object): Tool =>
    ({
      description,
      inputSchema: jsonSchema({ type: 'object', properties }),
    }) as Tool

  it('is zero without tools', () => {
    expect(estimateToolSchemaTokens(undefined)).toBe(0)
    expect(estimateToolSchemaTokens({})).toBe(0)
  })

  it('counts each tool name, description and parameter schema', () => {
    const search = tool('Search the web', { query: { type: 'string' } })
    const one = estimateToolSchemaTokens({ search })
    expect(one).toBe(
      estimateTokens(
        JSON.stringify({
          name: 'search',
          description: 'Search the web',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string' } },
          },
        })
      )
    )

    const fetchPage = tool('Fetch a page '.repeat(50), {
      url: { type: 'string' },
    })
    expect(estimateToolSchemaTokens({ search, fetch: fetchPage })).toBe(
      one + estimateToolSchemaTokens({ fetch: fetchPage })
    )
  })
})

describe('clearing stale tool results', () => {
  const text = (id: string, role: 'user' | 'assistant', body: string) =>
    ({ id, role, parts: [{ type: 'text', text: body }] }) as UIMessage
  const fetched = (id: string, body: string) =>
    ({
      id,
      role: 'assistant',
      parts: [
        {
          type: 'tool-fetch',
          toolCallId: `call-${id}`,
          state: 'output-available',
          input: { url: `https://example.com/${id}` },
          output: body,
        },
      ],
    }) as unknown as UIMessage
  const outputOf = (m: UIMessage) =>
    (m.parts[0] as unknown as { output: unknown; input: unknown })
  const config: ContextManagerConfig = {
    maxContextTokens: 3_000,
    maxOutputTokens: 0,
    autoCompact: false,
  }

  it('clears older results before dropping any message', () => {
    const page = 'page text '.repeat(400) // ~1.1K tokens
    const messages = [
      text('u1', 'user', 'compare the pages'),
      fetched('a1', page),
      fetched('a2', page),
      fetched('a3', page),
    ]

    const result = trimMessages(messages, config)

    expect(result.messages.map((m) => m.id)).toEqual(['u1', 'a1', 'a2', 'a3'])
    expect(result.trimmedCount).toBe(0)
    // The oldest result is cleared, the call is kept, the newest is intact.
    expect(outputOf(result.messages[1]).output).toMatch(
      /^\[Tool result cleared to save context/
    )
    expect(outputOf(result.messages[1]).input).toEqual({
      url: 'https://example.com/a1',
    })
    expect(outputOf(result.messages[3]).output).toBe(page)
    // The input is not changed in place.
    expect(outputOf(messages[1]).output).toBe(page)
  })

  it('leaves the messages alone when they fit', () => {
    const messages = [text('u1', 'user', 'hi'), fetched('a1', 'short')]
    expect(trimMessages(messages, config).messages).toEqual(messages)
  })

  it('does not summarize a kept message whose results were cleared', async () => {
    const page = 'page text '.repeat(400)
    const messages = [
      text('u0', 'user', `old question ${'x '.repeat(6_000)}`),
      text('a0', 'assistant', 'old answer'),
      text('u1', 'user', 'compare the pages'),
      fetched('a1', page),
      fetched('a2', page),
    ]
    let prompt = ''
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        prompt = JSON.stringify(options.prompt)
        return {
          content: [{ type: 'text', text: 'Earlier findings' }],
          finishReason: { unified: 'stop', raw: undefined },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        }
      },
    })

    const result = await compactMessages(
      messages,
      { ...config, autoCompact: true },
      model
    )

    // Only the dropped question is summarized: the kept messages, the one
    // whose results were cleared included, are not.
    expect(prompt).toContain('x x x')
    expect(prompt).not.toContain('page text')
    expect(prompt).not.toContain('compare the pages')
    expect(result.messages.map((m) => m.id)).toContain('a1')
  })

  it('writes a note that names the size of what was cleared', () => {
    expect(clearedToolOutputNote(1200)).toContain('about 1200 tokens')
  })
})

describe('estimateCalibration', () => {
  const turn = (totalTokens?: number): UIMessage[] => [
    { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'x'.repeat(3_500) }] },
    {
      id: 'a1',
      role: 'assistant',
      parts: [{ type: 'text', text: 'y'.repeat(3_500) }],
      metadata: totalTokens ? { usage: { totalTokens } } : undefined,
    },
    { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'next' }] },
  ] as UIMessage[]

  it('scales by how far the billed turn exceeds the estimate', () => {
    // Two ~1K-token messages billed as 3K.
    expect(estimateCalibration(turn(3_016))).toBeCloseTo(1.5, 2)
  })

  it('never loosens the estimate and caps a suspicious report', () => {
    expect(estimateCalibration(turn(500))).toBe(1)
    expect(estimateCalibration(turn(1_000_000))).toBe(3)
  })

  it('is 1 without a completed turn that reported usage', () => {
    expect(estimateCalibration(turn())).toBe(1)
    expect(estimateCalibration(turn(3_016).slice(0, 2))).toBe(1)
  })
})

describe('tool step budget', () => {
  it('counts the text a result puts into the conversation', () => {
    expect(toolOutputChars('abc')).toBe(3)
    expect(
      toolOutputChars([
        { type: 'text', text: 'abcd' },
        { type: 'image', data: 'A'.repeat(1_000) },
      ])
    ).toBe(4)
    expect(toolOutputChars({ result: 'x' })).toBe(0)
  })

  it('shares one allowance across the calls of a step', () => {
    // 8K tokens -> 7K characters for the whole step.
    const budget = createToolStepBudget(8_000)
    expect(budget.next()).toBe(7_000)
    budget.spend('x'.repeat(5_000))
    expect(budget.next()).toBe(2_000)
    budget.spend('x'.repeat(5_000))
    // Never below an eighth of the cap.
    expect(budget.next()).toBe(875)
  })

  it('leaves the configured cap in charge when the window is unknown', () => {
    expect(createToolStepBudget(undefined).next()).toBeUndefined()
  })
})
