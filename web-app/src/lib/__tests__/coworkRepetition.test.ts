import { describe, it, expect } from 'vitest'
import {
  createRepetitionDetector,
  REPEAT_THRESHOLD,
} from '../coworkRepetition'

// The shape of a real loop: a model unsure where a place is, cycling three
// sentences in its reasoning until the reply filled the context window.
const cycle = [
  'Let me think about the districts: the venue is north of the river, east of the centre.',
  'Actually, I am fairly confident now that it is in the northern district.',
  'OK, alternative approach: the task says not to waste steps, so include it anyway.',
]

const feed = (detector: ReturnType<typeof createRepetitionDetector>, text: string) => {
  // Streamed in small, uneven deltas, as a server sends it.
  for (let i = 0; i < text.length; i += 7) {
    if (detector.push(text.slice(i, i + 7))) return true
  }
  return false
}

describe('createRepetitionDetector', () => {
  it('flags a reasoning loop within a few cycles', () => {
    const detector = createRepetitionDetector()
    const loop = Array.from({ length: 165 }, () => cycle.join('\n')).join('\n')
    let fedChars = 0
    for (let i = 0; i < loop.length; i += 7) {
      fedChars += 7
      if (detector.push(loop.slice(i, i + 7))) break
    }
    // Ten cycles in, not 165.
    expect(fedChars).toBeLessThan(cycle.join('\n').length * (REPEAT_THRESHOLD + 1))
  })

  it('lets varied reasoning through', () => {
    const detector = createRepetitionDetector()
    const text = Array.from(
      { length: 300 },
      (_, i) => `Step ${i}: read the page for venue ${i} and note its address.`
    ).join(' ')
    expect(feed(detector, text)).toBe(false)
  })

  it('ignores short sentences that recur in honest work', () => {
    const detector = createRepetitionDetector()
    expect(feed(detector, 'Let me check.\n'.repeat(50))).toBe(false)
  })

  it('stays flagged once flagged', () => {
    const detector = createRepetitionDetector(2)
    feed(detector, `${cycle[0]}\n${cycle[0]}\n`)
    expect(detector.push('anything')).toBe(true)
  })
})
