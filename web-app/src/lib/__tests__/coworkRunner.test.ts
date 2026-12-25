import { describe, it, expect, vi } from 'vitest'
import type { UIMessage, UIMessageChunk } from 'ai'
import {
  runTurn,
  consumeStep,
  assistantMessageFor,
  turnsFor,
  abortRun,
  answerAsk,
  isAbortLike,
  isRetryableSendError,
  isRunning,
  __testing,
  type PendingToolCall,
  type StepResult,
  type ToolOutcome,
} from '../coworkRunner'
import { MAX_SESSION_TOKENS } from '../coworkBudget'
import { encodeToolImageSentinel } from '../tool-image-sentinel'
import { coworkTurnsToUIMessages } from '../coworkTurns'

const streamOf = (chunks: UIMessageChunk[]): ReadableStream<UIMessageChunk> =>
  new ReadableStream({
    start(c) {
      for (const chunk of chunks) c.enqueue(chunk)
      c.close()
    },
  })

const textStep = (text: string, usageTotal?: number): UIMessageChunk[] => [
  { type: 'text-delta', id: 't', delta: text } as UIMessageChunk,
  ...(usageTotal !== undefined
    ? ([
        {
          type: 'finish',
          messageMetadata: { usage: { totalTokens: usageTotal } },
        },
      ] as unknown as UIMessageChunk[])
    : []),
]

const toolStep = (name: string, id = 'c1'): UIMessageChunk[] => [
  {
    type: 'tool-input-start',
    toolCallId: id,
    toolName: name,
  } as UIMessageChunk,
  {
    type: 'tool-input-available',
    toolCallId: id,
    toolName: name,
    input: { path: 'a.txt' },
  } as UIMessageChunk,
]

const noopSink = () => ({
  onText: vi.fn(),
  onReasoning: vi.fn(),
  onToolStart: vi.fn(),
  onToolArgsDelta: vi.fn(),
  onToolCall: vi.fn(),
})

const deps = (
  steps: UIMessageChunk[][],
  dispatch = vi.fn(async (): Promise<ToolOutcome> => ({ output: 'ok' }))
) => {
  let i = 0
  return {
    sendStep: vi.fn(async () =>
      streamOf(steps[Math.min(i++, steps.length - 1)])
    ),
    dispatch,
    sink: noopSink(),
    onStep: vi.fn(),
    nextMessageId: (() => {
      let n = 0
      return () => `m${n++}`
    })(),
  }
}

const user = (text: string): UIMessage =>
  ({ id: 'u1', role: 'user', parts: [{ type: 'text', text }] }) as UIMessage

describe('consumeStep', () => {
  /// Native reasoning arrives as its own chunk type and must neither be
  /// dropped (nothing on screen while the model thinks) nor folded into
  /// `text` (which goes back upstream as wire content).
  it('streams reasoning-delta beside the text, never inside it', async () => {
    const sink = noopSink()
    const r = await consumeStep(
      streamOf([
        { type: 'reasoning-delta', id: 'r', delta: 'weigh ' } as UIMessageChunk,
        { type: 'reasoning-delta', id: 'r', delta: 'options' } as UIMessageChunk,
        ...textStep('answer'),
      ]),
      sink
    )
    expect(r.reasoning).toBe('weigh options')
    expect(r.text).toBe('answer')
    expect(sink.onReasoning).toHaveBeenCalledWith('weigh ')
    expect(sink.onText).toHaveBeenCalledWith('answer')
  })

  it('folds text, tool calls and usage out of the chunk stream', async () => {
    const sink = noopSink()
    const r = await consumeStep(
      streamOf([...textStep('hi'), ...toolStep('read'), ...textStep('', 120)]),
      sink
    )
    expect(r.text).toBe('hi')
    expect(r.toolCalls).toEqual([
      { toolCallId: 'c1', toolName: 'read', input: { path: 'a.txt' } },
    ])
    expect(r.usage?.total_tokens).toBe(120)
    expect(sink.onToolStart).toHaveBeenCalledWith('c1', 'read')
  })

  it('surfaces an error chunk without throwing', async () => {
    const r = await consumeStep(
      streamOf([{ type: 'error', errorText: 'boom' } as UIMessageChunk]),
      noopSink()
    )
    expect(r.errorText).toBe('boom')
  })

  it('preserves finish metadata through the rendered transcript', async () => {
    const tokenSpeed = {
      tokenSpeed: 42.5,
      promptSpeed: 120,
      tokenCount: 300,
      durationMs: 7000,
    }
    const r = await consumeStep(
      streamOf([
        { type: 'text-delta', id: 't', delta: 'hi' } as UIMessageChunk,
        {
          type: 'finish',
          messageMetadata: {
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 300, totalTokens: 310 },
            tokenSpeed,
          },
        } as unknown as UIMessageChunk,
      ]),
      noopSink()
    )
    expect(r.usage?.total_tokens).toBe(310)
    const messages = coworkTurnsToUIMessages(turnsFor(r, new Map()))
    expect(messages[0].metadata).toMatchObject({
      finishReason: 'stop',
      tokenSpeed,
    })
  })
})

