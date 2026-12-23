import { getProviderApiType, isPredefinedRemoteProvider } from './providerCaps'
import { isThinkingBudgetLevelKey } from './thinkingBudget'

export type ChatTemplateKwargs = Record<string, boolean | number | string>

type ReasoningLevel = NonNullable<ModelReasoningControl['levels']>[number]

/** Every level a model can list, least reasoning first. */
export const REASONING_LEVELS: readonly ReasoningLevel[] = [
  'off',
  'low',
  'medium',
  'high',
  'xhigh',
]

/** Levels a `reasoning_effort` model accepts when it lists none. */
const DEFAULT_EFFORT_LEVELS: ReasoningLevel[] = ['low', 'medium', 'high']

/**
 * How families with a documented control are told to think, by model id.
 * Unknown families get none, like `getComposerEffortChoices`: the user names
 * the control in the model's settings.
 *
 * - Qwen4 takes `reasoning_effort` and rejects `medium` (its chat encoder
 *   lists off, low, high and xhigh).
 * - Qwen3 and Qwen3.5 templates read `enable_thinking`.
 * - gpt-oss takes `reasoning_effort` low/medium/high and always reasons.
 * - DeepSeek V3.1 and V3.2 templates read `thinking`.
 */
export function defaultReasoningControl(
  modelId: string
): ModelReasoningControl | undefined {
  const id = modelId.toLowerCase()
  if (/qwen-?4/.test(id)) {
    return { wire: 'reasoning_effort', levels: ['off', 'low', 'high', 'xhigh'] }
  }
  if (/qwen-?3/.test(id)) return { wire: 'enable_thinking' }
  if (/gpt-oss/.test(id)) {
    return { wire: 'reasoning_effort', levels: ['low', 'medium', 'high'] }
  }
  if (/deepseek-v3\.[12]/.test(id)) return { wire: 'thinking' }
  return undefined
}

/**
 * Whether reasoning reaches this provider as request-body fields: a custom
 * OpenAI-compatible server. Built-in cloud providers take it as the AI SDK's
 * `providerOptions` (`lib/reasoningProviderOptions`), and llama.cpp as its
 * own template kwargs and budget.
 */
export function takesReasoningInBody(
  provider: Pick<ProviderObject, 'provider' | 'api_type'>
): boolean {
  if (provider.provider === 'llamacpp' || provider.provider === 'mlx') {
    return false
  }
  return (
    !isPredefinedRemoteProvider(provider.provider) &&
    getProviderApiType(provider) === 'openai'
  )
}

/** The model's own control, else its family's. */
export function resolveReasoningControl(
  model: Pick<Model, 'id' | 'reasoning_control'> | null | undefined
): ModelReasoningControl | undefined {
  if (!model) return undefined
  const control = model.reasoning_control ?? defaultReasoningControl(model.id)
  return control?.wire === 'none' ? undefined : control
}

/**
 * The levels a `reasoning_effort` model accepts, in `REASONING_LEVELS` order.
 */
export function effortLevels(control: ModelReasoningControl): ReasoningLevel[] {
  const listed = control.levels?.length ? control.levels : DEFAULT_EFFORT_LEVELS
  return REASONING_LEVELS.filter((level) => listed.includes(level))
}

/**
 * The accepted level closest to `level`, the higher one on a tie, so a level
 * the model does not list still reaches it instead of a 400. Never `off`: a
 * request to think keeps the model thinking.
 */
export function nearestReasoningLevel(
  level: ReasoningLevel,
  accepted: readonly ReasoningLevel[]
): ReasoningLevel | undefined {
  const thinking = accepted.filter((l) => l !== 'off')
  if (level === 'off') return accepted.includes('off') ? 'off' : undefined
  const rank = REASONING_LEVELS.indexOf(level)
  let best: ReasoningLevel | undefined
  for (const candidate of thinking) {
    const distance = Math.abs(REASONING_LEVELS.indexOf(candidate) - rank)
    const bestDistance =
      best === undefined
        ? Infinity
        : Math.abs(REASONING_LEVELS.indexOf(best) - rank)
    if (distance <= bestDistance) best = candidate
  }
  return best
}

