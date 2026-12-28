import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { AddressInfo } from 'node:net'

/**
 * A minimal OpenAI-compatible server, so the chat spec can exercise the real
 * send/stream/persist loop without a real model.
 *
 * The alternative -- driving llamacpp -- means a multi-gigabyte download, minutes
 * per run, and a different backend on every architecture. This is deterministic,
 * takes milliseconds, and is byte-identical on macOS, Linux and both Windows
 * targets. It deliberately does NOT cover llamacpp; that needs its own
 * platform-specific test.
 *
 * It works from Node because the request is put on the wire by Rust rather than
 * by the webview's own network stack -- the call is made from webview JS, but
 * getRuntimeFetch() hands it tauri-plugin-http's fetch
 * (web-app/src/lib/model-factory.ts), and providers/tauri.ts fetches the model
 * list the same way. So this sees an ordinary HTTP client -- no CORS, no
 * preflight -- and the capability set already allows http://*:*.
 *
 * The permissive CORS headers and the OPTIONS branch below are therefore not
 * needed by the suite. They are there so that pointing a browser-hosted dev
 * build at this server also works, which costs three headers and saves the
 * confusion of a preflight failing against a server that looks fine from Tauri.
 */

/** The model id the spec types into the Add Model combobox. */
export const MOCK_MODEL_ID = 'jan-e2e-mock'

/**
 * Prefixed onto the echoed prompt. The echo is the point: asserting the reply
 * contains prefix + the text that was typed proves the prompt travelled all the
 * way to the server and the response travelled all the way back, rather than
 * just proving that *some* text rendered.
 */
export const MOCK_REPLY_PREFIX = 'mock reply to: '

/**
 * What the non-streaming branch answers, which is the thread-title summarizer.
 * Plain ASCII words on purpose: cleanTitle()
 * (web-app/src/lib/thread-title-summarizer.ts) strips everything outside
 * [\p{L}\p{N}\s], caps at 10 words, and returns null under 2 characters -- so
 * punctuation here would silently change what the sidebar shows.
 */
export const MOCK_TITLE = 'Mock Thread Title'

export type MockOptions = {
  /**
   * What `GET /v1/models` advertises, and so what a spec types into Add Model.
   *
   * Worth overriding when a second spec configures a second provider: both
   * providers stay in the profile (nothing deletes the first), and the chat
   * model dropdown keys its option testid on the model id alone
   * (DropdownModelProvider.tsx), so two providers offering the same id put two
   * matching elements on the page and `model-option-<id>` stops identifying one.
   */
  modelId?: string
  /**
   * Milliseconds to wait between streamed chunks.
   *
   * The default of 0 flushes the whole reply as fast as the socket takes it,
   * which is what a spec asserting on the finished text wants. A spec that has
   * to act on a reply *while it is still streaming* -- pressing stop -- needs
   * the stream to outlive the round trip that clicks the button, and this is
   * the only knob that makes that deterministic rather than a race against
   * loopback.
   */
  chunkDelayMs?: number
}

/**
 * The typed content parts of one streaming completion's last user message, as
 * the server saw them on the wire.
 *
 * A plain-text turn has `content` as a string, which is reported as a single
 * `text` part so every entry has the same shape. Image URLs are summarised
 * rather than stored: a data URL for a 1.5MB image is 2MB of base64, which
 * nobody wants in an assertion diff.
 */
export type MockUserParts = {
  /** `type` of every content part, in order (`text`, `image_url`, ...). */
  partTypes: string[]
  /** One entry per `image_url` part. */
  imageParts: Array<{
    /** The URL starts with `data:image/`. */
    isDataImageUrl: boolean
    /** The URL contains `;base64,`, i.e. it is inline base64, not a link. */
    hasBase64Marker: boolean
    /** Length of the whole URL string, in characters. */
    urlLength: number
    decodedBytes: number
    isValidPngDataUrl: boolean
  }>
}

/** A tool the model should ask for, and what it should pass. */
export type MockToolCall = { name: string; args: Record<string, unknown> }

