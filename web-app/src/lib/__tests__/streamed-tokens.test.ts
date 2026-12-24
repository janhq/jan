import { describe, expect, it } from 'vitest'
import { createStreamedTokenCounter } from '../streamed-tokens'
import { estimateTokens } from '../context-manager'

describe('createStreamedTokenCounter', () => {
  it('estimates reasoning apart from the reply and tool input', () => {
    const counter = createStreamedTokenCounter()
    counter.onPart({ type: 'reasoning-delta', text: 'a'.repeat(350) })
    counter.onPart({ type: 'text-delta', text: 'b'.repeat(70) })
    expect(
      counter.onPart({ type: 'tool-input-delta', delta: 'c'.repeat(70) })
    ).toEqual({ reasoningTokens: 100, outputTokens: 40 })
  })

  // One token per delta is common, and rounding each delta up would count
  // every such token as a whole one plus a fraction of the next.
  it('estimates the streamed text as a whole, not delta by delta', () => {
    const counter = createStreamedTokenCounter()
    let last
    for (let i = 0; i < 70; i++) {
      last = counter.onPart({ type: 'reasoning-delta', text: 'a' }) ?? last
    }
    expect(last).toEqual({
      reasoningTokens: estimateTokens('a'.repeat(70)),
      outputTokens: 0,
    })
    expect(last?.reasoningTokens).toBe(20)
  })

  it('reports only when the estimate moves', () => {
    const counter = createStreamedTokenCounter()
    expect(counter.onPart({ type: 'reasoning-delta', text: 'ab' })).toEqual({
      reasoningTokens: 1,
      outputTokens: 0,
    })
    // Still one token: nothing for the meter to redraw.
    expect(
      counter.onPart({ type: 'reasoning-delta', text: 'c' })
    ).toBeUndefined()
  })

  it('ignores the parts that carry no generated text', () => {
    const counter = createStreamedTokenCounter()
    for (const type of ['start', 'reasoning-start', 'finish-step', 'finish']) {
      expect(counter.onPart({ type, text: 'ignored' })).toBeUndefined()
    }
    expect(counter.onPart({ type: 'text-delta', text: 'abcd' })).toEqual({
      reasoningTokens: 0,
      outputTokens: 2,
    })
  })

  it('skips a delta whose text is missing', () => {
    const counter = createStreamedTokenCounter()
    expect(counter.onPart({ type: 'text-delta' })).toBeUndefined()
    expect(
      counter.onPart({ type: 'tool-input-delta', delta: 42 })
    ).toBeUndefined()
  })
})