describe('runTurn', () => {
  it('stops when the model answers without asking for tools', async () => {
    const d = deps([textStep('done')])
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
    })
    expect(out.stoppedBy).toBe('done')
    expect(out.steps).toBe(1)
    expect(d.sendStep).toHaveBeenCalledTimes(1)
  })

  /// A dispatched subagent outlives its tool call, so the answer arrives after
  /// the model has already stopped. Ending there would drop it.
  it('parks instead of finishing while a subagent is still running', async () => {
    const d = deps([textStep('dispatched'), textStep('and here it is')])
    const queue: string[] = []
    let running = 1
    let waits = 0
    const out = await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: {
        ...d,
        inbox: {
          take: () => queue.splice(0, queue.length),
          pending: () => queue.length > 0 || running > 0,
          // Standing in for the child finishing while the parent is parked.
          wait: async () => {
            waits += 1
            queue.push("Subagent 'researcher' finished")
            running -= 1
          },
        },
      },
    })
    expect(out.stoppedBy).toBe('done')
    expect(waits).toBe(1)
    expect(d.sendStep).toHaveBeenCalledTimes(2)
    // The second request carries the ping as a marked user turn, after the
    // answer the model had already given.
    const sent = d.sendStep.mock.calls[1][0] as UIMessage[]
    const last = sent[sent.length - 1]
    expect(last.role).toBe('user')
    expect((last.parts[0] as { text: string }).text).toBe(
      "<SYSTEM>\nSubagent 'researcher' finished\n</SYSTEM>"
    )
    expect(sent[sent.length - 2].role).toBe('assistant')
  })

  // The page holds the queue after a reply cut off at the length limit. The
  // cut-off step need not be the last: a ping can resume the run after it.
  it('reports a step cut off at the length limit, even when one followed', async () => {
    const lengthStep = [
      ...textStep('dispatched'),
      { type: 'finish', finishReason: 'length' } as UIMessageChunk,
    ]
    const d = deps([lengthStep, textStep('and here it is')])
    const queue: string[] = []
    let running = 1
    const out = await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: {
        ...d,
        inbox: {
          take: () => queue.splice(0, queue.length),
          pending: () => queue.length > 0 || running > 0,
          wait: async () => {
            queue.push("Subagent 'researcher' finished")
            running -= 1
          },
        },
      },
    })
    expect(d.sendStep).toHaveBeenCalledTimes(2)
    expect(out).toMatchObject({ stoppedBy: 'done', cutOff: true })
  })

  it('does not report a cut-off for a run that ended normally', async () => {
    const out = await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: deps([textStep('done')]),
    })
    expect(out.cutOff).toBe(false)
  })

  /// The park is the one stretch where nothing is generated; the display is
  /// told when it starts and when it ends, in that order, around the wait.
  it('brackets the park with onParked so the display can say watching', async () => {
    const d = deps([textStep('dispatched'), textStep('reacted')])
    const queue: string[] = []
    let running = 1
    const parked: boolean[] = []
    let parkedDuringWait: boolean | null = null
    await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: {
        ...d,
        inbox: {
          take: () => queue.splice(0, queue.length),
          pending: () => queue.length > 0 || running > 0,
          wait: async () => {
            parkedDuringWait = parked.at(-1) ?? null
            queue.push('Monitor mon-1: condition matched')
            running -= 1
          },
          onParked: (p) => parked.push(p),
        },
      },
    })
    expect(parkedDuringWait).toBe(true)
    expect(parked).toEqual([true, false])
  })

  /// Two children finishing together take one turn: consecutive user messages
  /// are rejected outright by some providers.
  it('fuses pings that arrive together into one marked turn', async () => {
    const d = deps([textStep('a'), textStep('b')])
    let running = 2
    const queue: string[] = []
    await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: {
        ...d,
        inbox: {
          take: () => queue.splice(0, queue.length),
          pending: () => queue.length > 0 || running > 0,
          wait: async () => {
            queue.push('alpha done', 'beta done')
            running = 0
          },
        },
      },
    })
    const sent = d.sendStep.mock.calls[1][0] as UIMessage[]
    const pings = sent.filter(
      (m) =>
        m.role === 'user' &&
        (m.parts[0] as { text?: string }).text?.startsWith('<SYSTEM>')
    )
    expect(pings).toHaveLength(1)
    expect((pings[0].parts[0] as { text: string }).text).toBe(
      '<SYSTEM>\nalpha done\nbeta done\n</SYSTEM>'
    )
  })

  /// No inbox at all is the subagent path: a child cannot dispatch children, so
  /// nothing should change for it.
  it('finishes normally with no inbox', async () => {
    const d = deps([textStep('done')])
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
    })
    expect(out.stoppedBy).toBe('done')
    expect(d.sendStep).toHaveBeenCalledTimes(1)
  })

  it('keeps stepping while the model asks for tools', async () => {
    const d = deps([toolStep('read'), toolStep('read', 'c2'), textStep('done')])
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
    })
    expect(out.stoppedBy).toBe('done')
    expect(out.steps).toBe(3)
  })

  // Routine, not an error: the caller offers "Keep going" rather than a
  // failure banner, so this must return cleanly instead of throwing.
  it('stops cleanly at the step cap', async () => {
    const d = deps([toolStep('read')])
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
      maxSteps: 3,
    })
    expect(out.stoppedBy).toBe('steps')
    expect(out.steps).toBe(3)
  })

  it('stops on the session token budget, counting tokens spent earlier', async () => {
    const d = deps([toolStep('read'), ...[textStep('x')]])
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
      sessionTokens: MAX_SESSION_TOKENS,
    })
    expect(out.stoppedBy).toBe('tokens')
    expect(d.sendStep).not.toHaveBeenCalled()
  })

  // Each step's reported total includes the whole replayed prompt, so the spend
  // is the growth between steps, not the sum of the totals (which would be 300
  // here and would trip the cap on a run nowhere near it).
  it('charges only the growth in usage across steps', async () => {
    const d = deps([
      [...toolStep('read'), ...textStep('', 100)],
      textStep('done', 200),
    ])
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
    })
    expect(out.sessionTokens).toBe(200)
  })

  it('does not charge a step whose reported total shrank', async () => {
    const d = deps([
      [...toolStep('read'), ...textStep('', 100)],
      textStep('done', 60),
    ])
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
    })
    expect(out.sessionTokens).toBe(100)
  })

  it('marks outstanding calls interrupted when aborted mid-dispatch', async () => {
    const ac = new AbortController()
    const dispatch = vi.fn(async (): Promise<ToolOutcome> => {
      ac.abort()
      return { output: 'ok' }
    })
    const d = deps(
      [
        [
          ...toolStep('read', 'c1'),
          {
            type: 'tool-input-available',
            toolCallId: 'c2',
            toolName: 'read',
            input: {},
          } as UIMessageChunk,
        ],
      ],
      dispatch
    )
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: ac.signal,
    })
    expect(out.stoppedBy).toBe('aborted')
    const parts = (out.messages.at(-1) as { parts: any[] }).parts
    expect(parts.find((p) => p.toolCallId === 'c2').errorText).toBe(
      '(interrupted)'
    )
  })

  it('ends the run on an error chunk instead of looping', async () => {
    const d = deps([[{ type: 'error', errorText: 'boom' } as UIMessageChunk]])
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
    })
    expect(out.stoppedBy).toBe('error')
    expect(out.errorText).toBe('boom')
    expect(d.sendStep).toHaveBeenCalledTimes(1)
  })

  it('feeds each step tool results before the next one', async () => {
    const d = deps([toolStep('read'), textStep('done')])
    await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
    })
    const secondCall = d.sendStep.mock.calls[1][0] as UIMessage[]
    const parts = (secondCall.at(-1) as { parts: any[] }).parts
    expect(parts[0].state).toBe('output-available')
    expect(parts[0].output).toBe('ok')
  })
})