export type MockOpenAI = {
  /** Feed this to the Add Provider dialog verbatim. */
  baseUrl: string
  /** What this instance advertises; echoes back `modelId`, or the default. */
  modelId: string
  /**
   * How long the server pauses between streamed chunks, from now on.
   *
   * Writable, and read fresh for every chunk, so one test can slow the stream
   * down and the next can put it back without standing up a second server on a
   * second port and reconfiguring a second provider to reach it. The stop test
   * is the only caller: everything else wants a reply that has already finished
   * by the time it is asserted on.
   */
  chunkDelayMs: number
  /**
   * The last user turn of every *streaming* completion asked for so far, oldest
   * first. Live -- read it again to see later requests.
   *
   * This is how a spec tells "the UI re-rendered something it already had" from
   * "the UI asked the model again", which is the whole of what Regenerate
   * claims to do and is invisible from the DOM: a regenerated reply to an
   * unchanged prompt is byte-identical to the one it replaced. Title-summarizer
   * calls are deliberately excluded -- they are not conversation turns, and
   * they fire on a schedule of their own.
   */
  streamedPrompts: string[]
  /**
   * The typed content parts of the last user message of every *streaming*
   * completion, oldest first, index-aligned with `streamedPrompts`. Live.
   *
   * It exists for the same reason `streamedPrompts` does: whether an attached
   * image really went out as an inline base64 data URL is not observable in the
   * DOM, and the echo reply only ever repeats the text.
   */
  streamedUserParts: MockUserParts[]
  /**
   * The system prompt of every *streaming* completion, oldest first and
   * index-aligned with `streamedPrompts`; '' when a request carried none. Live.
   */
  streamedSystemPrompts: string[]
  /**
   * The text of every tool result sent back to the model, in the order the
   * requests carrying them arrived. Live. A request repeats the whole history,
   * so only results after the last user turn are recorded.
   */
  toolResults: string[]
  /**
   * While set, every streaming completion that is not already answering a tool
   * result asks for this tool instead of echoing. The name must match a tool
   * the request offers, or the mock answers 400: calling a tool the app never
   * advertised would test nothing a real model can do.
   */
  toolCall: MockToolCall | undefined
  /**
   * While set, every streaming completion is refused with this status and
   * message. Prefer a 4xx: the AI SDK retries 5xx and 429 with a backoff.
   */
  failWith: { status: number; message: string } | undefined
  close: () => Promise<void>
}

type ChatMessage = {
  role?: string
  content?: unknown
}

/**
 * The last user turn, as plain text.
 *
 * `content` is a string on the simple path but an array of typed parts once the
 * AI SDK has anything structured to send, so handle both rather than assuming.
 */
function lastUserText(messages: ChatMessage[]): string {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user')
  const content = lastUser?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && 'text' in part
          ? String((part as { text: unknown }).text)
          : ''
      )
      .join('')
  }
  return ''
}

/** A message's text, whether it is a bare string or typed parts. */
function textOf(message: ChatMessage | undefined): string {
  return message ? lastUserText([{ ...message, role: 'user' }]) : ''
}

/** Results of the tool calls made since the last user turn. */
function pendingToolResults(messages: ChatMessage[]): string[] {
  const lastUser = messages.map((m) => m.role).lastIndexOf('user')
  return messages
    .slice(lastUser + 1)
    .filter((m) => m.role === 'tool')
    .map(textOf)
}

/** Summarise the typed parts of the last user turn; see MockUserParts. */
function lastUserParts(messages: ChatMessage[]): MockUserParts {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user')
  const content = lastUser?.content
  if (typeof content === 'string') {
    return { partTypes: ['text'], imageParts: [] }
  }
  const parts = Array.isArray(content) ? content : []
  const partTypes: string[] = []
  const imageParts: MockUserParts['imageParts'] = []
  for (const part of parts) {
    const p = (part ?? {}) as { type?: unknown; image_url?: unknown }
    partTypes.push(String(p.type))
    if (p.type !== 'image_url') continue
    // OpenAI's shape is { image_url: { url } }; tolerate a bare string too.
    const raw = p.image_url
    const url =
      typeof raw === 'string'
        ? raw
        : String((raw as { url?: unknown } | undefined)?.url ?? '')
    const payload = url.split(',')[1] ?? ''
    const decoded = Buffer.from(payload, 'base64')
    imageParts.push({
      decodedBytes: decoded.length,
      isValidPngDataUrl:
        url.startsWith('data:image/png;base64,') &&
        decoded.toString('base64') === payload &&
        decoded
          .subarray(0, 8)
          .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
      isDataImageUrl: url.startsWith('data:image/'),
      hasBase64Marker: url.includes(';base64,'),
      urlLength: url.length,
    })
  }
  return { partTypes, imageParts }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
  })
  res.end(body)
}

