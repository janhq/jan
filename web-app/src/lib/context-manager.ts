import type { UIMessage } from '@ai-sdk/react'
import { generateText, type LanguageModel, type ToolSet } from 'ai'
import { stripToolImageSentinels } from './tool-image-sentinel'

/**
 * Approximate token count using a character-based heuristic.
 *
 * On average, 1 token ≈ 4 characters for English text across most
 * tokenizers (GPT, Claude, etc.). This is intentionally conservative
 * so the trimmer leaves a safety margin.
 */
const CHARS_PER_TOKEN = 3.5

export function estimateTokens(text: string): number {
  if (!text) return 0
  return Math.ceil(text.length / CHARS_PER_TOKEN)
}

/**
 * Share of the model's context window a single tool result may occupy.
 *
 * One result should never crowd out the conversation that gives it meaning, so
 * this is deliberately a minority of the window: enough for a substantial page
 * or file, far short of the whole budget.
 */
const TOOL_OUTPUT_FRACTION_OF_CONTEXT = 0.25

/**
 * Per-tool-result character budget derived from the active model's context
 * window, so a bigger window earns a proportionally bigger allowance instead of
 * being held to one hardcoded number.
 *
 * Returns `undefined` when the window is unknown - remote providers often don't
 * report one - leaving the user's configured cap in sole charge.
 */
export function deriveToolOutputCap(
  contextWindowTokens: number | undefined
): number | undefined {
  if (!contextWindowTokens || contextWindowTokens <= 0) return undefined
  return Math.floor(
    contextWindowTokens * CHARS_PER_TOKEN * TOOL_OUTPUT_FRACTION_OF_CONTEXT
  )
}

/**
 * A later result of a step is never handed less than this share of the
 * per-result cap, so a step whose first results spent its allowance still
 * shows the model what its remaining calls returned.
 */
const TOOL_STEP_MIN_SHARE_DIVISOR = 8

/** Characters of text a tool result puts into the conversation. */
export function toolOutputChars(output: unknown): number {
  if (typeof output === 'string') return output.length
  if (!Array.isArray(output)) return 0
  let chars = 0
  for (const item of output) {
    const text = (item as { type?: unknown; text?: unknown } | null)
    if (text?.type === 'text' && typeof text.text === 'string') {
      chars += text.text.length
    }
  }
  return chars
}

/**
 * Character budget for the results of one step's tool calls.
 *
 * `deriveToolOutputCap` bounds each result, but a step that fans out to
 * several calls (three pages fetched at once) adds them all to the history
 * together, so the step shares the same allowance: each call is offered what
 * the step has left, and never less than a small share of the cap.
 */
export function createToolStepBudget(contextWindowTokens: number | undefined) {
  const cap = deriveToolOutputCap(contextWindowTokens)
  let left = cap ?? 0
  return {
    /** The character cap for the next call, or `undefined` when the window
     * is unknown and the user's configured cap alone applies. */
    next(): number | undefined {
      if (cap === undefined) return undefined
      return Math.max(Math.floor(cap / TOOL_STEP_MIN_SHARE_DIVISOR), left)
    },
    /** Charge a finished call's result to the step. */
    spend(output: unknown): void {
      left = Math.max(0, left - toolOutputChars(output))
    },
  }
}

/**
 * What one tool-result image costs the model. Vision encoders turn an image
 * into a roughly fixed number of tokens, not one per base64 character, so
 * counting the characters would put a 1 MB screenshot at hundreds of thousands
 * of tokens and evict the user's question from the window.
 */
const TOOL_IMAGE_TOKENS = 2_000
const TOOL_IMAGE_STAND_IN = 'x'.repeat(
  Math.ceil(TOOL_IMAGE_TOKENS * CHARS_PER_TOKEN)
)

function messageToText(message: UIMessage): string {
  const parts: string[] = []
  for (const part of message.parts) {
    if (part.type === 'text') {
      parts.push(part.text)
    } else if (part.type === 'reasoning') {
      // Reasoning goes back to the provider with the history unless the user
      // strips it, and a thinking model writes thousands of tokens of it per
      // step: left out, the estimate misses a large share of an agentic turn.
      parts.push(part.text)
    } else if (part.type === 'dynamic-tool' || part.type.startsWith('tool-')) {
      // Swap each image's base64 for a stand-in of `TOOL_IMAGE_TOKENS`. An
      // image takes two forms in a tool output: an MCP `{ type: 'image',
      // data }` item and an inline tool image sentinel inside a string.
      parts.push(
        JSON.stringify(part, function (this: { type?: unknown }, key, value) {
          if (typeof value !== 'string') return value
          if (key === 'data' && this.type === 'image') return TOOL_IMAGE_STAND_IN
          return stripToolImageSentinels(value, TOOL_IMAGE_STAND_IN)
        })
      )
    }
  }

  const metadata = message.metadata as
    | { inline_file_contents?: Array<{ name?: string; content?: string }> }
    | undefined
  if (Array.isArray(metadata?.inline_file_contents)) {
    for (const file of metadata.inline_file_contents) {
      if (file?.content) {
        parts.push(`File: ${file.name || 'attachment'}\n${file.content}`)
      }
    }
  }

  return parts.join('\n')
}