describe('reasoning placement', () => {
  const step: StepResult = {
    text: 'answer',
    reasoning: 'weigh options',
    toolCalls: [],
    usage: null,
    aborted: false,
  }

  it('leads the assistant message as a reasoning part, ahead of the text', () => {
    const msg = assistantMessageFor('m0', step, new Map()) as {
      parts: Array<{ type: string; text?: string }>
    }
    expect(msg.parts[0]).toEqual({ type: 'reasoning', text: 'weigh options' })
    expect(msg.parts[1]).toEqual({ type: 'text', text: 'answer' })
  })

  it('rides the committed turn beside the content, and a reasoning-only step still gets a row', () => {
    expect(turnsFor(step, new Map())[0]).toMatchObject({
      role: 'assistant',
      content: 'answer',
      reasoning: 'weigh options',
    })
    const thoughtOnly = { ...step, text: '' }
    expect(turnsFor(thoughtOnly, new Map())[0]).toMatchObject({
      role: 'assistant',
      content: '',
      reasoning: 'weigh options',
    })
  })
})

describe('diff sidecar', () => {
  // A diff is a rendering aid. Sending it to the model doubles the cost of
  // every edit and corrupts the output the tool widget parses.
  it('never reaches the model-facing message', () => {
    const step: StepResult = {
      text: '',
      reasoning: '',
      toolCalls: [
        { toolCallId: 'c1', toolName: 'edit', input: {} } as PendingToolCall,
      ],
      usage: null,
      aborted: false,
    }
    const outcomes = new Map<string, ToolOutcome>([
      ['c1', { output: 'Wrote a.txt', diff: '- old\n+ new' }],
    ])
    const msg = assistantMessageFor('m0', step, outcomes)
    expect(JSON.stringify(msg)).not.toContain('+ new')
    // …but it does reach the transcript row the UI renders.
    expect(turnsFor(step, outcomes)[0].diff).toBe('- old\n+ new')
  })
})

