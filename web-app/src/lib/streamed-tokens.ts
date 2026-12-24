import { estimateTokens } from '@/lib/context-manager'

/**
 * What the request in flight has generated so far, estimated from the text it
 * streamed. A remote provider reports usage only once the step finishes, so
 * without this the context meter stands still while a thinking model fills
 * the window. Never stored: the step's reported usage replaces it.
 */
export type StreamedTokenEstimate = {
  /** Reasoning the model streamed (`reasoning-delta`). */
  reasoningTokens: number
  /** The reply text and tool-call input it streamed. */
  outputTokens: number
}

/** The fields of the AI SDK's `TextStreamPart`s this reads. */
type StreamPart = {
  type: string
  text?: unknown
  delta?: unknown
}

const textOf = (value: unknown): string =>
  typeof value === 'string' ? value : ''

/**
 * Count the parts the AI SDK hands `messageMetadata` into a running estimate.
 *
 * The text is estimated as a whole, the way the trimmer counts a message,
 * rather than per delta: a delta is often a single token, and rounding each
 * one up would count every token several times over.
 */
export function createStreamedTokenCounter() {
  let reasoning = ''
  let output = ''
  let last: StreamedTokenEstimate = { reasoningTokens: 0, outputTokens: 0 }

  return {
    /** Feed one stream part; returns the new estimate when it grew, and
     * `undefined` for every part that left it unchanged. */
    onPart(part: StreamPart): StreamedTokenEstimate | undefined {
      if (part.type === 'reasoning-delta') {
        reasoning += textOf(part.text)
      } else if (part.type === 'text-delta') {
        output += textOf(part.text)
      } else if (part.type === 'tool-input-delta') {
        output += textOf(part.delta)
      } else {
        return undefined
      }
      const next = {
        reasoningTokens: estimateTokens(reasoning),
        outputTokens: estimateTokens(output),
      }
      if (
        next.reasoningTokens === last.reasoningTokens &&
        next.outputTokens === last.outputTokens
      ) {
        return undefined
      }
      last = next
      return next
    },
  }
}