export function estimateMessageTokens(message: UIMessage): number {
  const text = messageToText(message)
  // Add a small overhead per message for role/formatting tokens
  return estimateTokens(text) + 4
}

/**
 * Most the estimate is scaled up by. The characters-per-token heuristic runs
 * low on code, JSON and non-English text; past this the mismatch is more
 * likely a usage report that does not describe the prompt (a provider summing
 * the steps of a turn) than a tokenizer that dense.
 */
const MAX_TOKEN_CALIBRATION = 3

/**
 * How far the estimate undercounts this conversation, from the usage the
 * provider reported for the newest completed turn: its prompt and reply
 * against the estimate for the same messages. A turn is completed when a user
 * message follows it, so the reply's tool results are all in the prompt that
 * was billed. Never below 1, so a summary sent in place of older messages
 * (which bills less than they estimate) cannot loosen the budget, and 1 when
 * no turn reported usage.
 */
export function estimateCalibration(
  messages: readonly UIMessage[],
  overheadTokens: number = 0
): number {
  for (let i = messages.length - 2; i >= 0; i--) {
    if (messages[i].role !== 'assistant' || messages[i + 1].role !== 'user') {
      continue
    }
    const usage = (
      messages[i].metadata as { usage?: { totalTokens?: unknown } } | undefined
    )?.usage
    const billed = usage?.totalTokens
    if (typeof billed !== 'number' || billed <= 0) continue
    const estimated =
      estimateConversationTokens(messages.slice(0, i + 1)) + overheadTokens
    if (estimated <= 0) return 1
    return Math.min(MAX_TOKEN_CALIBRATION, Math.max(1, billed / estimated))
  }
  return 1
}

/** Tokens a whole conversation already occupies in the context window. */
export function estimateConversationTokens(
  messages: readonly UIMessage[] | undefined
): number {
  return (messages ?? []).reduce(
    (sum, message) => sum + estimateMessageTokens(message),
    0
  )
}

/**
 * Tokens the tool definitions sent with a request occupy beside the prompt.
 * A handful of MCP servers adds several thousand tokens of schemas, and
 * leaving them out lets a request overflow the budget it thinks it respects
 * (the agent's `estimate_request_tokens` counts them for the same reason).
 */
export function estimateToolSchemaTokens(tools: ToolSet | undefined): number {
  let tokens = 0
  for (const [name, tool] of Object.entries(tools ?? {})) {
    const schema = tool.inputSchema as { jsonSchema?: unknown } | undefined
    tokens += estimateTokens(
      JSON.stringify({
        name,
        description: tool.description,
        parameters: schema?.jsonSchema,
      })
    )
  }
  return tokens
}

const TOOL_RESPONSE_ONLY = /^<tool_response>[\s\S]*<\/tool_response>$/

/**
 * A "genuine" user query is a user-role message with non-empty text that isn't
 * entirely a <tool_response> wrapper. Qwen3.5+ chat templates raise
 * "No user query found in messages" when none survives, so the trimmer keeps
 * the newest one and the transport refuses to send a window without any.
 */
export function isGenuineUserQuery(message: UIMessage): boolean {
  if (message.role !== 'user') return false
  const text = (message.parts ?? [])
    .map((p) => (p.type === 'text' ? (p.text ?? '') : ''))
    .join('')
    .trim()
  return text.length > 0 && !TOOL_RESPONSE_ONLY.test(text)
}

export interface ContextManagerConfig {
  maxContextTokens: number
  maxOutputTokens: number
  autoCompact: boolean
}

export interface TrimResult {
  messages: UIMessage[]
  trimmedCount: number
  compactedSummary?: string
}

const isToolPart = (part: UIMessage['parts'][number]): boolean =>
  part.type === 'dynamic-tool' || part.type.startsWith('tool-')

/**
 * Replaces a tool result cleared to fit the window. The call itself (its name
 * and input) stays, so the model can see the work was done. The note says the
 * result cannot come back: told it may repeat the call when it needs the
 * result, a model working on that result repeats it, the repeat is cleared in
 * turn, and the turn loops.
 */
export function clearedToolOutputNote(tokens: number): string {
  return `[Tool result cleared to save context (about ${tokens} tokens): it no longer fits in the context window. The call ran. Do not run it again to get the same content; continue with what is still in the conversation, or fetch only a specific part that is missing.]`
}

