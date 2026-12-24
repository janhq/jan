import { useEffect, useMemo, useRef, useState } from 'react'
import { ThreadMessage, type LocalModelProps } from '@janhq/core'
import { parseContextOverflow } from '@/utils/error'
import { getLocalPropsExtension } from '@/lib/llamacppRouterProps'
import {
  compactionPoint,
  effectiveContextWindow,
  learnedContextWindow,
  readContextPolicy,
  reportedContextWindow,
  type CompactionPoint,
  type ContextPolicy,
} from '@/lib/model-window'
import type { StreamedTokenEstimate } from '@/lib/streamed-tokens'
import { useServiceStore } from './useServiceHub'
import { useThreads } from './useThreads'
import { useAssistant } from './useAssistant'
import { useModelProvider } from './useModelProvider'
import { useAppState } from './useAppState'

export type ModelProps = LocalModelProps

export interface TokenCountData {
  tokenCount: number
  inputTokens?: number
  outputTokens?: number
  maxTokens?: number
  percentage?: number
  isNearLimit: boolean
  loading: boolean
  modelProps?: ModelProps
  modelDisplayName?: string
  fitEnabled: boolean
  configuredCtxLen?: number
  modalities?: { vision: boolean; audio: boolean }
  error?: string
  isOverflow?: boolean
  /** Where the next requests start being compacted or trimmed, when the
   *  thread manages its context. */
  compaction?: CompactionPoint
  /**
   * What the request in flight has streamed since `tokenCount` was reported,
   * estimated, while no exact live count exists: a remote provider, or a
   * local engine that reports timings only at the end. Settles into
   * `tokenCount` when the step's usage arrives.
   */
  streamedTokens?: StreamedTokenEstimate
}

export interface UsageMeta {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
}

/**
 * Usage for a surface that keeps no `ThreadMessage`s.
 *
 * Cowork stores its transcript as its own turns, so there is nothing to scan
 * for `metadata.usage`. It reports the same two facts directly rather than
 * synthesising thread messages to carry them.
 */
export interface TokenUsageSource {
  threadId?: string
  usage?: UsageMeta
  /**
   * Whether the model is loading for this surface's own thread.
   *
   * A surface that keeps its load state outside `useAppState` reports it here:
   * Cowork mirrors loads in `useCoworkRun` under the session id, so the
   * thread-keyed slots the hook reads on its own never see them. Without it the
   * launched context window is never refetched for a Cowork session.
   */
  loadingModel?: boolean
  /**
   * How the surface manages its context, when not by the thread's assistant:
   * a Cowork run compacts the way the agent does (`AGENT_CONTEXT_POLICY`).
   */
  contextPolicy?: ContextPolicy
}

// The token-usage popup normally reflects the last *successful* turn. When a
// request overflows, that turn is never recorded, so the popup would keep
// showing a comfortable percentage next to an "out of context" error. Parse
// the failing request's counts out of the stamped contextError so the popup
// reflects the request that actually overflowed.
const getActiveContextOverflow = (messages: ThreadMessage[]) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const ctx = (messages[i].metadata as { contextError?: unknown } | undefined)
      ?.contextError
    if (typeof ctx === 'string' && ctx.length > 0) return parseContextOverflow(ctx)
  }
  return null
}

const getLatestServerUsage = (messages: ThreadMessage[]): UsageMeta => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const usage = (messages[i].metadata as { usage?: UsageMeta } | undefined)
      ?.usage
    if (usage && typeof usage.totalTokens === 'number' && usage.totalTokens > 0)
      return usage
  }
  return {}
}

const readSettingNumber = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string') {
    const n = parseInt(v, 10)
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