describe('tool images', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo='
  const step: StepResult = {
    text: '',
    reasoning: '',
    toolCalls: [
      {
        toolCallId: 'c1',
        toolName: 'screenshot',
        input: { path: 'index.html' },
      } as PendingToolCall,
    ],
    usage: null,
    aborted: false,
  }
  const outcomes = new Map<string, ToolOutcome>([
    [
      'c1',
      {
        output: 'Screenshot of index.html (1280x960)',
        images: [{ dataUrl: png, name: 'index.html' }],
      },
    ],
  ])

  // The image rides in the tool part's output as a sentinel the request fetch
  // decodes into `image_url` parts on the `role: tool` message, the shape the
  // CLI loop sends for a `read` of an image.
  it('appends the image sentinel to the model-facing tool output', () => {
    const msg = assistantMessageFor('m0', step, outcomes)
    const part = msg.parts[0] as { output: string }
    expect(part.output).toBe(
      `Screenshot of index.html (1280x960)${encodeToolImageSentinel(png)}`
    )
  })

  it('keeps the image out of the persisted transcript row', () => {
    const [row] = turnsFor(step, outcomes)
    expect(row.result).toBe('Screenshot of index.html (1280x960)')
    expect(JSON.stringify(row)).not.toContain('iVBOR')
  })

  it('is sent to the model on the next step inside the tool result', async () => {
    const d = deps(
      [toolStep('screenshot'), textStep('looks right')],
      vi.fn(async (): Promise<ToolOutcome> => ({
        output: 'Screenshot of a.txt (1280x960)',
        images: [{ dataUrl: png, name: 'a.txt' }],
      }))
    )
    await runTurn({
      messages: [user('render it')],
      deps: d,
      signal: new AbortController().signal,
    })
    const sent = d.sendStep.mock.calls[1][0] as UIMessage[]
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant'])
    const tool = (sent[1].parts as any[]).find((p) => p.type === 'tool-screenshot')
    expect(tool.output).toContain(encodeToolImageSentinel(png))
  })
})