/**
 * Clear tool results, oldest first, until the messages fit `inputBudget` or
 * none is left to clear. The newest message keeps its results: they are what
 * the model is about to read. Returns the messages unchanged when they fit;
 * a cleared message is a new object with the same id.
 */
function clearStaleToolOutputs(
  messages: UIMessage[],
  inputBudget: number
): UIMessage[] {
  let total = estimateConversationTokens(messages)
  if (total <= inputBudget) return messages
  const out = [...messages]
  for (let i = 0; i < out.length - 1 && total > inputBudget; i++) {
    const message = out[i]
    if (!message.parts?.some(isToolPart)) continue
    const before = estimateMessageTokens(message)
    const parts = message.parts.map((part) => {
      const tool = part as { state?: unknown; output?: unknown }
      if (!isToolPart(part) || tool.state !== 'output-available') return part
      if (typeof tool.output === 'string' && tool.output.startsWith('[Tool result cleared')) {
        return part
      }
      const tokens = estimateTokens(JSON.stringify(tool.output ?? ''))
      return { ...part, output: clearedToolOutputNote(tokens) } as typeof part
    })
    const cleared = { ...message, parts }
    total += estimateMessageTokens(cleared) - before
    out[i] = cleared
  }
  return out
}

/**
 * Trim messages to fit within the context budget.
 *
 * Strategy:
 * 1. Always keep the system prompt (counted separately) and the most recent message
 * 2. Clear older tool results first, leaving a note in their place: they are
 *    the bulk of an agentic history, and the calls stay readable
 * 3. Walk backwards from the newest message, accumulating tokens
 * 4. Drop the oldest messages that don't fit
 * 5. Never drop the newest user query: keep it with the newest messages after
 *    it that still fit, so the window always holds the question being answered
 */
export function trimMessages(
  messages: UIMessage[],
  config: ContextManagerConfig,
  systemPromptTokens: number = 0
): TrimResult {
  const { maxContextTokens, maxOutputTokens } = config

  if (maxContextTokens <= 0) {
    return { messages, trimmedCount: 0 }
  }

  // A budget at or below zero still goes through the walk below: it keeps only
  // the newest message, and the query step after it adds the question back.
  const inputBudget = maxContextTokens - maxOutputTokens - systemPromptTokens

  const original = messages
  messages = clearStaleToolOutputs(messages, inputBudget)

  // Estimate tokens for each message
  const estimates = messages.map((msg) => ({
    message: msg,
    tokens: estimateMessageTokens(msg),
  }))

  // Walk backwards, accumulating tokens
  let totalTokens = 0
  const kept: UIMessage[] = []

  for (let i = estimates.length - 1; i >= 0; i--) {
    const { message, tokens } = estimates[i]
    if (totalTokens + tokens > inputBudget && kept.length > 0) {
      break
    }
    totalTokens += tokens
    kept.unshift(message)
  }

  // Ensure we always have at least the last message
  if (kept.length === 0 && messages.length > 0) {
    kept.push(messages[messages.length - 1])
  }

  // A window without a user query cannot be sent (see `hasGenuineUserQuery`),
  // and the walk above stops short of it whenever one turn's own tool results
  // outgrow the budget. Keep the newest query, then the newest messages after
  // it that still fit beside it.
  if (!kept.some(isGenuineUserQuery)) {
    let queryIndex = -1
    for (let i = messages.length - 1; i >= 0; i--) {
      if (isGenuineUserQuery(messages[i])) {
        queryIndex = i
        break
      }
    }
    if (queryIndex !== -1) {
      const tail: UIMessage[] = []
      let tailTokens = estimates[queryIndex].tokens
      for (let i = estimates.length - 1; i > queryIndex; i--) {
        const { message, tokens } = estimates[i]
        if (tailTokens + tokens > inputBudget && tail.length > 0) {
          break
        }
        tailTokens += tokens
        tail.unshift(message)
      }
      kept.splice(0, kept.length, messages[queryIndex], ...tail)
    }
  }

  return {
    messages: kept,
    trimmedCount: original.length - kept.length,
  }
}

/** The partial of a stopped reply that a Continue replays as a prefill. */
export interface ContinuationPrefill {
  text?: string
  reasoning?: string
}

/** Tokens a continuation prefill adds after the history. */
export function estimatePrefillTokens(prefill: ContinuationPrefill): number {
  return estimateMessageTokens({
    id: 'continuation-prefill',
    role: 'assistant',
    parts: [
      ...(prefill.reasoning
        ? [{ type: 'reasoning' as const, text: prefill.reasoning }]
        : []),
      ...(prefill.text ? [{ type: 'text' as const, text: prefill.text }] : []),
    ],
  })
}