const completionId = 'chatcmpl-jan-e2e'

/** Resolves after `ms`; used only to pace a deliberately slow stream. */
function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Stream the echo back as SSE, in several chunks.
 *
 * Several and not one: a single blob would pass even if the webview only ever
 * rendered a whole response, which is precisely the part of the pipeline worth
 * covering. The trailing usage-only chunk is what OpenAI emits under
 * stream_options.include_usage, which model-factory.ts sets (includeUsage: true).
 *
 * Bails out the moment the socket is gone. Two callers destroy it: the app,
 * when a spec presses stop (tauri-plugin-http aborts the request), and close()
 * below. Without the check a stopped stream goes on writing into a dead
 * response for the rest of its chunk budget, and with a chunkDelayMs set that
 * is long enough to outlive the test that pressed stop -- so the abort would
 * look like it worked while the server disagreed.
 */
async function streamCompletion(
  res: ServerResponse,
  reply: string,
  modelId: string,
  chunkDelay: () => number
) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  })

  const created = Math.floor(Date.now() / 1000)
  const gone = () => res.destroyed || res.writableEnded
  const chunk = (delta: Record<string, unknown>, finish: string | null) =>
    res.write(
      `data: ${JSON.stringify({
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: modelId,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`
    )

  chunk({ role: 'assistant', content: '' }, null)
  // Words, not characters: enough pieces to be a real stream, few enough to keep
  // the transcript readable when a run is being debugged with logLevel debug.
  for (const piece of reply.match(/\S+\s*/g) ?? [reply]) {
    if (gone()) return
    chunk({ content: piece }, null)
    const pause = chunkDelay()
    if (pause > 0) await sleep(pause)
  }
  if (gone()) return
  chunk({}, 'stop')

  res.write(
    `data: ${JSON.stringify({
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model: modelId,
      choices: [],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })}\n\n`
  )
  res.write('data: [DONE]\n\n')
  res.end()
}

/** Stream a single tool call, in the shape OpenAI sends one. */
function streamToolCall(
  res: ServerResponse,
  call: MockToolCall,
  callId: string,
  modelId: string
) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Access-Control-Allow-Origin': '*',
  })
  const chunk = (delta: Record<string, unknown>, finish: string | null) =>
    res.write(
      `data: ${JSON.stringify({
        id: completionId,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: modelId,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`
    )
  chunk(
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          index: 0,
          id: callId,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        },
      ],
    },
    null
  )
  chunk({}, 'tool_calls')
  res.write('data: [DONE]\n\n')
  res.end()
}

/** Everything a request reads or records, shared with the returned handle. */
type MockState = Pick<
  MockOpenAI,
  | 'modelId'
  | 'chunkDelayMs'
  | 'streamedPrompts'
  | 'streamedUserParts'
  | 'streamedSystemPrompts'
  | 'toolResults'
  | 'toolCall'
  | 'failWith'