describe('run handles', () => {
  it('aborts the stream, tools, children and pending asks together', () => {
    const h = __testing.createHandle('s1', 'r1')
    const child = new AbortController()
    h.subagents.set('sub1', child)
    const ask = vi.fn()
    h.pendingAsks.set('q1', ask)

    expect(isRunning('s1')).toBe(true)
    abortRun('s1')

    expect(h.outer.signal.aborted).toBe(true)
    expect(h.tools.signal.aborted).toBe(true)
    expect(child.signal.aborted).toBe(true)
    // Resolved as cancelled, not left hanging: the dispatch loop is awaiting it.
    expect(ask).toHaveBeenCalledWith(null)
    expect(isRunning('s1')).toBe(false)
  })

  it('answers a pending ask once and reports an unknown one', () => {
    const h = __testing.createHandle('s2', 'r2')
    const resolve = vi.fn()
    h.pendingAsks.set('q1', resolve)
    expect(answerAsk('s2', 'q1', [{ id: 'q1', selected: ['a'] }])).toBe(true)
    expect(resolve).toHaveBeenCalledOnce()
    expect(answerAsk('s2', 'q1', [])).toBe(false)
    abortRun('s2')
  })

  it('is a no-op for a session that is not running', () => {
    expect(() => abortRun('nope')).not.toThrow()
  })
})

describe('isAbortLike', () => {
  it('recognises the stop the tauri http plugin actually reports', () => {
    expect(isAbortLike(new Error('Request cancelled'))).toBe(true)
    const err = new Error('nope')
    err.name = 'AbortError'
    expect(isAbortLike(err)).toBe(true)
  })

  // A dropped socket says "connection aborted"; reporting that as a user stop
  // would hide a real failure behind a notice that says nothing went wrong.
  it('does not mistake a network failure for a stop', () => {
    expect(isAbortLike(new Error('connection aborted by peer'))).toBe(false)
  })

  it('trusts the signal over the message', () => {
    const c = new AbortController()
    c.abort()
    expect(isAbortLike(new Error('error sending request'), c.signal)).toBe(true)
  })
})

// The failure a long turn invites: while tools run locally no bytes flow, the
// peer reclaims the idle keep-alive connection, and the next step's request is
// written into a socket that is already gone. Mirrors the Rust agent's
// send_with_one_retry — retrying is safe precisely because nothing was
// received.
describe('dropped-connection retry', () => {
  it('retries a dropped send once and the step succeeds', async () => {
    let first = true
    const d = deps([textStep('done')])
    const send = d.sendStep.getMockImplementation()!
    d.sendStep.mockImplementation(async (...args) => {
      if (first) {
        first = false
        throw new Error('connection reset by peer (os error 104)')
      }
      return send(...(args as []))
    })
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
    })
    expect(out.stoppedBy).toBe('done')
    expect(d.sendStep).toHaveBeenCalledTimes(2)
  })

  it('retries exactly once, then reports the failure', async () => {
    const d = {
      ...deps([[]]),
      sendStep: vi.fn(async () => {
        throw new Error('connection reset by peer')
      }),
    }
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
    })
    expect(out.stoppedBy).toBe('error')
    expect(out.errorText).toContain('connection reset')
    expect(d.sendStep).toHaveBeenCalledTimes(2)
  })

  // An error chunk before any delta is the same dropped connection, surfaced
  // through the stream instead of a rejection — streamText reports transport
  // failures this way.
  it('retries an error chunk that arrived before anything streamed', async () => {
    const d = deps([
      [
        {
          type: 'error',
          errorText: 'connection closed before message completed',
        } as UIMessageChunk,
      ],
      textStep('done'),
    ])
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
    })
    expect(out.stoppedBy).toBe('done')
    expect(d.sendStep).toHaveBeenCalledTimes(2)
  })

  // Tokens already reached the UI; replaying the request would duplicate them.
  it('never retries once something has streamed', async () => {
    const d = deps([
      [
        ...textStep('partial'),
        {
          type: 'error',
          errorText: 'connection reset by peer',
        } as UIMessageChunk,
      ],
    ])
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
    })
    expect(out.stoppedBy).toBe('error')
    expect(d.sendStep).toHaveBeenCalledTimes(1)
  })

  it('does not retry a timeout: retrying one doubles the wait', async () => {
    const d = {
      ...deps([[]]),
      sendStep: vi.fn(async () => {
        throw new Error('error sending request: operation timed out')
      }),
    }
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
    })
    expect(out.stoppedBy).toBe('error')
    expect(d.sendStep).toHaveBeenCalledTimes(1)
  })
})