/**
 * The part of a stopped reply that a Continue can replay within the budget,
 * or `null` when none can. The prefill goes after the history, so it is
 * counted beside the system prompt and, with `trimHistory`, the history is
 * trimmed the usual way to make room for it; without, the history goes whole.
 * When the whole partial does not fit, its reasoning is dropped: the visible
 * text is what has to be continued, and a reply that filled the window with
 * its thinking has no room to send that thinking back.
 */
export function fitContinuation<T extends ContinuationPrefill>(
  messages: UIMessage[],
  config: ContextManagerConfig,
  systemPromptTokens: number,
  prefill: T,
  trimHistory = true
): T | null {
  const inputBudget = config.maxContextTokens - config.maxOutputTokens
  const candidates =
    prefill.reasoning && prefill.text
      ? [prefill, { ...prefill, reasoning: undefined }]
      : [prefill]
  for (const candidate of candidates) {
    const fixedTokens = systemPromptTokens + estimatePrefillTokens(candidate)
    const kept = trimHistory
      ? trimMessages(messages, config, fixedTokens).messages
      : messages
    if (estimateConversationTokens(kept) + fixedTokens <= inputBudget) {
      return candidate
    }
  }
  return null
}

const COMPACT_SYSTEM_PROMPT =
  'You are a conversation summarizer. Produce a concise summary that preserves ' +
  'key facts, decisions, code snippets, and action items. Use bullet points. ' +
  'Keep the summary under 500 words.'

/**
 * Summarize older messages that would be trimmed, then prepend the summary
 * as a system-style user message so the model retains context.
 */
export async function compactMessages(
  messages: UIMessage[],
  config: ContextManagerConfig,
  model: LanguageModel,
  systemPromptTokens: number = 0
): Promise<TrimResult> {
  const { maxContextTokens, maxOutputTokens } = config

  if (maxContextTokens <= 0) {
    return { messages, trimmedCount: 0 }
  }

  const inputBudget = maxContextTokens - maxOutputTokens - systemPromptTokens
  if (inputBudget <= 0) {
    return trimMessages(messages, config, systemPromptTokens)
  }

  // First figure out which messages would be kept/dropped
  const trimResult = trimMessages(messages, config, systemPromptTokens)

  if (trimResult.trimmedCount === 0) {
    return trimResult
  }

  // Not always a prefix: the trimmer keeps the newest user query even when
  // messages after it are dropped, and those must be summarized too.
  // Matched by id: a kept message whose tool results were cleared is a copy.
  const keptIds = new Set(trimResult.messages.map((m) => m.id))
  const droppedMessages = messages.filter((m) => !keptIds.has(m.id))

  // Build conversation text from dropped messages
  const conversationText = droppedMessages
    .map((m) => {
      const text = m.parts
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map((p) => p.text)
        .join('')
      return `${m.role}: ${text}`
    })
    .join('\n\n')

  if (!conversationText.trim()) {
    return trimResult
  }

  // The summarization call itself uses context: system prompt + conversation
  // excerpt + summary output. Cap the excerpt to ~70% of the context budget
  // (in characters, using the same heuristic) so the call doesn't exceed limits.
  const summaryOutputTokens = 512
  const summaryBudgetTokens = Math.max(
    1024,
    maxContextTokens - summaryOutputTokens - estimateTokens(COMPACT_SYSTEM_PROMPT)
  )
  const maxExcerptChars = Math.floor(summaryBudgetTokens * CHARS_PER_TOKEN)

  const truncated =
    conversationText.length > maxExcerptChars
      ? conversationText.slice(-maxExcerptChars)
      : conversationText

  try {
    const { text: summary } = await generateText({
      model,
      system: COMPACT_SYSTEM_PROMPT,
      prompt: `Summarize this conversation excerpt:\n\n${truncated}`,
      maxOutputTokens: summaryOutputTokens,
    })

    // Inject the summary as a system message so models treat it as context
    // rather than as a user turn (which could confuse turn-taking logic).
    const summaryMessage: UIMessage = {
      id: `compact-summary-${Date.now()}`,
      role: 'system',
      parts: [
        {
          type: 'text',
          text: `[Previous conversation summary]\n${summary}`,
        },
      ],
    }

    // Re-trim: the summary message itself consumes tokens, so the combined
    // set (summary + kept messages) may exceed the input budget. Run
    // trimMessages again on the merged list to guarantee we stay within
    // the context window.
    const merged = [summaryMessage, ...trimResult.messages]
    const refit = trimMessages(merged, config, systemPromptTokens)

    return {
      messages: refit.messages,
      trimmedCount: trimResult.trimmedCount + refit.trimmedCount,
      compactedSummary: summary,
    }
  } catch (error) {
    console.warn('Auto-compact summarization failed, falling back to trim:', error)
    return trimResult
  }
}
