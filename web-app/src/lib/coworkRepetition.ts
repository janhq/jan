/**
 * Spots a model stuck repeating itself within one step.
 *
 * A model that cannot settle a question can circle in its reasoning, writing
 * the same few sentences over and over until the reply fills the context
 * window and the server rejects the request. Nothing else ends such a step:
 * it never calls a tool or finishes, and every repeat costs minutes of
 * generation. The check counts sentences, the unit a loop repeats, the way
 * gemini-cli's loop detection counts repeated chunks: a sentence long enough
 * to say something that recurs this often is not a model making progress.
 *
 * Kept free of every other import, like `coworkPing`, so it can be tested and
 * reused without the runner.
 */

/** Shortest sentence counted: short ones ("Let me check.") recur in honest work. */
export const REPEAT_MIN_SENTENCE_CHARS = 40
/** Times one sentence may occur in a step before the step counts as a loop. */
export const REPEAT_THRESHOLD = 10

/**
 * Feed a step's streamed text and reasoning to `push`; it returns true once a
 * sentence has recurred {@link REPEAT_THRESHOLD} times.
 */
export function createRepetitionDetector(
  threshold: number = REPEAT_THRESHOLD,
  minChars: number = REPEAT_MIN_SENTENCE_CHARS
) {
  const counts = new Map<string, number>()
  let pending = ''
  let looping = false
  return {
    push(delta: string): boolean {
      if (looping) return true
      pending += delta
      // Only finished sentences: the tail may still be streaming.
      const pieces = pending.split(/(?<=[.!?])\s+|\n+/)
      pending = pieces.pop() ?? ''
      for (const piece of pieces) {
        const sentence = piece.trim().replace(/\s+/g, ' ')
        if (sentence.length < minChars) continue
        const n = (counts.get(sentence) ?? 0) + 1
        counts.set(sentence, n)
        if (n >= threshold) {
          looping = true
          return true
        }
      }
      return false
    },
  }
}