describe('isRetryableSendError', () => {
  it('recognises the stale keep-alive family and failed connects', () => {
    for (const msg of [
      'connection closed before message completed',
      'Connection reset by peer (os error 104)',
      'broken pipe',
      'connection aborted',
      'unexpected EOF during handshake',
      'connection refused',
      'error sending request for url (http://x/v1/chat/completions)',
      'TypeError: Failed to fetch',
    ]) {
      expect(isRetryableSendError(msg), msg).toBe(true)
    }
  })

  it('refuses timeouts, upstream rejections and plain errors', () => {
    for (const msg of [
      'error sending request: operation timed out',
      'Request timeout',
      '400 Bad Request: model not found',
      'boom',
    ]) {
      expect(isRetryableSendError(msg), msg).toBe(false)
    }
  })
})

describe('runTurn failure paths', () => {
  const throwingDeps = (error: unknown) => ({
    ...deps([[]]),
    sendStep: vi.fn(async () => {
      throw error
    }),
  })

  it('reports a stop as an outcome instead of throwing', async () => {
    const c = new AbortController()
    const d = throwingDeps(new Error('Request cancelled'))
    c.abort()
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: c.signal,
    })
    expect(out.stoppedBy).toBe('aborted')
    expect(out.errorText).toBeUndefined()
  })

  it('reports a transport failure as an outcome, message intact', async () => {
    const d = throwingDeps(new Error('error sending request for url (…)'))
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
    })
    expect(out.stoppedBy).toBe('error')
    expect(out.errorText).toContain('error sending request')
    // Nothing to replay: the model never answered, so no assistant turn exists.
    expect(out.messages).toHaveLength(1)
  })

  // An assistant message with no parts is a turn the model never took, and the
  // next request would replay it as one.
  it('appends no assistant message for a step that produced nothing', async () => {
    const d = deps([[{ type: 'error', errorText: 'boom' } as UIMessageChunk]])
    const out = await runTurn({
      messages: [user('hi')],
      deps: d,
      signal: new AbortController().signal,
    })
    expect(out.stoppedBy).toBe('error')
    expect(out.messages).toHaveLength(1)
  })
})