>

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  state: MockState
) {
  const { modelId } = state
  const url = req.url ?? '/'

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    })
    res.end()
    return
  }

  // Asked for by useProviderModels -> providers/tauri.ts fetchModelsFromProvider,
  // which GETs `${base_url}/models` the moment the Add Model dialog opens. Answer
  // it or that dialog renders an error state instead of a model list.
  if (req.method === 'GET' && url.startsWith('/v1/models')) {
    sendJson(res, 200, {
      object: 'list',
      data: [
        {
          id: modelId,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'jan-e2e',
        },
      ],
    })
    return
  }

  if (req.method === 'POST' && url.startsWith('/v1/chat/completions')) {
    const raw = await readBody(req)
    let body: {
      stream?: boolean
      messages?: ChatMessage[]
      tools?: Array<{ function?: { name?: string } }>
    } = {}
    try {
      body = JSON.parse(raw)
    } catch {
      sendJson(res, 400, { error: { message: `unparseable body: ${raw}` } })
      return
    }

    // Chat always streams (streamText). The only non-streaming caller is the
    // thread-title summarizer, which goes through generateText -- so `stream`
    // is what tells the two apart, and the title must be fixed for the sidebar
    // assertion to be deterministic.
    if (!body.stream) {
      sendJson(res, 200, {
        id: completionId,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: modelId,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: MOCK_TITLE },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
      return
    }

    const messages = body.messages ?? []
    const prompt = lastUserText(messages)
    // Recorded before the reply is written, so a spec that counts requests sees
    // this one even if the stream it opens is aborted halfway through.
    state.streamedPrompts.push(prompt)
    state.streamedUserParts.push(lastUserParts(messages))
    state.streamedSystemPrompts.push(
      textOf(messages.find((m) => m.role === 'system'))
    )

    if (state.failWith) {
      const { status, message } = state.failWith
      sendJson(res, status, { error: { message, type: 'e2e_mock_error' } })
      return
    }

    const results = pendingToolResults(messages)
    state.toolResults.push(...results)
    if (state.toolCall && results.length === 0) {
      const offered = (body.tools ?? []).map((tool) => tool.function?.name)
      if (!offered.includes(state.toolCall.name)) {
        sendJson(res, 400, {
          error: {
            message:
              `jan e2e mock was told to call ${state.toolCall.name}, but the ` +
              `request only offered: ${offered.join(', ') || 'no tools'}`,
          },
        })
        return
      }
      // Unique per call: the app keys approvals and results on this id.
      const callId = `call_e2e_${state.streamedPrompts.length}`
      streamToolCall(res, state.toolCall, callId, modelId)
      return
    }

    await streamCompletion(
      res,
      MOCK_REPLY_PREFIX + prompt,
      modelId,
      () => state.chunkDelayMs
    )
    return
  }

  // Loud on purpose. A silent 404 here surfaces much later as an empty message
  // bubble, and the path is the only clue about which call was missed.
  sendJson(res, 404, {
    error: { message: `jan e2e mock has no route for ${req.method} ${url}` },
  })
}

/**
 * Start the mock on a free loopback port.
 *
 * Port 0 rather than a fixed one so two runs -- or a run alongside a developer's
 * own server -- cannot collide; the caller reads the real port back off the
 * returned baseUrl.
 *
 * Start it in the spec's before() and close it in after(): an open listener keeps
 * the wdio worker's event loop alive and the run never exits.
 */
export function startMockOpenAI(
  options: MockOptions = {}
): Promise<MockOpenAI> {
  // The handle returned below *is* this object, so assigning to it mid-spec
  // changes the next request (or chunk), not only the next server.
  const state: MockState = {
    modelId: options.modelId ?? MOCK_MODEL_ID,
    chunkDelayMs: options.chunkDelayMs ?? 0,
    streamedPrompts: [],
    streamedUserParts: [],
    streamedSystemPrompts: [],
    toolResults: [],
    toolCall: undefined,
    failWith: undefined,
  }

  const server: Server = createServer((req, res) => {
    handle(req, res, state).catch((error) => {
      if (res.headersSent) {
        res.end()
        return
      }
      sendJson(res, 500, { error: { message: String(error) } })
    })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve(
        Object.assign(state, {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          close: () =>
            new Promise<void>((done, fail) => {
              // closeAllConnections() first: close() only stops new connections
              // and waits for live ones, and tauri-plugin-http keeps its sockets
              // alive, so without this the callback never fires and the worker
              // hangs.
              server.closeAllConnections()
              server.close((error) => (error ? fail(error) : done()))
            }),
        })
      )
    })
  })
}
