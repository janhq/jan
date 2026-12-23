import type { ProvidersService } from '@/services/providers/types'

/**
 * Per-model context window and the point at which chat compacts.
 *
 * Port of the agent's `model_window.rs` resolution and `compaction.rs`
 * trigger, so chat sizes its budget the way the agent does: an explicit value
 * wins, then what the provider's own `/models` listing reported, and an
 * unknown window leaves trimming to the assistant's Max Context Tokens alone
 * rather than guessing one.
 */

/**
 * `/models` fields that carry a model's context window, by server:
 *   vLLM:                  `max_model_len`
 *   OpenRouter, Jan CLI:   `context_length`
 *   others:                `context_window`
 */
const REPORTED_WINDOW_KEYS = [
  'max_model_len',
  'context_length',
  'context_window',
] as const

/**
 * The context window a `/models` entry reports, or `undefined` when it reports
 * none. Some listings send the count as a string (`"200000"`), the way the
 * CLI's catalog parser accepts it too.
 */
export function readReportedContextWindow(entry: unknown): number | undefined {
  if (!entry || typeof entry !== 'object') return undefined
  const record = entry as Record<string, unknown>
  for (const key of REPORTED_WINDOW_KEYS) {
    const raw = record[key]
    const tokens =
      typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN
    if (Number.isFinite(tokens) && tokens > 0) return Math.floor(tokens)
  }
  return undefined
}

/**
 * Context windows each provider's `/models` listing reports, fetched once per
 * provider and base URL for the session and shared by chat and the token
 * counter. A failed listing is dropped, so the next lookup asks again.
 */
const reportedContextWindows = new Map<
  string,
  Promise<Record<string, number>>
>()

/** The window the provider's listing reports for `modelId`, if any. */
export async function reportedContextWindow(
  providers: Pick<ProvidersService, 'fetchModelContextWindows'>,
  provider: ModelProvider,
  modelId: string
): Promise<number | undefined> {
  const key = `${provider.provider}\n${provider.base_url ?? ''}`
  let windows = reportedContextWindows.get(key)
  if (!windows) {
    const fetched = providers.fetchModelContextWindows(provider)
    reportedContextWindows.set(key, fetched)
    fetched.catch(() => reportedContextWindows.delete(key))
    windows = fetched
  }
  try {
    return (await windows)[modelId]
  } catch {
    return undefined
  }
}

/**
 * Windows learned from a provider rejecting a request as too long, keyed by
 * provider, base URL and model. The server is the authority on its window, so
 * a learned window caps one the user typed or the listing reported.
 */
const learnedContextWindows = new Map<string, number>()

const learnedKey = (provider: ModelProvider, modelId: string) =>
  `${provider.provider}\n${provider.base_url ?? ''}\n${modelId}`

export function learnContextWindow(
  provider: ModelProvider,
  modelId: string,
  tokens: number
): void {
  learnedContextWindows.set(learnedKey(provider, modelId), tokens)
}

export function learnedContextWindow(
  provider: ModelProvider,
  modelId: string
): number | undefined {
  return learnedContextWindows.get(learnedKey(provider, modelId))
}

/**
 * The window a local engine's history is trimmed to: with llama.cpp's Context
 * Shift on, the window it actually launched with, else the configured budget.
 */
export function effectiveContextWindow(
  configuredContextTokens: number,
  liveContextTokens: number | undefined,
  contextShiftEnabled: boolean
): number {
  return contextShiftEnabled &&
    typeof liveContextTokens === 'number' &&
    liveContextTokens > 0
    ? liveContextTokens
    : configuredContextTokens
}

/**
 * Share of the context window a prompt may fill before chat compacts, the
 * agent's `DEFAULT_COMPACTION_RATIO`.
 */
export const DEFAULT_COMPACTION_RATIO = 0.8

/**
 * Prompt tokens at which chat compacts: `contextWindow` less an explicit
 * reserve when the assistant sets Compaction Reserve Tokens, otherwise the
 * default ratio of the window. Mirrors `compaction.rs::trigger_tokens`: the
 * ratio scales with the window, and an explicit reserve still wins so an
 * assistant that asked for absolute headroom keeps the number it asked for.
 */