describe('runTurn steering', () => {
  const lengthText = (text: string): UIMessageChunk[] => [
    ...textStep(text),
    { type: 'finish', finishReason: 'length' } as UIMessageChunk,
  ]
  const textsOf = (m: UIMessage) =>
    (m.parts as { type: string; text?: string }[])
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
  // A queue the page would drain: `take` empties it, `wait` resolves once it
  // has something or the signal aborts.
  const queueOf = (initial: string[] = []) => {
    const items = [...initial]
    const waiters: (() => void)[] = []
    return {
      items,
      push(text: string) {
        items.push(text)
        for (const w of waiters.splice(0)) w()
      },
      steering: {
        take: vi.fn(() => (items.length ? [items.splice(0).join('\n\n')] : [])),
        pending: () => items.length > 0,
        wait: vi.fn(
          (signal: AbortSignal) =>
            new Promise<void>((resolve) => {
              if (items.length || signal.aborted) return resolve()
              waiters.push(resolve)
              signal.addEventListener('abort', () => resolve(), { once: true })
            })
        ),
      },
    }
  }

  it('delivers a queued message after the tool step, as a plain user turn', async () => {
    const d = deps([toolStep('read'), textStep('done')])
    const q = queueOf()
    d.dispatch.mockImplementation(async () => {
      q.push('also check b.txt')
      return { output: 'ok' }
    })
    const out = await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: { ...d, steering: q.steering },
    })
    expect(out.stoppedBy).toBe('done')
    const sent = d.sendStep.mock.calls[1][0] as UIMessage[]
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(textsOf(sent[2])).toEqual(['also check b.txt'])
    // The history the run returns is the one the model saw.
    expect(out.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ])
  })

  // The question is unanswered at step 0: a second user message there would
  // be collapsed into the first by the transport.
  it('does not deliver before the first step has answered', async () => {
    const d = deps([textStep('answer')])
    const q = queueOf(['typed early'])
    const out = await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: { ...d, steering: q.steering },
    })
    expect(out.stoppedBy).toBe('done')
    expect(q.steering.take).not.toHaveBeenCalled()
    expect(q.items).toEqual(['typed early'])
  })

  it('folds a ping delivered in the same step into the steered message', async () => {
    const d = deps([toolStep('read'), textStep('done')])
    const q = queueOf()
    const pings: string[] = []
    d.dispatch.mockImplementation(async () => {
      q.push('and b')
      pings.push("Subagent 'researcher' finished")
      return { output: 'ok' }
    })
    await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: {
        ...d,
        steering: q.steering,
        inbox: {
          take: () => pings.splice(0),
          pending: () => pings.length > 0,
          wait: async () => {},
        },
      },
    })
    const sent = d.sendStep.mock.calls[1][0] as UIMessage[]
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(textsOf(sent[2])).toEqual([
      'and b',
      "<SYSTEM>\nSubagent 'researcher' finished\n</SYSTEM>",
    ])
  })

  it('wakes a run parked on a subagent when a message is queued', async () => {
    const d = deps([textStep('dispatched'), textStep('noted')])
    const q = queueOf()
    let running = 1
    let waits = 0
    const out = await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: {
        ...d,
        steering: q.steering,
        inbox: {
          take: () => [],
          pending: () => running > 0,
          wait: () => {
            waits += 1
            // The child is still going the first time; the user types.
            if (waits === 1) {
              q.push('use the cache')
              return new Promise<void>(() => {})
            }
            running = 0
            return Promise.resolve()
          },
        },
      },
    })
    expect(out.stoppedBy).toBe('done')
    expect(d.sendStep).toHaveBeenCalledTimes(2)
    const sent = d.sendStep.mock.calls[1][0] as UIMessage[]
    expect(textsOf(sent[sent.length - 1])).toEqual(['use the cache'])
  })

  // Woken for a message that is gone by the time it looks (the chip was
  // removed): it parks again instead of repeating the same request.
  it('parks again when the message that woke it is no longer there', async () => {
    const d = deps([textStep('dispatched'), textStep('reacted')])
    const pings: string[] = []
    let running = 1
    let steerWaits = 0
    const out = await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: {
        ...d,
        steering: {
          take: () => [],
          pending: () => false,
          wait: async () => {
            steerWaits += 1
            if (steerWaits > 1) await new Promise<void>(() => {})
          },
        },
        inbox: {
          take: () => pings.splice(0),
          pending: () => pings.length > 0 || running > 0,
          // The child finishes after the empty wake.
          wait: () =>
            new Promise<void>((resolve) =>
              setTimeout(() => {
                pings.push("Subagent 'researcher' finished")
                running = 0
                resolve()
              }, 10)
            ),
        },
      },
    })
    expect(out.stoppedBy).toBe('done')
    expect(steerWaits).toBe(2)
    // One request per answer: the empty wake sent nothing.
    expect(d.sendStep).toHaveBeenCalledTimes(2)
  })

  // A cut-off reply is not an answer a message can follow: the queue waits
  // (the page holds it), and the park waits on the subagent alone.
  it('does not deliver after a step cut off at the length limit', async () => {
    const d = deps([lengthText('dispatched'), textStep('reacted')])
    const q = queueOf(['typed'])
    const pings: string[] = []
    let running = 1
    const out = await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: {
        ...d,
        steering: q.steering,
        inbox: {
          take: () => pings.splice(0),
          pending: () => pings.length > 0 || running > 0,
          wait: async () => {
            pings.push("Subagent 'researcher' finished")
            running = 0
          },
        },
      },
    })
    expect(out).toMatchObject({ stoppedBy: 'done', cutOff: true })
    expect(q.steering.take).not.toHaveBeenCalled()
    expect(q.steering.wait).not.toHaveBeenCalled()
  })

  // The transport strips a whitespace-only answer, so the run does not keep
  // it either: the ping folds into the question instead of becoming a second
  // user message in a row, which would drop the question.
  it('keeps no whitespace-only answer, so a ping folds into the question', async () => {
    const d = deps([textStep('  '), textStep('here')])
    const pings: string[] = []
    let running = 1
    await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: {
        ...d,
        inbox: {
          take: () => pings.splice(0),
          pending: () => pings.length > 0 || running > 0,
          wait: async () => {
            pings.push("Subagent 'researcher' finished")
            running = 0
          },
        },
      },
    })
    const sent = d.sendStep.mock.calls[1][0] as UIMessage[]
    expect(sent.map((m) => m.role)).toEqual(['user'])
    expect(textsOf(sent[0])).toEqual([
      'go',
      "<SYSTEM>\nSubagent 'researcher' finished\n</SYSTEM>",
    ])
  })

  // A later step that is not cut off does not reopen the run to the queue:
  // the page holds it once the run ends.
  it('does not deliver after a length stop even when a later step follows', async () => {
    const d = deps([lengthText('dispatched'), toolStep('read'), textStep('done')])
    const q = queueOf(['typed'])
    const pings: string[] = []
    let running = 1
    const out = await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: {
        ...d,
        steering: q.steering,
        inbox: {
          take: () => pings.splice(0),
          pending: () => pings.length > 0 || running > 0,
          wait: async () => {
            pings.push("Subagent 'researcher' finished")
            running = 0
          },
        },
      },
    })
    expect(out).toMatchObject({ stoppedBy: 'done', cutOff: true })
    expect(d.sendStep).toHaveBeenCalledTimes(3)
    expect(q.steering.take).not.toHaveBeenCalled()
    expect(q.items).toEqual(['typed'])
  })

  // With no step left to send it in, a message would only end the park early
  // and leave the subagent's answer behind.
  it('does not wake for a message on the last allowed step', async () => {
    const d = deps([textStep('dispatched'), textStep('noted')])
    const q = queueOf(['typed'])
    const pings: string[] = []
    let running = 1
    const out = await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      maxSteps: 1,
      deps: {
        ...d,
        steering: q.steering,
        inbox: {
          take: () => pings.splice(0),
          pending: () => pings.length > 0 || running > 0,
          wait: async () => {
            pings.push("Subagent 'researcher' finished")
            running = 0
          },
        },
      },
    })
    expect(out.stoppedBy).toBe('steps')
    expect(q.steering.wait).not.toHaveBeenCalled()
    expect(q.items).toEqual(['typed'])
  })

  // Both waits get the park's signal, which aborts as the park ends, so the
  // losing one does not stay subscribed for the rest of the run.
  it('ends both waits with the park', async () => {
    const d = deps([textStep('dispatched'), textStep('noted')])
    const q = queueOf()
    const signals: AbortSignal[] = []
    let running = 1
    await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: {
        ...d,
        steering: q.steering,
        inbox: {
          take: () => [],
          pending: () => running > 0,
          wait: (signal) => {
            signals.push(signal)
            if (signals.length === 1) {
              setTimeout(() => q.push('use the cache'), 0)
              return new Promise<void>(() => {})
            }
            running = 0
            return Promise.resolve()
          },
        },
      },
    })
    expect(signals[0].aborted).toBe(true)
    expect(q.steering.wait.mock.calls[0][0].aborted).toBe(true)
  })

  // The blank answer to the first message is not kept, so the second does not
  // follow it as a second user turn in a row: it waits, and the ping that
  // resumes the run folds into the first.
  it('does not deliver a second message after a whitespace-only answer', async () => {
    const d = deps([toolStep('read'), textStep('  '), textStep('done')])
    const q = queueOf()
    const pings: string[] = []
    let running = 1
    d.dispatch.mockImplementation(async () => {
      q.push('first')
      return { output: 'ok' }
    })
    await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: {
        ...d,
        steering: q.steering,
        inbox: {
          take: () => pings.splice(0),
          pending: () => pings.length > 0 || running > 0,
          wait: async () => {
            q.push('second')
            pings.push("Subagent 'researcher' finished")
            running = 0
          },
        },
      },
    })
    expect(d.sendStep).toHaveBeenCalledTimes(3)
    const sent = d.sendStep.mock.calls[2][0] as UIMessage[]
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(textsOf(sent[2])).toEqual([
      'first',
      "<SYSTEM>\nSubagent 'researcher' finished\n</SYSTEM>",
    ])
    expect(q.items).toEqual(['second'])
  })

  // The transport keeps an answer whose reasoning is not blank, so the run
  // keeps it too, and a message can follow it.
  it('keeps a whitespace answer that carries reasoning', async () => {
    const d = deps([
      [
        { type: 'reasoning-delta', id: 'r', delta: 'thinking' } as UIMessageChunk,
        ...textStep(' '),
      ],
    ])
    const out = await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: d,
    })
    expect(out.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
  })

  it('returns its own history when the loop faults after a steered message', async () => {
    const d = deps([toolStep('read'), textStep('done')])
    const q = queueOf()
    d.dispatch.mockImplementation(async () => {
      q.push('and b')
      return { output: 'ok' }
    })
    let steps = 0
    d.onStep.mockImplementation(() => {
      if (++steps === 2) throw new Error('boom')
    })
    const out = await runTurn({
      messages: [user('go')],
      signal: new AbortController().signal,
      deps: { ...d, steering: q.steering },
    })
    expect(out).toMatchObject({ stoppedBy: 'error', errorText: 'boom' })
    expect(out.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ])
  })
})
