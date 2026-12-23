import { describe, it, expect } from 'vitest'
import {
  budgetContextWindow,
  compactionTriggerTokens,
  readReportedContextWindow,
} from '../model-window'

describe('readReportedContextWindow', () => {
  it("reads vLLM's max_model_len", () => {
    expect(
      readReportedContextWindow({ id: 'qwen', max_model_len: 131072 })
    ).toBe(131072)
  })

  it('reads context_length, also when sent as a string', () => {
    expect(readReportedContextWindow({ context_length: 200000 })).toBe(200000)
    expect(readReportedContextWindow({ context_length: '200000' })).toBe(
      200000
    )
  })

  it('reads context_window', () => {
    expect(readReportedContextWindow({ context_window: 32768 })).toBe(32768)
  })

  it('returns undefined when the entry reports no usable window', () => {
    expect(readReportedContextWindow({ id: 'gpt-4o' })).toBeUndefined()
    expect(readReportedContextWindow({ max_model_len: 0 })).toBeUndefined()
    expect(readReportedContextWindow({ context_length: 'n/a' })).toBeUndefined()
    expect(readReportedContextWindow('gpt-4o')).toBeUndefined()
    expect(readReportedContextWindow(null)).toBeUndefined()
  })
})

describe('compactionTriggerTokens', () => {
  it('compacts at 80% of the window by default', () => {
    expect(compactionTriggerTokens(131072)).toBe(104857)
    expect(compactionTriggerTokens(131072, 0)).toBe(104857)
  })

  it('keeps an explicit reserve free instead of the ratio', () => {
    expect(compactionTriggerTokens(131072, 40000)).toBe(91072)
    expect(compactionTriggerTokens(1_000_000, 40000)).toBe(960000)
  })

  it('never goes below zero when the reserve exceeds the window', () => {
    expect(compactionTriggerTokens(8192, 16384)).toBe(0)
  })
})

describe('budgetContextWindow', () => {
  it('clamps the assistant budget to the model window', () => {
    expect(budgetContextWindow(200000, 131072)).toBe(131072)
    expect(budgetContextWindow(32000, 131072)).toBe(32000)
  })

  it('uses whichever limit is known', () => {
    expect(budgetContextWindow(0, 131072)).toBe(131072)
    expect(budgetContextWindow(32000, undefined)).toBe(32000)
    expect(budgetContextWindow(0, undefined)).toBe(0)
    expect(budgetContextWindow(0, 0)).toBe(0)
  })
})