export function compactionTriggerTokens(
  contextWindow: number,
  reserveTokens?: number
): number {
  if (reserveTokens !== undefined && reserveTokens > 0) {
    return Math.max(0, contextWindow - reserveTokens)
  }
  return Math.floor(contextWindow * DEFAULT_COMPACTION_RATIO)
}

/**
 * The window chat budgets against. Both limits hold at once: the assistant's
 * Max Context Tokens is the budget the user chose, and the model's window is
 * what the server accepts, so a budget above the window (an assistant set up
 * for a 200K model, now on a 128K one) is clamped to the window. Either may be
 * unknown (0 or `undefined`); 0 means neither is.
 */
export function budgetContextWindow(
  configuredTokens: number,
  modelWindowTokens: number | undefined
): number {
  const modelWindow =
    modelWindowTokens !== undefined && modelWindowTokens > 0
      ? modelWindowTokens
      : 0
  if (configuredTokens > 0 && modelWindow > 0) {
    return Math.min(configuredTokens, modelWindow)
  }
  return configuredTokens > 0 ? configuredTokens : modelWindow
}

/**
 * How a thread manages its context: the assistant's Max Context Tokens, Auto
 * Compact and Compaction Reserve Tokens.
 */
export interface ContextPolicy {
  configuredContextTokens: number
  autoCompact: boolean
  reserveTokens: number
}

const toTokens = (raw: unknown) =>
  typeof raw === 'number' ? raw : Number(raw) || 0

/** The context policy an assistant's parameters set. */
export function readContextPolicy(
  params: Record<string, unknown>
): ContextPolicy {
  return {
    configuredContextTokens: toTokens(params.max_context_tokens),
    autoCompact: params.auto_compact === true || params.auto_compact === 'true',
    reserveTokens: toTokens(params.compaction_reserve_tokens),
  }
}

/**
 * An agent run's policy, which has no assistant of its own: always compact,
 * at the agent's trigger within the model's window.
 */
export const AGENT_CONTEXT_POLICY: ContextPolicy = {
  configuredContextTokens: 0,
  autoCompact: true,
  reserveTokens: 0,
}

/**
 * Tokens of `budgetTokens` kept free of history: the headroom the compaction
 * trigger leaves for the reply and the turn's tool results, and never less
 * than the reply's own cap.
 */
export function historyReserveTokens(
  budgetTokens: number,
  maxOutputTokens: number | undefined,
  reserveTokens: number
): number {
  return Math.max(
    maxOutputTokens ?? 2048,
    budgetTokens - compactionTriggerTokens(budgetTokens, reserveTokens)
  )
}

/** Where a thread's history stops being sent whole. */
export interface CompactionPoint {
  /** `compact` summarizes what no longer fits; `trim` drops it. */
  mode: 'compact' | 'trim'
  /** Prompt tokens past which the next request is compacted or trimmed. */
  atTokens: number
  /** The window the thread is budgeted against. */
  budgetTokens: number
}

/**
 * The compaction point the transport works to, for showing it ahead of time:
 * `undefined` when the thread leaves its context alone or no budget is known.
 * `windowTokens` is the model's window, and `canCompact` false where the
 * transport trims instead (llama.cpp's Context Shift).
 */
export function compactionPoint(
  policy: ContextPolicy,
  windowTokens: number | undefined,
  maxOutputTokens: number | undefined,
  canCompact = true
): CompactionPoint | undefined {
  if (!(policy.configuredContextTokens > 0 || policy.autoCompact)) {
    return undefined
  }
  const budgetTokens = budgetContextWindow(
    policy.configuredContextTokens,
    windowTokens
  )
  if (budgetTokens <= 0) return undefined
  return {
    mode: policy.autoCompact && canCompact ? 'compact' : 'trim',
    atTokens: Math.max(
      0,
      budgetTokens -
        historyReserveTokens(budgetTokens, maxOutputTokens, policy.reserveTokens)
    ),
    budgetTokens,
  }
}