/**
 * Merge one template kwarg over the user's own, keeping only the scalar values
 * a server can parse. The reasoning control always wins over a user-supplied
 * value of the same key.
 */
export function mergeChatTemplateKwargs(
  userKwargs: unknown,
  key: string,
  value: boolean | undefined
): ChatTemplateKwargs {
  const kwargs: ChatTemplateKwargs = {}
  if (userKwargs && typeof userKwargs === 'object') {
    for (const [k, v] of Object.entries(userKwargs)) {
      if (k === key) continue
      const t = typeof v
      if (t === 'boolean' || t === 'number' || t === 'string') {
        kwargs[k] = v as boolean | number | string
      }
    }
  }
  if (value !== undefined) kwargs[key] = value
  return kwargs
}

/**
 * Request-body fields that tell a custom OpenAI-compatible server how much to
 * think, from the model's shared reasoning settings: `reasoning` (on/off/auto)
 * and the level in `thinking_budget_tokens`. Nothing when the model has no
 * control or the user left reasoning at its default, so the server decides.
 *
 * Off goes out as `reasoning_effort: "none"`, the value the OpenAI API and
 * vLLM read as no reasoning, and only to a model that lists `off`.
 */
export function buildCustomReasoningParams(
  model: Model | null | undefined,
  userKwargs?: unknown
): { reasoning_effort?: string; chat_template_kwargs?: ChatTemplateKwargs } {
  const control = resolveReasoningControl(model)
  if (!control) return {}
  const reasoning = model?.settings?.reasoning?.controller_props?.value
  const rawLevel = model?.settings?.thinking_budget_tokens?.controller_props?.value
  const off = reasoning === 'off' || rawLevel === 'off'
  const level =
    isThinkingBudgetLevelKey(rawLevel) && rawLevel !== 'unlimited'
      ? rawLevel
      : undefined

  if (control.wire === 'reasoning_effort') {
    const effort = off
      ? nearestReasoningLevel('off', effortLevels(control))
      : level && nearestReasoningLevel(level, effortLevels(control))
    if (!effort) return {}
    return { reasoning_effort: effort === 'off' ? 'none' : effort }
  }

  const enabled = off ? false : reasoning === 'on' || level ? true : undefined
  if (enabled === undefined) return {}
  return {
    chat_template_kwargs: mergeChatTemplateKwargs(
      userKwargs,
      control.wire,
      enabled
    ),
  }
}

/**
 * The model with an assistant's Reasoning level applied over its own
 * reasoning settings, so every provider's mapping (cloud `providerOptions`,
 * llama.cpp, custom servers) reads one choice. Undefined leaves the model as
 * is: the assistant follows the model.
 */
export function withReasoningLevel(
  model: Model | null,
  level: unknown
): Model | null {
  if (!model || typeof level !== 'string') return model
  if (level !== 'off' && !isThinkingBudgetLevelKey(level)) return model
  const setting = (
    key: 'reasoning' | 'thinking_budget_tokens',
    value: string
  ): ProviderSetting => ({
    key,
    title: model.settings?.[key]?.title ?? 'Reasoning effort',
    description: model.settings?.[key]?.description ?? '',
    controller_type: model.settings?.[key]?.controller_type ?? 'dropdown',
    controller_props: { ...model.settings?.[key]?.controller_props, value },
  })
  const settings = { ...model.settings }
  if (level === 'off') {
    settings.reasoning = setting('reasoning', 'off')
    delete settings.thinking_budget_tokens
  } else {
    settings.reasoning = setting('reasoning', 'on')
    settings.thinking_budget_tokens = setting('thinking_budget_tokens', level)
  }
  return { ...model, settings }
}
