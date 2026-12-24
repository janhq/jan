import { describe, expect, it } from 'vitest'
import {
  buildCustomReasoningParams,
  defaultReasoningControl,
  nearestReasoningLevel,
  resolveReasoningControl,
  takesReasoningInBody,
  withReasoningLevel,
} from '../reasoningControl'

const setting = (key: string, value: string): ProviderSetting => ({
  key,
  title: '',
  description: '',
  controller_type: 'dropdown',
  controller_props: { value },
})

const model = (
  id: string,
  values: { reasoning?: string; level?: string } = {},
  control?: ModelReasoningControl
): Model => ({
  id,
  ...(control ? { reasoning_control: control } : {}),
  settings: {
    ...(values.reasoning
      ? { reasoning: setting('reasoning', values.reasoning) }
      : {}),
    ...(values.level
      ? { thinking_budget_tokens: setting('thinking_budget_tokens', values.level) }
      : {}),
  },
})

describe('defaultReasoningControl', () => {
  it('knows the families with a documented control', () => {
    expect(defaultReasoningControl('Qwen4-35B-A3B-AWQ')).toEqual({
      wire: 'reasoning_effort',
      levels: ['off', 'low', 'high', 'xhigh'],
    })
    expect(defaultReasoningControl('Qwen3.5-27B')?.wire).toBe('enable_thinking')
    expect(defaultReasoningControl('openai/gpt-oss-120b')?.wire).toBe(
      'reasoning_effort'
    )
    expect(defaultReasoningControl('DeepSeek-V3.1')?.wire).toBe('thinking')
  })

  it('leaves unknown families alone', () => {
    expect(defaultReasoningControl('llama-3.3-70b')).toBeUndefined()
    expect(defaultReasoningControl('gpt-5.2')).toBeUndefined()
  })

  it("lets the model's own control win, and 'none' switch it off", () => {
    expect(
      resolveReasoningControl(model('llama', {}, { wire: 'enable_thinking' }))
        ?.wire
    ).toBe('enable_thinking')
    expect(
      resolveReasoningControl(model('qwen4', {}, { wire: 'none' }))
    ).toBeUndefined()
  })
})

describe('nearestReasoningLevel', () => {
  const qwen4 = ['off', 'low', 'high', 'xhigh'] as const

  it('sends a level the model does not list as its closest, higher on a tie', () => {
    expect(nearestReasoningLevel('medium', qwen4)).toBe('high')
    expect(nearestReasoningLevel('xhigh', ['low', 'medium', 'high'])).toBe(
      'high'
    )
  })

  it('never turns a request to think into off', () => {
    expect(nearestReasoningLevel('low', ['off', 'high'])).toBe('high')
    expect(nearestReasoningLevel('off', ['low', 'high'])).toBeUndefined()
  })
})

describe('buildCustomReasoningParams', () => {
  it('sends reasoning_effort at the closest level the model accepts', () => {
    expect(
      buildCustomReasoningParams(model('Qwen4-35B', { level: 'medium' }))
    ).toEqual({ reasoning_effort: 'high' })
  })

  it("sends off as 'none', only to a model that can stop thinking", () => {
    expect(
      buildCustomReasoningParams(model('Qwen4-35B', { reasoning: 'off' }))
    ).toEqual({ reasoning_effort: 'none' })
    expect(
      buildCustomReasoningParams(model('gpt-oss-20b', { reasoning: 'off' }))
    ).toEqual({})
  })

  it('toggles a template kwarg and keeps the user kwargs', () => {
    expect(
      buildCustomReasoningParams(model('Qwen3-32B', { reasoning: 'off' }), {
        preserve_thinking: true,
        enable_thinking: true,
      })
    ).toEqual({
      chat_template_kwargs: { preserve_thinking: true, enable_thinking: false },
    })
    expect(
      buildCustomReasoningParams(model('DeepSeek-V3.1', { level: 'high' }))
    ).toEqual({ chat_template_kwargs: { thinking: true } })
  })

  it('sends nothing at the default, or for a model without a control', () => {
    expect(buildCustomReasoningParams(model('Qwen4-35B'))).toEqual({})
    expect(
      buildCustomReasoningParams(model('Qwen4-35B', { level: 'unlimited' }))
    ).toEqual({})
    expect(
      buildCustomReasoningParams(model('llama-3', { reasoning: 'off' }))
    ).toEqual({})
  })
})

describe('withReasoningLevel', () => {
  it("applies the assistant's level over the model's settings", () => {
    const applied = withReasoningLevel(
      model('Qwen4-35B', { reasoning: 'off' }),
      'low'
    )
    expect(applied?.settings?.reasoning?.controller_props.value).toBe('on')
    expect(
      applied?.settings?.thinking_budget_tokens?.controller_props.value
    ).toBe('low')
    expect(buildCustomReasoningParams(applied)).toEqual({
      reasoning_effort: 'low',
    })
  })

  it('turns reasoning off and drops the level', () => {
    const applied = withReasoningLevel(
      model('Qwen4-35B', { level: 'high' }),
      'off'
    )
    expect(applied?.settings?.thinking_budget_tokens).toBeUndefined()
    expect(buildCustomReasoningParams(applied)).toEqual({
      reasoning_effort: 'none',
    })
  })

  it('leaves the model as is without a level', () => {
    const m = model('Qwen4-35B', { level: 'high' })
    expect(withReasoningLevel(m, undefined)).toBe(m)
    expect(withReasoningLevel(m, 'bogus')).toBe(m)
  })
})

describe('takesReasoningInBody', () => {
  it('is true for a custom OpenAI-compatible provider only', () => {
    expect(takesReasoningInBody({ provider: 'Localhost : 8000' })).toBe(true)
    expect(
      takesReasoningInBody({ provider: 'my-claude', api_type: 'anthropic' })
    ).toBe(false)
    expect(takesReasoningInBody({ provider: 'openai' })).toBe(false)
    expect(takesReasoningInBody({ provider: 'llamacpp' })).toBe(false)
  })
})