export const useTokensCount = (
  messages: ThreadMessage[] = [],
  source?: TokenUsageSource
) => {
  const { selectedModel, selectedProvider, getProviderByName } =
    useModelProvider()
  const [modelProps, setModelProps] = useState<ModelProps | undefined>(
    undefined
  )
  const [loading, setLoading] = useState(false)
  const reqId = useRef(0)

  const isLocalProvider =
    selectedProvider === 'llamacpp' || selectedProvider === 'mlx'
  const modelId = isLocalProvider ? selectedModel?.id : undefined

  const threadId = source?.threadId ?? messages[0]?.thread_id
  // Populated per-chunk while a llama.cpp turn is streaming (timings_per_token);
  // cleared on stream start/finish/error, so its presence means "live now".
  const liveStats = useAppState((s) =>
    threadId ? s.liveTokenStatsByThread[threadId] : undefined
  )
  const streamedTokens = useAppState((s) =>
    threadId ? s.streamedTokensByThread[threadId] : undefined
  )
  // getModelProps only succeeds once the router has autoloaded the model, which
  // normally doesn't happen until the first turn is sent. Refetch as soon as that
  // load finishes so the counter can appear mid-turn instead of waiting for the
  // full response (and the resulting messages.length bump) to land.
  //
  // Cowork mirrors its load state onto `useCoworkRun` under the session id, so
  // these thread-keyed slots never see it; such a surface reports its own mirror
  // through `source.loadingModel`.
  const appLoadingModel = useAppState((s) =>
    threadId ? s.loadingModels[threadId] : s.loadingModel
  )
  const loadingModel = source?.loadingModel || appLoadingModel
  // The window the meter divides by is the one the engine actually launched,
  // and it moves without a model switch: "Increase context" recovery, the model
  // settings form, or a re-fit. A local settings write publishes the new value
  // only after the router has reloaded with it (`updateModelSettings` awaits
  // `refreshEnginePreset`), so depending on it here refetches the launched window
  // in the same tick the UI learns of the edit. Chat also refetched on its next
  // message; Cowork has no message-length trigger at all.
  const configuredCtxLen = readSettingNumber(
    selectedModel?.settings?.ctx_len?.controller_props?.value
  )

  useEffect(() => {
    if (!modelId) {
      setModelProps(undefined)
      setLoading(false)
      return
    }
    const ext = getLocalPropsExtension(selectedProvider)
    if (!ext?.getModelProps) {
      setModelProps(undefined)
      return
    }
    const id = ++reqId.current
    setLoading(true)
    ext
      .getModelProps(modelId)
      .then((props) => {
        if (id !== reqId.current) return
        setModelProps(props)
      })
      .catch(() => {
        if (id !== reqId.current) return
        setModelProps(undefined)
      })
      .finally(() => {
        if (id !== reqId.current) return
        setLoading(false)
      })
  }, [
    modelId,
    selectedProvider,
    messages.length,
    loadingModel,
    configuredCtxLen,
  ])

  // A remote server fixes its window server-side: the model's own setting,
  // else what the provider's `/models` listing reports, the same window chat
  // budgets against (see `budgetContextWindow`).
  const remoteModelId = isLocalProvider ? undefined : selectedModel?.id
  const configuredWindow = isLocalProvider
    ? undefined
    : selectedModel?.context_window
  const [reportedWindow, setReportedWindow] = useState<number | undefined>()
  useEffect(() => {
    setReportedWindow(undefined)
    if (!remoteModelId || configuredWindow) return
    const provider = getProviderByName(selectedProvider)
    const providers = useServiceStore.getState().serviceHub?.providers()
    if (!provider?.base_url || !providers) return
    let cancelled = false
    reportedContextWindow(providers, provider, remoteModelId).then(
      (tokens) => {
        if (!cancelled) setReportedWindow(tokens)
      }
    )
    return () => {
      cancelled = true
    }
  }, [remoteModelId, configuredWindow, selectedProvider, getProviderByName])
  const remoteWindow = configuredWindow ?? reportedWindow

  // The thread's assistant parameters, read the way the transport reads them:
  // a thread's own snapshot, else the selected assistant for a new chat.
  const threadAssistant = useThreads((s) =>
    threadId ? s.threads[threadId]?.assistants?.[0] : undefined
  )
  const threadExists = useThreads((s) =>
    threadId ? Boolean(s.threads[threadId]) : false
  )
  const currentAssistantParams = useAssistant(
    (s) => s.currentAssistant?.parameters
  )
  const assistantParams: Record<string, unknown> | undefined = threadExists
    ? threadAssistant && threadAssistant.id !== 'model-only'
      ? threadAssistant.parameters
      : undefined
    : currentAssistantParams

  const tokenData: TokenCountData = useMemo(() => {
    const provider = getProviderByName(selectedProvider)
    const params = assistantParams ?? {}
    const policy = source?.contextPolicy ?? readContextPolicy(params)
    const rawMaxOutput = params.max_output_tokens ?? params.max_tokens
    const maxOutputTokens =
      rawMaxOutput === undefined || rawMaxOutput === null
        ? undefined
        : Number(rawMaxOutput) || undefined
    const contextShift =
      isLocalProvider &&
      provider?.settings?.some(
        (s) => s.key === 'ctx_shift' && s.controller_props?.value === true
      ) === true
    const learned =
      !isLocalProvider && provider && selectedModel
        ? learnedContextWindow(provider, selectedModel.id)
        : undefined
    const compaction = isLocalProvider
      ? compactionPoint(
          {
            ...policy,
            configuredContextTokens: effectiveContextWindow(
              policy.configuredContextTokens,
              modelProps?.nCtx,
              contextShift
            ),
          },
          undefined,
          maxOutputTokens,
          !contextShift
        )
      : compactionPoint(
          policy,
          remoteWindow !== undefined && learned !== undefined
            ? Math.min(remoteWindow, learned)
            : (remoteWindow ?? learned),
          maxOutputTokens
        )

    if (!isLocalProvider) {
      if (!selectedModel) {
        return {
          tokenCount: 0,
          loading: false,
          isNearLimit: false,
          fitEnabled: false,
        }
      }
      const usage = source?.usage ?? getLatestServerUsage(messages)
      const tokenCount = usage.totalTokens ?? 0
      const percentage = remoteWindow
        ? (tokenCount / remoteWindow) * 100
        : undefined
      return {
        tokenCount,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        maxTokens: remoteWindow,
        percentage,
        loading: false,
        isNearLimit: percentage ? percentage > 85 : false,
        fitEnabled: false,
        modelDisplayName: selectedModel.name || selectedModel.id,
        compaction,
        streamedTokens,
      }
    }
    if (!modelId) {
      return {
        tokenCount: 0,
        loading: false,
        isNearLimit: false,
        fitEnabled: false,
      }
    }
    const overflow = getActiveContextOverflow(messages)
    const usage = liveStats
      ? {
          inputTokens: liveStats.promptTokens,
          outputTokens: liveStats.completionTokens,
          totalTokens: liveStats.promptTokens + liveStats.completionTokens,
        }
      : (source?.usage ?? getLatestServerUsage(messages))
    const tokenCount = overflow?.requestTokens ?? usage.totalTokens ?? 0
    const maxTokens = overflow?.contextTokens ?? modelProps?.nCtx
    const percentage = maxTokens ? (tokenCount / maxTokens) * 100 : undefined
    const isNearLimit = overflow != null || (percentage ? percentage > 85 : false)

    const fitEnabled =
      provider?.settings?.find((s) => s.key === 'fit')?.controller_props
        ?.value === true
    const modelDisplayName =
      modelProps?.modelAlias || selectedModel?.name || modelId
    const caps = selectedModel?.capabilities ?? []
    const modalities = {
      vision: caps.includes('vision'),
      audio: caps.includes('audio'),
    }

    return {
      tokenCount,
      inputTokens: overflow ? overflow.requestTokens : usage.inputTokens,
      outputTokens: overflow ? 0 : usage.outputTokens,
      maxTokens,
      percentage,
      isNearLimit,
      loading,
      modelProps,
      modelDisplayName,
      fitEnabled,
      configuredCtxLen,
      modalities,
      isOverflow: overflow != null,
      compaction,
      // The engine's own count, while it streams one, is exact and already in
      // `tokenCount`; an overflow is the request that failed.
      streamedTokens: liveStats || overflow ? undefined : streamedTokens,
    }
  }, [
    messages,
    source,
    modelId,
    selectedProvider,
    isLocalProvider,
    modelProps,
    loading,
    liveStats,
    streamedTokens,
    getProviderByName,
    selectedModel,
    configuredCtxLen,
    remoteWindow,
    assistantParams,
  ])

  return {
    ...tokenData,
    calculateTokens: async () => undefined,
  }
}
