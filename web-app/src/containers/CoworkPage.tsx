/* eslint-disable @typescript-eslint/no-explicit-any */
import { notifyRun } from '@/lib/runNotifications'
import { useNavigate } from '@tanstack/react-router'
import ChatInput from '@/containers/ChatInput'
import HeaderPage from '@/containers/HeaderPage'
import { ConversationHeaderTitle } from '@/containers/ConversationHeaderTitle'
import { CoworkOverviewPanel } from '@/containers/CoworkOverviewPanel'
import { ConversationColumn } from '@/components/ai-elements/conversation-column'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { route } from '@/constants/routes'
import { useServiceHub } from '@/hooks/useServiceHub'
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { toast } from 'sonner'
import { invoke } from '@tauri-apps/api/core'
import { Bot, Command, PanelRight, Sparkles } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { cn } from '@/lib/utils'
import { getLoadedModels } from '@janhq/tauri-plugin-llamacpp-api'
import { threadWorkspacePath } from '@janhq/tauri-plugin-agent-tools-api'
import { getModelDisplayName, getProviderTitle } from '@/lib/utils'
import { predefinedProviders } from '@/constants/providers'
import { providerHasRemoteApiKeys } from '@/lib/provider-api-keys'
import { runSlashCommand, SLASH_COMMANDS } from '@/lib/coworkCommands'
import {
  compactMessages,
  type ContextManagerConfig,
} from '@/lib/context-manager'
import { ModelFactory } from '@/lib/model-factory'
import { mergeQueued, useMessageQueue } from '@/stores/message-queue-store'
import { neutralizePingMarkers } from '@/lib/coworkPing'
import {
  useCoworkSessions,
  ensureCurrentSession,
} from '@/hooks/useCoworkSessions'
import type {
  AskAnswer,
  CoworkAttachedFile,
  CoworkMediaPart,
  CoworkTurn,
} from '@/types/coworkSession'
import type { Attachment } from '@/types/attachment'
import { useModelProvider } from '@/hooks/useModelProvider'
import { MessageItem } from '@/containers/MessageItem'
import SkillSelector from '@/containers/SkillSelector'
import {
  appendLiveMessages,
  coworkTurnsToUIMessages,
  liveTailStart,
  userTurn,
} from '@/lib/coworkTurns'
import { extractFilesFromPrompt } from '@/lib/fileMetadata'
import {
  coworkAllowsProvider,
  coworkLocalModel,
  coworkModelContext,
  recoverCoworkContext,
} from '@/lib/coworkModelControls'
import { isContextOverflowMessage } from '@/utils/error'
import { importAttachedFiles, withAttachedFiles } from '@/lib/coworkAttachments'
import { useToolCallRuntime, withToolTiming } from '@/hooks/useToolCallRuntime'
import { PromptProgress } from '@/components/PromptProgress'
import { useAutoScroll } from '@/hooks/useAutoScroll'
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from '@/components/ai-elements/conversation'
import { CoworkWorkspacePill } from '@/containers/CoworkWorkspacePill'
import { CoworkPlanToggle } from '@/containers/CoworkPlanToggle'
import { CoworkEmptyState } from '@/containers/CoworkEmptyState'
import { CoworkSessionNotice } from '@/containers/CoworkSessionNotice'
import { usePrompt } from '@/hooks/usePrompt'
import { awaitsModel } from '@/lib/agentActivity'
import { artifactsFromParts, artifactsFromTurns } from '@/lib/coworkArtifacts'
import { sessionAttachments } from '@/lib/coworkFiles'
import { CoworkArtifactCard } from '@/containers/CoworkArtifactCard'
import { CoworkPreviewPanel } from '@/containers/CoworkPreviewPanel'
import { CoworkDiffPanel } from '@/containers/CoworkDiffPanel'
import { CoworkTodoPanel } from '@/containers/CoworkTodoPanel'
import { CoworkTasksPanel } from '@/containers/CoworkTasksPanel'
import { CoworkChangesChip } from '@/containers/CoworkChangesChip'
import { CoworkFilesChip } from '@/containers/CoworkFilesChip'
import { CoworkFilesPanel } from '@/containers/CoworkFilesPanel'
import { CoworkTodoChip } from '@/containers/CoworkTodoChip'
import { CoworkTasksChip } from '@/containers/CoworkTasksChip'
import { CoworkModelChip } from '@/containers/CoworkModelChip'
import { ModelSettingSheet } from '@/containers/ModelSetting'
import { collectCodeFileDiffs } from '@/lib/coworkDiffs'
import { CoworkSandboxChip } from '@/containers/CoworkSandboxChip'
import { CoworkBudgetNotice } from '@/containers/CoworkBudgetNotice'
import { CoworkRunNotice } from '@/containers/CoworkRunNotice'
import { CoworkAskCard } from '@/containers/CoworkAskCard'
import { CoworkChatTransport } from '@/lib/coworkTransport'
import { getCoworkEnvironment } from '@/lib/coworkEnv'
import { dispatchCoworkTool } from '@/lib/coworkDispatch'
import { applyTodoOp, renderTodoResult } from '@/lib/coworkTodo'
import { parseAskRequest, renderAskResult } from '@/lib/coworkAsk'
import {
  EXECUTE_PLAN_LABEL,
  EXIT_PLAN_LABEL,
  PLAN_REVIEW_QUESTION_ID,
} from '@/lib/coworkPrompt'
import {
  getSandboxStatus,
  sandboxEnforces,
  writeBlackboard,
  importAttachment,
  cancelAgentThreadBash,
  cancelAgentThreadBashStrict,
  activeAgentMonitorIds,
} from '@/lib/agentTools'
import { monitorLaneFor, type MonitorLane } from '@/lib/coworkMonitor'
import { CoworkParkedNotice } from '@/containers/CoworkParkedNotice'
import type { MonitorView } from '@/types/coworkSession'
import { useWebSearchConfig } from '@/hooks/useWebSearchConfig'
import { MAX_AGENT_STEPS } from '@/lib/coworkBudget'
import {
  abortRun,
  createHandle,
  releaseHandle,
  isAbortLike,
  answerAsk,
  runTurn,
  type RunOutcome,
  type StreamSink,
  type ToolOutcome,
} from '@/lib/coworkRunner'
import {
  useCoworkRun,
  registerCoworkRunForClose,
  isCoworkClosing,
} from '@/hooks/useCoworkRun'
import {
  listSubagents,
  type SubagentDefinition,
} from '@/lib/coworkSubagentRegistry'
import {
  formatDispatchedPlan,
  parseDispatchPlan,
  resolveSubagent,
  parentToolNames,
  runSubagent,
  runDispatchPlan,
  subagentCompletionNotice,
  planCompletionNotice,
  SubagentInbox,
  type ResolvedSubagent,
} from '@/lib/coworkSubagent'
import { useSkills } from '@/hooks/useSkills'
import {
  filterSkillCommands,
  parseSkillCommand,
  resolveSkillCommand,
  skillCommandPrefix,
} from '@/lib/skillCommands'

// Slash-menu rows share keyboard behavior but expose their category visually.
type MenuItemKind = 'skill' | 'command' | 'model'

type MenuItem = {
  key: string
  label: string
  description: string
  kind: MenuItemKind
  onSelect: () => void
}

/**
 * Manual `/compact` budget. Unlike the transport's auto-compact (which uses the
 * model's real context window and so only fires when genuinely near the limit),
 * a manual compact means "shrink this now": keep only a recent tail and
 * summarize everything older, regardless of how big the window is.
 */
const MANUAL_COMPACT_CONFIG: ContextManagerConfig = {
  maxContextTokens: 8192,
  maxOutputTokens: 2048,
  autoCompact: true,
}

// Stable empty set, so a session with no monitors does not re-render on every
// store write the way a fresh `[]` from the selector would.
const NO_MONITORS: MonitorView[] = []
const NO_TURNS: CoworkTurn[] = []

/** The session's monitor lane, mirrored into the run store for the rail. */
function sessionMonitorLane(sid: string): MonitorLane {
  return monitorLaneFor(sid, () => ({
    started: (view) => useCoworkRun.getState().startMonitor(sid, view),
    updated: (update) => useCoworkRun.getState().updateMonitor(sid, update),
    stopped: (id) => useCoworkRun.getState().stopMonitor(sid, id),
  }))
}

/**
 * The Cowork conversation view. It reads the current session from the store;
 * `/cowork/$sessionId` keeps that selection in lockstep with the URL.
 */
// A queued slash command or skill needs runRequest's expansion, so it is never
// delivered into a running run, and draining stops at it to keep the order.
const isQueuedCommand = (text: string) => text.trimStart().startsWith('/')
// What can go into a running run: text, and not a command. An entry without
// text (attachments stay in the composer) waits for the run to end.
const steersRun = (text: string) => !!text.trim() && !isQueuedCommand(text)

/** Whether a queued message can be delivered into the session's running run. */
function steerPending(sid: string): boolean {
  const queue = useMessageQueue.getState()
  const head = queue.getQueue(sid)[0]
  return !!head && !queue.held[sid] && steersRun(head.text)
}

/** Resolves once `steerPending(sid)` holds, or when `signal` aborts. */
function waitForSteer(sid: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || steerPending(sid)) return resolve()
    const done = () => {
      unsubscribe()
      signal.removeEventListener('abort', done)
      resolve()
    }
    const unsubscribe = useMessageQueue.subscribe(() => {
      if (steerPending(sid)) done()
    })
    signal.addEventListener('abort', done, { once: true })
  })
}

export function CoworkPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const serviceHub = useServiceHub()
  const { selectedModel, selectedProvider, providers } = useModelProvider()

  const sessions = useCoworkSessions((s) => s.sessions)
  const currentId = useCoworkSessions((s) => s.currentId)
  const session = useMemo(
    () => sessions.find((s) => s.id === currentId) ?? null,
    [sessions, currentId]
  )
  const folder = session?.folder ?? null

  const { skills: skillCommands, invoke: invokeSkillCommand } = useSkills(folder)
  const planMode = session?.planMode ?? false

  const running = useCoworkRun((s) => !!(currentId && s.runId[currentId]))
  const contextRecovery = useRef({ mounted: true, pending: false })
  useEffect(() => {
    const recovery = contextRecovery.current
    recovery.mounted = true
    return () => { recovery.mounted = false }
  }, [])
  const liveTurns = useCoworkRun(
    (s) => (currentId ? s.liveTurns[currentId] : undefined) ?? NO_TURNS
  )
  const runOutcome = useCoworkRun((s) =>
    currentId ? s.outcomes[currentId] : undefined
  )
  const stoppedBy = runOutcome?.stoppedBy ?? null
  const runError = runOutcome?.errorText
  const overflowProvider =
    stoppedBy === 'error' && runError && isContextOverflowMessage(runError)
      ? providers.find((provider) => provider.provider === selectedProvider)
      : undefined
  const overflowModel = coworkLocalModel(overflowProvider, selectedModel?.id)
  const overflowContext = coworkModelContext(overflowProvider, selectedModel?.id)
  // The selected provider's own model entry (with settings) drives the model
  // settings sheet; undefined for remote/inactive providers, which hides its chip.
  const modelProvider = providers.find(
    (provider) => provider.provider === selectedProvider
  )
  const localModel = coworkLocalModel(modelProvider, selectedModel?.id)
  const [gitBranch, setGitBranch] = useState<string | null>(null)
  const [subagentDefs, setSubagentDefs] = useState<SubagentDefinition[]>([])
  const [workspacePath, setWorkspacePath] = useState<string | null>(null)
  // The step just finished, so the counter tracks a run instead of jumping once
  // at the end. Falls back to the committed usage between runs.
  const liveUsage = useCoworkRun((s) =>
    currentId ? s.usage[currentId] : undefined
  )
  // The rail holds one panel at a time: they all want the width, so showing
  // two together starves the transcript (C7).
  const desktopOverview = useMediaQuery('(min-width: 1280px)', true)
  const [overviewOpen, setOverviewOpen] = useState(true)
  const [overviewRequested, setOverviewRequested] = useState(false)
  const [rail, setRail] = useState<
    | { kind: 'preview'; path: string }
    | { kind: 'diff' }
    | { kind: 'files' }
    | { kind: 'todos' }
    | { kind: 'tasks' }
    | { kind: 'model' }
    | null
  >(null)
  const showPreview = useCallback(
    (path: string) => {
      setOverviewOpen(false)
      setRail({ kind: 'preview', path })
    },
    []
  )
  const ask = useCoworkRun((s) =>
    currentId ? s.pendingAsks[currentId]?.[0] : undefined
  )

  const {
    containerRef: reasoningContainerRef,
    isAtBottom: isReasoningAtBottom,
    handleScroll: handleReasoningScroll,
    forceScrollToBottom: forceScrollReasoningToBottom,
  } = useAutoScroll()

  // The session's sandbox, resolved once so the workspace pill can name the
  // directory writes actually land in.
  useEffect(() => {
    let alive = true
    if (!session?.id) return
    void (async () => {
      try {
        const dataFolder = await serviceHub.app().getJanDataFolder()
        if (!dataFolder) return
        const path = await threadWorkspacePath(dataFolder, session.id)
        if (alive) setWorkspacePath(path)
      } catch {
        // A missing path only costs the pill a subtitle.
      }
    })()
    return () => {
      alive = false
    }
  }, [session?.id, serviceHub])

  // Saved definitions name the `task` tool's options. Loaded once: the list is
  // only advertised, so a definition added mid-session applies at the next run.
  useEffect(() => {
    let alive = true
    void listSubagents().then((defs) => {
      if (alive) setSubagentDefs(defs)
    })
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    if (!folder) {
      setGitBranch(null)
      return
    }
    invoke<string | null>('agent_git_branch', { project: folder })
      .then(setGitBranch)
      .catch(() => setGitBranch(null))
  }, [folder])

  const attachFolder = useCallback(async () => {
    const picked = await serviceHub.dialog().open({ directory: true })
    if (typeof picked !== 'string') return
    const sid = ensureCurrentSession()
    useCoworkSessions.getState().setFolder(sid, picked)
  }, [serviceHub])

  const detachFolder = useCallback(() => {
    if (session?.id) useCoworkSessions.getState().setFolder(session.id, null)
  }, [session?.id])

  // `liveTurns` holds only the rows this run has produced — `commitTurns`
  // appends them — so the committed transcript has to be shown alongside it or
  // the conversation disappears the moment a follow-up run starts.
  const viewingRun = running
  const displayedTurns = useMemo(
    () =>
      viewingRun
        ? [...(session?.turns ?? []), ...liveTurns]
        : (session?.turns ?? []),
    [viewingRun, liveTurns, session?.turns]
  )
  // Committed and live rows are converted separately so a streamed delta
  // rebuilds only the live tail; the committed messages keep their identity
  // and `MessageItem` skips them.
  const committedMessages = useMemo(
    () =>
      coworkTurnsToUIMessages(session?.turns ?? [], session?.id ?? 'cowork'),
    [session?.turns, session?.id]
  )
  const liveMessages = useMemo(
    () =>
      viewingRun
        ? coworkTurnsToUIMessages(
            liveTurns,
            session?.id ?? 'cowork',
            session?.turns?.length ?? 0
          )
        : [],
    [viewingRun, liveTurns, session?.id, session?.turns]
  )
  const uiMessages = useMemo(
    () =>
      viewingRun
        ? appendLiveMessages(committedMessages, liveMessages)
        : committedMessages,
    [viewingRun, committedMessages, liveMessages]
  )
  // Where the live tail begins. Every message from here on is mid-run: its
  // write parts may yet be rewritten, and a <SYSTEM> note (a subagent finishing,
  // a monitor matching) can split the turn so an earlier fragment is not the
  // final answer either. Artifact cards wait until the run ends and control is
  // back with the user; committed turns from before the run keep theirs.
  const liveStartIdx = useMemo(
    () =>
      viewingRun
        ? liveTailStart(committedMessages, liveMessages)
        : uiMessages.length,
    [viewingRun, committedMessages, liveMessages, uiMessages.length]
  )

  const usage = liveUsage ?? session?.lastUsage ?? null
  // Cowork writes model loads to `useCoworkRun`, keyed by session id, so the
  // meter cannot see them on its own; hand it the mirror so the launched window
  // is refetched when the engine reloads.
  const sessionLoadingModel = useCoworkRun((s) =>
    currentId ? !!s.loadingModels[currentId] : false
  )
  const tokenSource = useMemo(
    () => ({
      threadId: session?.id,
      usage: usage
        ? {
            inputTokens: usage.prompt_tokens,
            outputTokens: usage.completion_tokens,
            totalTokens: usage.total_tokens,
          }
        : undefined,
      loadingModel: sessionLoadingModel,
    }),
    [session?.id, usage, sessionLoadingModel]
  )

  // Live runs write into the run store; a committed session carries its own.
  const liveSubagents = useCoworkRun((s) =>
    session?.id ? s.subagents[session.id] : undefined
  )
  const subagents = useMemo(
    () => liveSubagents ?? session?.subagents ?? [],
    [liveSubagents, session?.subagents]
  )
  // Monitors are the session's and outlive a run; the parked flag is run-only.
  const monitors = useCoworkRun(
    (s) => (session?.id ? s.monitors[session.id] : undefined) ?? NO_MONITORS
  )
  const parked = useCoworkRun((s) =>
    session?.id ? (s.parked[session.id] ?? false) : false
  )
  const watchingCount = useMemo(
    () => monitors.filter((m) => m.status === 'running').length,
    [monitors]
  )
  const fileDiffs = useMemo(
    () => collectCodeFileDiffs(displayedTurns, subagents),
    [displayedTurns, subagents]
  )
  const attachments = useMemo(
    () => sessionAttachments(displayedTurns),
    [displayedTurns]
  )
  const artifacts = useMemo(
    // The attached folder is the workspace root (#8882), so a relative tool path
    // resolves against it; fall back to the sandbox when nothing is attached.
    () => artifactsFromTurns(displayedTurns, folder ?? workspacePath),
    [displayedTurns, folder, workspacePath]
  )

  const awaitingModel = useMemo(
    () => awaitsModel(running, displayedTurns),
    [running, displayedTurns]
  )


  /**
   * Drive one request. `text` is null for a resume — a retry after a failure
   * re-runs the committed history rather than re-sending the question, which
   * would leave the model reading it twice.
   */
  type CoworkAttachments = {
    media?: CoworkMediaPart[]
    files?: CoworkAttachedFile[]
  }

  const runRequest = async (
    text: string | null,
    attachments?: CoworkAttachments,
    sid = ensureCurrentSession(),
    /** Called once the run is claimed, i.e. the request was not refused. */
    onAccepted?: () => void
  ) => {
    const store = useCoworkSessions.getState()
    const current = store.sessions.find((s) => s.id === sid)
    // A closing window has already stopped its runs; a new one would start a
    // turn nobody awaits. An unavailable session is read-only by design.
    if (
      isCoworkClosing() ||
      !current ||
      current.unavailable ||
      useCoworkRun.getState().runId[sid]
    )
      return
    if (!text && !(current?.messages?.length ?? 0)) return
    const modelState = useModelProvider.getState()
    const modelChoice =
      current.model ??
      (modelState.selectedModel
        ? {
            provider: modelState.selectedProvider,
            id: modelState.selectedModel.id,
          }
        : undefined)
    const selectedProvider = modelChoice?.provider ?? ''
    const runProvider = modelState.providers.find(
      (provider) => provider.provider === selectedProvider && provider.active
    )
    const selectedModel = runProvider?.models.find(
      (model) => model.id === modelChoice?.id
    )
    if (!selectedModel?.id) {
      toast.error(t('common:selectModel'))
      return
    }
    if (!coworkAllowsProvider(runProvider)) {
      toast.error(t('common:coworkExtensionProvider'))
      return
    }
    // Without tool calling the transport drops the tool set silently, and the
    // agent then narrates work it never did. Refusing up front is honest; a
    // toolless "agent" run is worse than no run.
    if (!selectedModel.capabilities?.includes('tools')) {
      toast.error(t('common:modelNoTools', { model: selectedModel.id }))
      return
    }
    if (!current.model && modelChoice) store.setModel(sid, modelChoice)
    // Claim this session before asynchronous preparation. Another session may
    // submit immediately, but a second request in this one must wait.
    const handle = createHandle(sid, crypto.randomUUID())
    const controller = handle.outer
    useCoworkRun
      .getState()
      .beginRun(sid, handle.runId, text ?? '', attachments?.media)
    onAccepted?.()
    // The window-close handshake (see coworkSync) must stop this run and wait
    // for its final commit: until the `finally` below commits, the transcript
    // and wire history exist only in this closure. Registered synchronously with
    // the claim so a background or unmounted run participates too.
    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    let closeRequested = false
    let cancellationConfirmed = false
    let committed = false
    const unregisterClose = registerCoworkRunForClose(async () => {
      closeRequested = true
      abortRun(sid)
      // A JS abort cannot kill native shells, nor force a stalled promise to
      // settle. Refuse the close if teardown cannot be confirmed in time and
      // stay registered so a later close can retry.
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.all([
            done,
            cancelAgentThreadBashStrict(sid).then(() => {
              cancellationConfirmed = true
              if (committed) unregisterClose()
            }),
          ]),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () =>
                reject(
                  new Error('Cowork teardown did not settle; keeping the window open')
                ),
              5000
            )
          }),
        ])
      } finally {
        clearTimeout(timeout)
      }
    })
    let runTurns: CoworkTurn[] = []
    // Where the rows of the step being streamed start. A run can answer more
    // than once (after a ping or a steered message), so the streaming writers
    // and the settling in onStep keep to the current step's rows and never
    // touch an earlier answer.
    let stepStart = 0
    let liveFrame: number | null = null
    const syncLive = () => {
      if (liveFrame != null) {
        cancelAnimationFrame(liveFrame)
        liveFrame = null
      }
      useCoworkRun.getState().setLiveTurns(sid, [...runTurns])
    }
    const scheduleLiveSync = () => {
      if (liveFrame != null) return
      liveFrame = requestAnimationFrame(() => {
        liveFrame = null
        useCoworkRun.getState().setLiveTurns(sid, [...runTurns])
      })
    }
    const pushLive = (turns: CoworkTurn[]) => {
      runTurns.push(...turns)
      syncLive()
    }
    let messages = current.messages ?? []
    let outcome: RunOutcome | null = null
    let thrown: Pick<RunOutcome, 'stoppedBy' | 'errorText'> | null = null
    try {
      // Display the invocation, but expand it only in the model's history. Keep
      // this in the shared request path so edits, retries and queued turns also
      // invoke skills instead of sending the slash text as an ordinary prompt.
      let modelText = text
      const parsedSkill = text ? parseSkillCommand(text) : null
      const builtIn = parsedSkill
        ? SLASH_COMMANDS.some(
            (command) => command.name === `/${parsedSkill.name}`
          )
        : false
      const skill =
        parsedSkill && (parsedSkill.explicit || !builtIn)
          ? resolveSkillCommand(skillCommands, parsedSkill)
          : null
      // A request that fails here ends the run without an outcome; like a
      // failed run, it holds what was queued meanwhile.
      if (parsedSkill?.explicit && !skill) {
        toast.error(
          t('common:coworkSlash.skillUnavailable', { name: parsedSkill.name })
        )
        useMessageQueue.getState().hold(sid)
        return
      }
      if (skill && parsedSkill) {
        try {
          modelText = await invokeSkillCommand(skill.name, parsedSkill.args)
        } catch (error) {
          toast.error(String(error))
          useMessageQueue.getState().hold(sid)
          return
        }
      }
      // Only while the title is still the default: a rename made during the
      // awaits above (skill expansion) must win. Newlines and runs of
      // whitespace are collapsed so a pasted multi-line prompt does not become
      // an unreadable sidebar title.
      if (text)
        store.setTitleIfDefault(
          sid,
          text.trim().replace(/\s+/g, ' ').slice(0, 40)
        )

      runTurns = text
        ? [userTurn(text, attachments?.media, attachments?.files)]
        : []
      syncLive()

      let files = attachments?.files
      const baseMessages = current?.messages ?? []
      messages = text
        ? [
            ...baseMessages,
            {
              id: `${sid}-user-${baseMessages.length}`,
              role: 'user',
              parts: [
                {
                  type: 'text',
                  text: neutralizePingMarkers(
                    withAttachedFiles(modelText ?? text, files)
                  ),
                },
                ...(attachments?.media ?? []),
              ],
            } as any,
          ]
        : [...baseMessages]
      // Local models load before the first token, but only on a cold start. Probe
      // the engine so the load card shows on a real load, not on every warm run.
      if (selectedProvider === 'llamacpp') {
        try {
          const loaded = await getLoadedModels()
          if (!loaded.includes(selectedModel.id)) {
            useCoworkRun.getState().setSessionModelLoadProgress(sid, undefined)
            useCoworkRun.getState().setSessionLoadingModel(sid, true)
          }
        } catch {
          // Probe failed; skip the card rather than flash it every run.
        }
      }

      // Documents go into the workspace before the question is sent, so the
      // paths the question names exist by the time the agent reads them. The
      // row was shown first: parsing a large PDF takes a moment.
      if (text && files?.length) {
        files = await importAttachedFiles(files, {
          parse: async (path, fileType) =>
            (await serviceHub.rag().parseDocument?.(path, fileType)) ?? '',
          importFile: (path, parsed) => importAttachment(sid, path, parsed),
        })
        runTurns = [userTurn(text, attachments?.media, files)]
        messages[messages.length - 1].parts[0] = {
          type: 'text',
          text: neutralizePingMarkers(
            withAttachedFiles(modelText ?? text, files)
          ),
        }
        syncLive()
      }

      // Warm the sandbox probe: the transport's prompt and tool set read it
      // synchronously via sandboxEnforces().
      await getSandboxStatus()
      // Read once per run, not subscribed: the advertised set is frozen for the
      // run anyway, so a mid-run flip in Settings would only desync the prompt.
      const webSearch = useWebSearchConfig.getState().webSearchEnabled
      // One snapshot per run, shared with every child this run dispatches.
      const environment = await getCoworkEnvironment()
      const failedReadPaths = current?.planMode ? new Set<string>() : undefined
      const runConfig = {
        model: { provider: selectedProvider, id: selectedModel.id },
        planMode: current?.planMode ?? false,
        subagentNames: subagentDefs.map((d) => d.name),
        // Always on at depth 0, even with nothing saved: an unknown name runs as
        // a focused general-purpose subagent, as it does in Rust.
        allowSubagents: true,
        webSearch,
        workspacePath,
        readOnlyFolder: current?.folder ?? null,
      }
      const transport = new CoworkChatTransport(sid, runConfig)
      await transport.refreshTools()

      // Owned by this request: children cannot outlive the run whose signal
      // aborts them, so a fresh inbox per run can never hold a stale ping.
      const inbox = new SubagentInbox()
      // The session's, not the run's: a watcher keeps going after this run has
      // answered, and its pings are drained by whichever run is up next.
      const monitorLane = sessionMonitorLane(sid)

      const sink: StreamSink = {
        onText: (delta) => {
          const last =
            runTurns.length > stepStart ? runTurns[runTurns.length - 1] : null
          if (last && last.role === 'assistant') {
            last.content += delta
            scheduleLiveSync()
          } else {
            pushLive([{ role: 'assistant', content: delta }])
          }
        },
        // Native reasoning streams beside the content, so the collapsible
        // thinking block fills in live instead of the transcript sitting silent
        // for the whole chain of thought.
        onReasoning: (delta) => {
          const last =
            runTurns.length > stepStart ? runTurns[runTurns.length - 1] : null
          if (last && last.role === 'assistant') {
            last.reasoning = (last.reasoning ?? '') + delta
            scheduleLiveSync()
          } else {
            pushLive([{ role: 'assistant', content: '', reasoning: delta }])
          }
        },
        onToolStart: (callId, name) =>
          pushLive([
            {
              role: 'tool',
              content: '',
              callId,
              name,
              status: 'running',
              argsLive: '',
            },
          ]),
        // Raw JSON, appended as it arrives. The transcript reads a `write`'s
        // destination and body straight out of this fragment, so the card fills
        // in as the model types rather than waiting for the closing brace.
        onToolArgsDelta: (callId, delta) => {
          const row = runTurns.find((turn) => turn.callId === callId)
          if (!row) return
          row.argsLive = (row.argsLive ?? '') + delta
          scheduleLiveSync()
        },
        onToolCall: (call) => {
          const row = runTurns.find((turn) => turn.callId === call.toolCallId)
          if (row) {
            row.args = call.input
            syncLive()
          }
        },
      }

      stepStart = runTurns.length
      outcome = await runTurn({
        messages,
        signal: controller.signal,
        // Starts at zero each request, matching Rust: `SessionBudget` is built
        // inside `run_orchestration_streamed`, so the allowance is per request.
        // The previous turn's `total_tokens` is a context size, not a spend, and
        // seeding with it would pre-charge the whole replayed prompt.
        sessionTokens: 0,
        deps: {
          sendStep: (msgs, signal) =>
            transport.sendMessages({
              chatId: sid,
              messages: msgs,
              abortSignal: signal,
              trigger: 'submit-message',
              messageId: undefined,
            } as any),
          dispatch: (call) =>
            // Timed through the shared runtime store, which is what puts a
            // ticking duration on the tool's own card. Calls run one at a time
            // here, so each is its own queue of one.
            withToolTiming(call.toolCallId, () =>
              dispatchCoworkTool(call, {
                sessionId: sid,
                readOnlyFolder: current?.folder ?? null,
                planMode: runConfig.planMode,
                failedReadPaths,
                webSearch,
                monitors: monitorLane,
                onTodo: async (input) => {
                  const result = applyTodoOp(
                    useCoworkSessions
                      .getState()
                      .sessions.find((s) => s.id === sid)?.todos,
                    input
                  )
                  if (result.error) {
                    return { output: `ERROR: ${result.error}`, isError: true }
                  }
                  useCoworkSessions.getState().setTodos(sid, result.list)
                  return { output: renderTodoResult(result.list) }
                },
                onAsk: (callId, input) =>
                  new Promise<ToolOutcome>((resolve) => {
                    const parsed = parseAskRequest(input)
                    if (typeof parsed === 'string') {
                      resolve({ output: `ERROR: ${parsed}`, isError: true })
                      return
                    }
                    useCoworkRun.getState().addPendingAsk(sid, callId, parsed)
                    handle.pendingAsks.set(callId, (answers) => {
                      useCoworkRun.getState().removePendingAsk(sid, callId)
                      const planReview =
                        runConfig.planMode &&
                        parsed.questions.length === 1 &&
                        parsed.questions[0].id === PLAN_REVIEW_QUESTION_ID
                      const selection =
                        answers?.length === 1 &&
                        answers[0].id === PLAN_REVIEW_QUESTION_ID &&
                        answers[0].selected.length === 1
                          ? answers[0].selected[0]
                          : undefined
                      if (
                        planReview &&
                        (selection === EXECUTE_PLAN_LABEL ||
                          selection === EXIT_PLAN_LABEL)
                      ) {
                        runConfig.planMode = false
                        useCoworkSessions.getState().setPlanMode(sid, false)
                        // Approval is a deliberate run boundary: refresh the
                        // prompt and tools together before the next model step.
                        transport.setConfig(runConfig)
                        transport.unfreezeTools()
                        failedReadPaths?.clear()
                      }
                      resolve(renderAskResult(answers))
                      if (
                        planReview &&
                        (answers === null || selection === EXIT_PLAN_LABEL) &&
                        !controller.signal.aborted
                      ) {
                        abortRun(sid)
                      }
                    })
                  }),
                onTask: async (callId, input) => {
                  const plan = parseDispatchPlan(input)
                  if (typeof plan === 'string') {
                    return { output: `ERROR: ${plan}`, isError: true }
                  }
                  if (!transport.model) {
                    return {
                      output:
                        'ERROR: no model is loaded for this run, so no subagent can start',
                      isError: true,
                    }
                  }
                  // Resolve every subagent up front so a tool-allowlist conflict
                  // fails the whole dispatch atomically, before any child starts
                  // (as in Rust). Names are unique across the plan.
                  const parentTools = parentToolNames(transport.advertisedTools)
                  const resolvedByName = new Map<string, ResolvedSubagent>()
                  for (const phase of plan.phases) {
                    for (const req of phase.subagents) {
                      const resolved = resolveSubagent(
                        req,
                        subagentDefs,
                        parentTools
                      )
                      if ('error' in resolved) {
                        return {
                          output: `ERROR: ${resolved.error}`,
                          isError: true,
                        }
                      }
                      resolvedByName.set(req.name, resolved)
                    }
                  }

                  // A single-phase fan-out pings per child the moment it
                  // finishes; a multi-phase plan keeps every child silent and
                  // rings the doorbell once, when the last phase finishes
                  // (mirrors the Rust `notify_on_finish` split).
                  const multi = plan.phases.length > 1

                  // Register the later phases up front as waiting, so the panel
                  // shows them queued behind the phase in flight; each is
                  // promoted by its own start (mirrors the Rust SubagentPlan).
                  const pending = plan.phases.slice(1).flatMap((phase) =>
                    phase.subagents.map((s) => ({
                      runId: `${callId}-${s.name}`,
                      name: s.name,
                      phase: phase.number,
                    }))
                  )
                  if (pending.length > 0) {
                    useCoworkRun.getState().planSubagents(sid, pending)
                  }

                  const model = transport.model
                  // The scratch is a real host path (in the OS cache dir) on
                  // every platform, which this side does not know up front, so
                  // no dir is advertised: each completion notice carries the
                  // exact path `writeBlackboard` returns.
                  const blackboardDir = null

                  // The plan hold keeps the run alive across the whole plan,
                  // including the gap between one phase finishing and the next
                  // dispatching (mirrors the Rust `plans_pending` guard).
                  // Released once, in the finally below.
                  inbox.begin()
                  void runDispatchPlan(plan, callId, {
                    runOne: (req, description, id) => {
                      const resolved = resolvedByName.get(req.name)
                      if (!resolved) {
                        // Unreachable: every name was resolved above. Guard for
                        // types (and never leave the plan hold unbalanced).
                        return Promise.resolve({
                          output: `ERROR: subagent '${req.name}' was not resolved`,
                          usage: null,
                          isError: true,
                          sessionTokens: 0,
                        })
                      }
                      return runSubagent({
                        resolved,
                        description,
                        // The parent's instance: a second one would mean a
                        // second llama-server load for the same model.
                        model,
                        parentTools: transport.advertisedTools,
                        system: {
                          workspacePath,
                          readOnlyFolder: current?.folder ?? null,
                          bashAvailable: sandboxEnforces(),
                          environment,
                        },
                        signal: controller.signal,
                        sessionTokens: 0,
                        // A child never gets `todo`/`ask`/`task`, so these refuse
                        // rather than execute: a model can still emit a call to a
                        // tool that was never advertised.
                        dispatch: (call) =>
                          dispatchCoworkTool(call, {
                            sessionId: sid,
                            readOnlyFolder: current?.folder ?? null,
                            planMode: current?.planMode ?? false,
                            webSearch,
                            // A child has no inbox for a watcher to ping.
                            monitors: null,
                            onTodo: async () => ({
                              output:
                                'The todo list belongs to the agent that dispatched you.',
                              isError: true,
                            }),
                            onAsk: async () => ({
                              output:
                                'You cannot ask the user questions. Decide, and say what you assumed.',
                              isError: true,
                            }),
                            onTask: async () => ({
                              output: 'A subagent cannot dispatch subagents.',
                              isError: true,
                            }),
                          }),
                        events: {
                          onQueued: (waiting) =>
                            useCoworkRun
                              .getState()
                              .queueSubagent(sid, id, req.name, waiting),
                          onStart: () =>
                            useCoworkRun
                              .getState()
                              .startSubagent(sid, id, req.name),
                          onInner: (event) =>
                            useCoworkRun
                              .getState()
                              .routeIntoSubagent(sid, id, event),
                          onEnd: (usage) =>
                            useCoworkRun.getState().endSubagent(sid, id, usage),
                        },
                      })
                    },
                    writeBlackboard: (name, content) =>
                      writeBlackboard(sid, name, content),
                    // A cancelled run dispatches no further phase; see
                    // `DispatchPlanCallbacks.signal`.
                    signal: controller.signal,
                    // begin at dispatch, finish at completion: with the plan hold
                    // above, inbox.pending() never reads false mid-plan.
                    onDispatch: () => inbox.begin(),
                    onComplete: (id, name, result, savedPath) => {
                      useCoworkRun
                        .getState()
                        .attachSubagentOutput(sid, id, result.output)
                      // Multi-phase: decrement the child's slot without a ping;
                      // the terminal notice below is the plan's one doorbell.
                      if (multi) {
                        inbox.abandon()
                        return
                      }
                      inbox.finish(
                        subagentCompletionNotice({
                          name,
                          callId: id,
                          savedPath,
                          output: result.output,
                          isError: result.isError,
                        })
                      )
                    },
                  })
                    .then((finalPhase) => {
                      // Ring once for the whole plan, after its last phase. Queue
                      // the ping (note, not finish) since the plan-hold slot is
                      // released by the finally below. A cancelled run gets no
                      // notice: the plan did not finish, and nobody is waiting.
                      if (multi && !controller.signal.aborted) {
                        inbox.note(
                          planCompletionNotice({
                            phaseCount: plan.phases.length,
                            totalSubagents: plan.phases.reduce(
                              (n, p) => n + p.subagents.length,
                              0
                            ),
                            finalPhase,
                          })
                        )
                      }
                    })
                    // runDispatchPlan never throws; this only guarantees the plan
                    // hold is released even if a callback above does.
                    .catch(() => {})
                    .finally(() => inbox.abandon())

                  return { output: formatDispatchedPlan(plan, blackboardDir) }
                },
              })
            ),
          sink,
          onStep: ({ result, turns, outcomes }) => {
            if (result.usage)
              useCoworkRun.getState().setUsage(sid, result.usage)
            // Replace the optimistic running rows with the settled ones so the
            // transcript shows results, not spinners.
            runTurns = runTurns.filter(
              (turn, i) =>
                i < stepStart ||
                (!(turn.role === 'tool' && outcomes.has(turn.callId ?? '')) &&
                  !(turn.role === 'assistant' && turn.content === result.text))
            )
            pushLive(turns)
            stepStart = runTurns.length
            for (const [callId, outcome] of outcomes) {
              if (outcome.diff) {
                useToolCallRuntime.getState().recordDiff(callId, outcome.diff)
              }
            }
          },
          nextMessageId: (() => {
            let n = baseMessages.length
            return () => `${sid}-asst-${n++}`
          })(),
          // What the user queued while this run goes on. Shown as it is
          // delivered, like the inbox below and before its notes, so the
          // transcript keeps the order the model saw. Held queues and slash
          // commands wait for the end of the run.
          steering: {
            take: () => {
              const batch = steerPending(sid)
                ? useMessageQueue
                    .getState()
                    .drain(sid, (m) => steersRun(m.text))
                : []
              if (batch.length === 0) return []
              const text = mergeQueued(batch)
              pushLive([userTurn(text)])
              return [neutralizePingMarkers(text)]
            },
            pending: () => steerPending(sid),
            wait: (signal) => waitForSteer(sid, signal),
          },
          inbox: {
            // Shown as it is delivered, not as it is queued: the transcript
            // then reads in the order the model saw things, and the turn that
            // reacts to a subagent finishing has the note it is replying to
            // directly above it.
            take: () => {
              const notices = [...inbox.take(), ...monitorLane.take()]
              // The row gets the headline; the model gets the instructions that
              // follow it, which are addressed to it alone.
              pushLive(
                notices.map((n) => ({
                  role: 'system' as const,
                  content: n.headline,
                }))
              )
              return notices.map((n) => n.text)
            },
            // A running watcher is not pending work: only a queued match is,
            // so the run ends under a monitor and the user can keep talking.
            pending: () => inbox.pending() || monitorLane.hasQueued(),
            wait: (signal) =>
              Promise.race([inbox.wait(signal), monitorLane.wait(signal)]),
            // The model is idle for the whole wait; the transcript says so
            // instead of showing a "Working…" spinner over nothing.
            onParked: (p) => useCoworkRun.getState().setParked(sid, p),
          },
        },
      })
    } catch (e) {
      // The runner turns a failed step into an outcome, so this is the last
      // resort — a fault in the loop itself. Either way it is not a tool call,
      // and rendering it as one claimed the agent had run something.
      thrown = isAbortLike(e, controller.signal)
        ? { stoppedBy: 'aborted' }
        : {
            stoppedBy: 'error',
            errorText: e instanceof Error ? e.message : String(e),
          }
    } finally {
      // clearCodeRun below also drops the session's load state; this makes the
      // card disappear the instant the run ends, before that broader reset.
      useCoworkRun.getState().setSessionLoadingModel(sid, false)
      useCoworkSessions
        .getState()
        .commitTurns(
          sid,
          runTurns,
          outcome?.messages ?? messages,
          useCoworkRun.getState().subagents[sid] ?? [],
          outcome?.usage ?? undefined
        )
      committed = true
      resolveDone()
      if (!closeRequested || cancellationConfirmed) unregisterClose()
      if (liveFrame != null) cancelAnimationFrame(liveFrame)
      for (const resolve of handle.pendingAsks.values()) resolve(null)
      handle.pendingAsks.clear()
      releaseHandle(sid, handle)
      useCoworkRun.getState().clearCodeRun(sid)
      const stop = thrown?.stoppedBy ?? outcome?.stoppedBy ?? null
      if (stop)
        useCoworkRun.getState().setOutcome(sid, {
          stoppedBy: stop,
          errorText: thrown?.errorText ?? outcome?.errorText,
        })

      const queuedNext = useMessageQueue.getState().getQueue(sid).length > 0
      if (stop && !(stop === 'done' && queuedNext)) {
        void notifyRun({
          kind:
            stop === 'aborted' ? 'cancel' : stop === 'error' ? 'error' : 'finish',
          threadId: sid,
          eventId: handle.runId,
        })
      }

      // Message queue (ChatInput enqueues while chatStatus is 'streaming',
      // scoped to this session): a clean finish sends what is queued. An
      // error, a stop, a budget halt or a reply cut off at the length limit
      // holds it instead: the chips stay, and nothing more is sent unattended
      // until the user starts the next turn.
      if (stop && (stop !== 'done' || outcome?.cutOff)) {
        useMessageQueue.getState().hold(sid)
      } else if (stop === 'done') {
        // Continue the originating session with its captured model and skill
        // context, even when a different session is now being viewed.
        setTimeout(() => deliverQueuedRun(sid), 0)
      }
    }
  }

  // Sends what is queued for an idle session as one run. A slash command or
  // skill at the head goes alone, since runRequest only parses the start of
  // its text; otherwise everything up to the next one is merged. The messages
  // leave the queue only once the run is accepted, so a refused one keeps them.
  const deliverQueuedRun = (sid: string) => {
    if (isCoworkClosing()) return
    if (!useCoworkSessions.getState().sessions.some((s) => s.id === sid)) return
    if (useCoworkRun.getState().runId[sid]) return
    const queue = useMessageQueue.getState()
    if (queue.held[sid]) return
    const queued = queue.getQueue(sid)
    if (queued.length === 0) return
    const end = queued.findIndex((m) => isQueuedCommand(m.text))
    const batch =
      end === 0 ? queued.slice(0, 1) : end === -1 ? queued : queued.slice(0, end)
    const ids = batch.map((m) => m.id)
    void runRequest(mergeQueued(batch), undefined, sid, () =>
      useMessageQueue.getState().removeMessages(sid, ids)
    )
  }

  // Read through a ref so the memoized message rows keep a stable callback
  // while still calling the current render's closure.
  const runRequestRef = useRef(runRequest)
  runRequestRef.current = runRequest

  // A run the user asks for (retry, regenerate, an edited question, a slash
  // command's prompt): once accepted it releases what an earlier stop or
  // failure held. A monitor's run does not, nor does the queue's own.
  const runUserRequest = useCallback(
    (text: string | null, attachments?: CoworkAttachments) => {
      const sid = ensureCurrentSession()
      return runRequestRef.current(text, attachments, sid, () =>
        useMessageQueue.getState().release(sid)
      )
    },
    []
  )

  const sessionUnavailable = !!session?.unavailable

  /**
   * `/compact`: summarize everything but the recent tail into one system
   * message, reusing the transport's auto-compact machinery (context-manager).
   * The transcript (`turns`) is untouched — compaction rewrites what the model
   * replays, not what the user reads.
   */
  const handleCompact = async () => {
    const sid = session?.id
    const msgs = session?.messages ?? []
    if (!sid || msgs.length === 0) {
      toast(t('common:cmdNothingToCompact'))
      return
    }
    if (!selectedModel?.id) {
      toast.error(t('common:selectModel'))
      return
    }
    const provider = providers.find((p) => p.provider === selectedProvider)
    if (!provider) {
      toast.error(t('common:selectModel'))
      return
    }
    try {
      const model = await ModelFactory.createModel(selectedModel.id, provider)
      const result = await compactMessages(msgs, MANUAL_COMPACT_CONFIG, model)
      if (result.trimmedCount === 0 || !result.compactedSummary) {
        toast(t('common:cmdNothingToCompact'))
        return
      }
      useCoworkSessions.getState().setMessages(sid, result.messages)
      toast.success(
        t('common:cmdCompacted', {
          before: msgs.length,
          after: result.messages.length,
        })
      )
    } catch (e) {
      toast.error(t('common:cmdCompactFailed', { error: String(e) }))
    }
  }

  const handleSubmit = (
    text: string,
    files?: CoworkMediaPart[],
    documents?: Attachment[]
  ): 'refused' | undefined => {
    const skillCommand = parseSkillCommand(text)
    const isBuiltInCommand = skillCommand
      ? SLASH_COMMANDS.some((command) => command.name === `/${skillCommand.name}`)
      : false
    const skill =
      skillCommand && (skillCommand.explicit || !isBuiltInCommand)
        ? resolveSkillCommand(skillCommands, skillCommand)
        : null
    if (skillCommand?.explicit && !skill) {
      toast.error(
        t('common:coworkSlash.skillUnavailable', { name: skillCommand.name })
      )
      return 'refused'
    }

    // Non-skill slash commands are client-side actions.
    if (!skill && text.trim().startsWith('/')) {
      runSlashCommand(text, {
        t,
        running,
        currentId,
        submitTurn: (prompt) => void runUserRequest(prompt),
        openRail: (kind) => setRail({ kind }),
        compact: () => void handleCompact(),
      })
      return
    }
    // Every refusal in runRequest happens before its first await, so whether
    // the run was claimed is known by the time the call returns.
    let accepted = false
    const sid = ensureCurrentSession()
    void runRequest(
      text,
      {
        media: files,
        files: documents
          ?.filter((d): d is Attachment & { path: string } => !!d.path)
          .map((d) => ({
            name: d.name,
            path: d.path,
            fileType: d.fileType,
            size: d.size,
          })),
      },
      sid,
      () => {
        accepted = true
        // A turn the user starts releases what an earlier stop or failure held.
        useMessageQueue.getState().release(sid)
      }
    )
    return accepted ? undefined : 'refused'
  }


  // Slash-command menu: the input text lives in the shared usePrompt store, so
  // the menu (and its keyboard nav) works without touching ChatInput.
  const prompt = usePrompt((s) => s.prompt)
  const [menuIndex, setMenuIndex] = useState(0)

  // Switchable models for /models - mirrors the model picker's filtering
  // (active providers, no embedding models, remote providers only with a key),
  // narrowed to tool-capable models since runRequest refuses the rest anyway.
  const allModels = useMemo(() => {
    const items: {
      providerName: string
      providerTitle: string
      id: string
      label: string
    }[] = []
    providers.forEach((p) => {
      if (!p.active) return
      const isPredefined = predefinedProviders.some((e) =>
        e.provider.includes(p.provider)
      )
      if (
        p.provider !== 'llamacpp' &&
        !providerHasRemoteApiKeys(p) &&
        (isPredefined || p.models.length === 0)
      )
        return
      p.models.forEach((m) => {
        if (!m.capabilities?.includes('tools')) return
        items.push({
          providerName: p.provider,
          providerTitle: getProviderTitle(p),
          id: m.id,
          label: getModelDisplayName(m),
        })
      })
    })
    return items
  }, [providers])

  const switchModel = useCallback(
    (providerName: string, modelId: string) => {
      useModelProvider.getState().selectModelProvider(providerName, modelId)
      useCoworkSessions.getState().setModel(ensureCurrentSession(), {
        provider: providerName,
        id: modelId,
      })
      usePrompt.getState().setPrompt('')
      toast.success(t('common:cmdModelSwitched', { name: modelId }))
    },
    [t]
  )

  // Build the current menu: model picker when the text is `/models[ filter]`,
  // otherwise installed skills and built-in commands filtered by `/token`.
  const menuItems: MenuItem[] = useMemo(() => {
    const inModelMode = prompt === '/models' || prompt.startsWith('/models ')
    if (inModelMode) {
      const filter = prompt.slice('/models'.length).trim().toLowerCase()
      return allModels
        .filter((m) => `${m.id} ${m.label}`.toLowerCase().includes(filter))
        .slice(0, 50)
        .map((m) => ({
          key: `${m.providerName}/${m.id}`,
          label: m.label,
          description: m.providerTitle,
          kind: 'model' as const,
          onSelect: () => switchModel(m.providerName, m.id),
        }))
    }
    if (prompt.startsWith('/') && !prompt.includes(' ')) {
      const rawQuery = prompt.slice(1)
      const explicit = rawQuery.startsWith('skill:')
      const skillQuery = explicit ? rawQuery.slice('skill:'.length) : rawQuery
      const skills = filterSkillCommands(skillCommands, skillQuery)
        .slice(0, 50)
        .map((skill) => ({
          key: `skill:${skill.name}`,
          label: `/${explicit ? 'skill:' : ''}${skill.name}`,
          description: skill.description,
          kind: 'skill' as const,
          onSelect: () =>
            usePrompt
              .getState()
              .setPrompt(`/${explicit ? 'skill:' : ''}${skill.name} `),
        }))
      const commands = explicit
        ? []
        : SLASH_COMMANDS.filter((c) => c.name.slice(1).startsWith(rawQuery)).map(
            (c) => ({
              key: c.name,
              label: c.name,
              description: t(c.descKey),
              kind: 'command' as const,
              onSelect: () => {
                if (c.mode === 'args') {
                  usePrompt.getState().setPrompt(`${c.name} `)
                } else {
                  usePrompt.getState().setPrompt('')
                  handleSubmit(c.name)
                }
              },
            })
          )
      return [...skills, ...commands]
    }
    return []
    // handleSubmit is recreated every render but only reads refs/stores.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prompt, allModels, skillCommands, switchModel, t])

  // Reset the highlighted row whenever the menu contents change.
  useEffect(() => setMenuIndex(0), [prompt])

  // Capture-phase keydown so arrows/Enter/Esc drive the menu BEFORE ChatInput's
  // textarea sees them (no ChatInput changes needed).
  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    if (menuItems.length === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      e.stopPropagation()
      setMenuIndex((i) => Math.min(i + 1, menuItems.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      e.stopPropagation()
      setMenuIndex((i) => Math.max(i - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      e.stopPropagation()
      menuItems[Math.min(menuIndex, menuItems.length - 1)]?.onSelect()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      usePrompt.getState().setPrompt('')
    }
  }

  /**
   * Take the last turn again. Rewinding to the question and resuming is the
   * whole operation — an agent turn is a chain of tool calls, so regenerating
   * means discarding that chain, not re-sending the question after it.
   */
  const handleRegenerate = useCallback(() => {
    if (running || !session?.id) return
    useCoworkSessions.getState().rewindToLastUser(session.id)
    void runUserRequest(null)
  }, [running, session?.id, runUserRequest])

  const handleIncreaseContext = useCallback(async () => {
    if (running || contextRecovery.current.pending) return
    const providerName = useModelProvider.getState().selectedProvider
    contextRecovery.current.pending = true
    try {
      await recoverCoworkContext(serviceHub.models(), () => {
        if (contextRecovery.current.mounted) void runUserRequest(null)
      })
    } catch (error) {
      toast.error(t('common:modelControls.updateFailed'), {
        description: error instanceof Error ? error.message : String(error),
        action: {
          label: t('common:toast.openSettings'),
          onClick: () => void navigate({
            to: route.settings.providers,
            params: { providerName },
          }),
        },
      })
    } finally {
      contextRecovery.current.pending = false
    }
  }, [running, serviceHub, t, navigate, runUserRequest])
  /**
   * The transcript turn a rendered user message came from.
   *
   * Counted rather than parsed out of the message id: the ids are an internal
   * detail of `coworkTurnsToUIMessages`, and the two lists agree on the order
   * of the questions whatever those ids look like.
   */
  const questionTurnIndex = useCallback(
    (messageId: string): number => {
      const ordinal = uiMessages
        .filter((m) => m.role === 'user')
        .findIndex((m) => m.id === messageId)
      if (ordinal < 0) return -1
      let seen = 0
      for (let i = 0; i < displayedTurns.length; i++) {
        if (displayedTurns[i].role !== 'user') continue
        if (seen === ordinal) return i
        seen += 1
      }
      return -1
    },
    [uiMessages, displayedTurns]
  )

  /**
   * Edit a question and ask it again.
   *
   * The old question and everything it produced are dropped first: an agent
   * turn is a chain of tool calls against a workspace, so keeping the answers
   * to a question that was never asked would leave the model reading work it
   * cannot account for. Same reasoning as `handleRegenerate`, one message
   * further up.
   *
   * The files it touched are *not* rolled back -- there is no checkpoint on this
   * surface -- so this re-asks, it does not undo.
   */
  const handleEditQuestion = useCallback(
    (messageId: string, newText: string) => {
      // The rendered text carries the [ATTACHED_FILES] chips block; the
      // question itself is what precedes it.
      const text = extractFilesFromPrompt(newText).cleanPrompt
      if (running || !session?.id || !text.trim()) return
      const index = questionTurnIndex(messageId)
      if (index < 0) return
      // The attachments stay with the question: a re-ask without them would
      // silently ask something else.
      const { media, files } = displayedTurns[index]
      useCoworkSessions.getState().dropFromTurn(session.id, index)
      void runUserRequest(text, { media, files })
    },
    [running, session?.id, questionTurnIndex, displayedTurns, runUserRequest]
  )

  /** Ask a question again unchanged, from a point partway up the transcript. */
  const handleRetryQuestion = useCallback(
    (messageId: string, text: string) => {
      handleEditQuestion(messageId, text)
    },
    [handleEditQuestion]
  )

  const handleDeleteQuestion = useCallback(
    (messageId: string) => {
      if (running || !session?.id) return
      const index = questionTurnIndex(messageId)
      if (index < 0) return
      useCoworkSessions.getState().dropFromTurn(session.id, index)
    },
    [running, session?.id, questionTurnIndex]
  )


  const handleStop = useCallback(() => {
    // Aborting the JS run only discards the pending tool result; a running or
    // backgrounded shell keeps executing until this kills the session's shells.
    if (session?.id) {
      abortRun(session.id)
      void cancelAgentThreadBash(session.id)
    }
  }, [session?.id])

  // With reduced motion the ask card only fades: no rise, no height fold.
  const reduceMotion = useReducedMotion()

  const respondAsk = useCallback(
    (requestId: string, answers: AskAnswer[] | null) => {
      if (session?.id) answerAsk(session.id, requestId, answers)
    },
    [session?.id]
  )

  // A run outlives this component, so unmounting must not stop it.
  useEffect(() => () => useCoworkRun.getState().clearPendingPreview(), [])

  // The artifacts library selects a session, parks the path here and navigates.
  // Consumed once, so returning to Cowork later does not reopen it.
  const pendingPreview = useCoworkRun((s) => s.pendingPreview)
  useEffect(() => {
    if (!pendingPreview || !session?.id) return
    if (pendingPreview.sessionId !== session.id) return
    setRail({ kind: 'preview', path: pendingPreview.path })
    useCoworkRun.getState().clearPendingPreview()
  }, [pendingPreview, session?.id])

  // A match landing while no run is up starts one: the queued ping is drained
  // at the top of that run's first step, exactly as a mid-run one would be.
  // Re-checked whenever the run state flips, since a ping arriving in the gap
  // between a run ending and this render sees a stale `running`.
  useEffect(() => {
    const sid = session?.id
    if (!sid) return
    const lane = sessionMonitorLane(sid)
    const deliver = () => {
      if (running || !lane.hasQueued()) return
      void runRequestRef.current(null)
    }
    lane.onPing = deliver
    deliver()
    return () => {
      if (lane.onPing === deliver) lane.onPing = null
    }
  }, [session?.id, running])

  // Reconcile the rail against Rust's authoritative active set when no run is
  // up (mount, and each run end): a one-shot monitor that matched but whose
  // terminal update never reached the rail would otherwise spin forever. A live
  // run is left alone -- it delivers through the channel.
  useEffect(() => {
    const sid = session?.id
    if (!sid || running) return
    let cancelled = false
    void activeAgentMonitorIds(sid).then((ids) => {
      if (cancelled || ids === null) return
      useCoworkRun.getState().reconcileMonitors(sid, ids)
    })
    return () => {
      cancelled = true
    }
  }, [session?.id, running])

  // Nothing to show once the session changes: both panels describe the session
  // they were opened from.
  useEffect(() => setRail(null), [session?.id])

  // The model sheet floats over the page; only docked rails narrow the column.
  const dockedRail = rail !== null && rail.kind !== 'model'

  return (
    <div
      data-testid="cowork-surface"
      className="relative flex flex-col h-[calc(100dvh-(env(safe-area-inset-bottom)+env(safe-area-inset-top)))]"
    >
      <HeaderPage>
        <div className="flex items-center justify-between w-full pr-2">
          <ConversationHeaderTitle
            title={session?.title}
            project={session?.project}
          />
          <button
            type="button"
            aria-label={t(
              overviewOpen && !dockedRail
                ? 'common:overview.close'
                : 'common:overview.title'
            )}
            data-testid="overview-toggle"
            aria-pressed={overviewOpen && !dockedRail}
            onClick={() => {
              setOverviewRequested(true)
              if (!desktopOverview && !overviewRequested) {
                setRail(null)
                setOverviewOpen(true)
                return
              }
              if (dockedRail) {
                setRail(null)
                setOverviewOpen(true)
              } else setOverviewOpen((open) => !open)
            }}
            className={cn(
              'ml-auto flex size-8 shrink-0 items-center justify-center rounded-full bg-muted/70 text-muted-foreground transition-[margin,background-color,color] duration-250 ease-out motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              overviewOpen && !dockedRail && 'xl:mr-80'
            )}
          >
            <PanelRight className="size-4" />
          </button>
        </div>
      </HeaderPage>

      <div className="flex flex-1 h-full overflow-hidden">
        <div className="flex min-w-0 flex-1 flex-col h-full overflow-hidden">
          <CoworkSessionNotice session={session} />
          <div className="flex-1 relative">
            {displayedTurns.length === 0 ? (
              <CoworkEmptyState
                folder={folder}
                onPick={(text) => usePrompt.getState().setPrompt(text)}
              />
            ) : (
              <Conversation className="absolute inset-0 text-start">
                {/* pb-4: the scroll viewport ends where the composer begins,
                    so with no bottom padding the last row -- the live
                    "Working..." indicator -- rests flush against the input and
                    reads as tucked behind it. */}
                <ConversationContent column className="pb-4">
                  {uiMessages.map((message, i) => (
                    <Fragment key={message.id}>
                      <MessageItem
                        message={message}
                        isFirstMessage={i === 0}
                        isLastMessage={i === uiMessages.length - 1}
                        status={viewingRun ? 'streaming' : 'ready'}
                        // A read-only session takes no new turn and no edit:
                        // persistence refuses its writes, so any change would
                        // look saved and vanish on restart.
                        onRegenerate={sessionUnavailable ? undefined : handleRegenerate}
                        // Questions only. Editing the agent's own answer would
                        // put words in its mouth that its tool calls do not
                        // support, and deleting one alone would strand the
                        // results of the calls it made.
                        onEdit={
                          message.role === 'user' && !sessionUnavailable
                            ? handleEditQuestion
                            : undefined
                        }
                        onRetry={
                          message.role === 'user' && !sessionUnavailable
                            ? handleRetryQuestion
                            : undefined
                        }
                        // A system note (a subagent finishing) splits one agent
                        // turn into two assistant messages; the first is not
                        // an answer, so it gets no timestamp or actions row.
                        hideActions={uiMessages[i + 1]?.role === 'system'}
                        onDelete={
                          message.role === 'user' && !sessionUnavailable
                            ? handleDeleteQuestion
                            : undefined
                        }
                        reasoningContainerRef={reasoningContainerRef}
                        isReasoningAtBottom={isReasoningAtBottom}
                        onReasoningScroll={handleReasoningScroll}
                        onReasoningScrollToBottom={forceScrollReasoningToBottom}
                        highlightedPrefix={
                          message.role === 'user'
                            ? skillCommandPrefix(
                                message.parts
                                  .filter(
                                    (part): part is { type: 'text'; text: string } =>
                                      part.type === 'text'
                                  )
                                  .map((part) => part.text)
                                  .join('\n'),
                                skillCommands
                              )
                            : null
                        }
                      />
                      {/* Derived from the message's own write parts, so nothing
                        shared with the chat surface needs to know artifacts
                        exist. Held back for the whole live tail: a card mid-run
                        announces a deliverable the agent may yet rewrite, and it
                        pushes the live tail around. */}
                      {i < liveStartIdx &&
                        artifactsFromParts(message.parts).map((artifact) => (
                          <CoworkArtifactCard
                            key={artifact.path}
                            artifact={artifact}
                            roots={[folder, workspacePath]}
                            onPreview={showPreview}
                            className="my-3"
                          />
                        ))}
                    </Fragment>
                  ))}
                  {viewingRun && (
                    // Row wrapper as in the chat route: the transcript is a
                    // column flex, which stretches the indicator's own
                    // `inline-flex` box across the whole column.
                    <div className="flex flex-row items-center gap-2">
                      {parked ? (
                        <CoworkParkedNotice watching={watchingCount} />
                      ) : (
                        <PromptProgress
                          hideIdle={!awaitingModel}
                          stateKey={session?.id}
                        />
                      )}
                    </div>
                  )}
                  {stoppedBy === 'steps' && (
                    <CoworkBudgetNotice
                      kind="steps"
                      max={MAX_AGENT_STEPS}
                      onContinue={() => void handleSubmit('Continue.')}
                    />
                  )}
                  {stoppedBy === 'aborted' && (
                    <CoworkRunNotice kind="stopped" />
                  )}
                  {stoppedBy === 'error' && (
                    <CoworkRunNotice
                      kind="error"
                      message={runError}
                      onRetry={() => void runUserRequest(null)}
                      onIncreaseContext={
                        overflowModel?.settings?.ctx_len &&
                        (!overflowContext || overflowContext.next !== undefined)
                          ? () => void handleIncreaseContext()
                          : undefined
                      }
                    />
                  )}
                  {stoppedBy === 'tokens' && (
                    <CoworkBudgetNotice
                      kind="tokens"
                      onCompact={() => void handleCompact()}
                      // A new conversation starts on the home composer; creating a
                      // session here would leave the URL on the old one.
                      onNewSession={() => void navigate({ to: route.home })}
                    />
                  )}
                </ConversationContent>
                <ConversationScrollButton />
              </Conversation>
            )}
          </div>

          {/* pb-only: the scroll area runs right up to the composer. A
              read-only session has no composer: it cannot take a new turn. */}
          {!sessionUnavailable && (
          <div className="pb-4 shrink-0">
            <ConversationColumn reserveScrollGutter>
              {/* The card rises in when a question arrives and folds away once
                  answered, so the chat box glides instead of jumping. A card
                  already pending when the view mounts just appears. */}
              <AnimatePresence initial={false}>
                {ask && typeof ask.request !== 'string' && (
                  <motion.div
                    // A fresh card per request, so a new ask never renders a
                    // frame with the previous one's page or picks.
                    key={ask.requestId}
                    className="overflow-hidden px-1"
                    initial={
                      reduceMotion ? { opacity: 0 } : { opacity: 0, y: 8 }
                    }
                    animate={{ opacity: 1, y: 0, height: 'auto' }}
                    exit={
                      reduceMotion ? { opacity: 0 } : { opacity: 0, height: 0 }
                    }
                    transition={{ duration: 0.2, ease: 'easeOut' }}
                  >
                    <div className="pb-2">
                      <CoworkAskCard
                        requestId={ask.requestId}
                        request={ask.request}
                        onRespond={respondAsk}
                      />
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
              <div className="relative" onKeyDownCapture={onMenuKeyDown}>
                {menuItems.length > 0 && (
                  <div className="absolute left-0 right-0 bottom-full mb-2 z-10 max-h-64 overflow-y-auto rounded-md border bg-popover shadow-md">
                    {menuItems.map((item, i) => (
                      <button
                        key={item.key}
                        type="button"
                        ref={
                          i === menuIndex
                            ? (el) => el?.scrollIntoView({ block: 'nearest' })
                            : undefined
                        }
                        onClick={item.onSelect}
                        onMouseEnter={() => setMenuIndex(i)}
                        className={cn(
                          'flex w-full items-center gap-3 px-3 py-2 text-left text-sm',
                          i === menuIndex ? 'bg-accent' : 'hover:bg-accent'
                        )}
                      >
                        <span
                          className="flex size-6 shrink-0 items-center justify-center text-muted-foreground"
                          aria-hidden="true"
                        >
                          {item.kind === 'skill' ? <Sparkles className="size-4" strokeWidth={1.8} /> : null}
                          {item.kind === 'command' ? <Command className="size-4" strokeWidth={1.8} /> : null}
                          {item.kind === 'model' ? <Bot className="size-4" strokeWidth={1.8} /> : null}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-2">
                            <span className="font-mono font-medium">{item.label}</span>
                            <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                              {t(`common:coworkSlash.kind.${item.kind}`)}
                            </span>
                          </span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {item.description}
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                <ChatInput
                  showSpeedToken={false}
                  model={session?.model}
                  onModelChange={(model) =>
                    useCoworkSessions
                      .getState()
                      .setModel(ensureCurrentSession(), model)
                  }
                  initialMessage={true}
                  scopeKey={session?.id}
                  ownsToolSet={false}
                  supportsAssistants={false}
                  highlightedPrefix={skillCommandPrefix(prompt, skillCommands)}
                  onSubmit={handleSubmit}
                  onQueued={deliverQueuedRun}
                  onStop={handleStop}
                  chatStatus={running ? 'streaming' : 'ready'}
                  tokenSource={tokenSource}
                  surfaceControls={
                    <>
                      <CoworkPlanToggle
                        planMode={planMode}
                        onChange={(next) => {
                          if (session?.id)
                            useCoworkSessions
                              .getState()
                              .setPlanMode(session.id, next)
                        }}
                      />
                      <CoworkWorkspacePill
                        folder={folder}
                        gitBranch={gitBranch}
                        onAttach={() => void attachFolder()}
                        onDetach={detachFolder}
                      />
                      <CoworkSandboxChip />
                      <CoworkTodoChip
                        todos={session?.todos}
                        open={rail?.kind === 'todos'}
                        onToggle={() =>
                          setRail((r) =>
                            r?.kind === 'todos' ? null : { kind: 'todos' }
                          )
                        }
                      />
                      <CoworkTasksChip
                        subagents={subagents}
                        monitors={monitors}
                        open={rail?.kind === 'tasks'}
                        onToggle={() =>
                          setRail((r) =>
                            r?.kind === 'tasks' ? null : { kind: 'tasks' }
                          )
                        }
                      />
                      <CoworkChangesChip
                        files={fileDiffs}
                        open={rail?.kind === 'diff'}
                        onToggle={() =>
                          setRail((r) =>
                            r?.kind === 'diff' ? null : { kind: 'diff' }
                          )
                        }
                      />
                      <CoworkFilesChip
                        count={attachments.length + artifacts.length}
                        open={rail?.kind === 'files'}
                        onToggle={() =>
                          setRail((r) =>
                            r?.kind === 'files' ? null : { kind: 'files' }
                          )
                        }
                      />
                      <CoworkModelChip
                        model={localModel}
                        provider={modelProvider}
                        open={rail?.kind === 'model'}
                        onToggle={() =>
                          setRail((r) =>
                            r?.kind === 'model' ? null : { kind: 'model' }
                          )
                        }
                      />
                      <div className="ml-auto flex items-center">
                        <SkillSelector folder={folder} />
                      </div>
                    </>
                  }
                />
              </div>
            </ConversationColumn>
          </div>
          )}
        </div>

        <div
          className={cn(
            'hidden shrink-0 transition-[width] duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none xl:block',
            overviewOpen && !dockedRail ? 'w-80' : 'w-0'
          )}
          aria-hidden="true"
        />
        <AnimatePresence initial={false}>
        {rail?.kind === 'preview' && (
          <CoworkPreviewPanel
            roots={[folder, workspacePath]}
            path={rail.path}
            onClose={() => setRail(null)}
          />
        )}
        {rail?.kind === 'diff' && (
          <CoworkDiffPanel files={fileDiffs} onClose={() => setRail(null)} />
        )}
        {rail?.kind === 'files' && (
          <CoworkFilesPanel
            attachments={attachments}
            artifacts={artifacts}
            onPreview={showPreview}
            onClose={() => setRail(null)}
          />
        )}
        {rail?.kind === 'todos' && (
          <CoworkTodoPanel
            todos={session?.todos}
            onClose={() => setRail(null)}
          />
        )}
        {rail?.kind === 'tasks' && (
          <CoworkTasksPanel
            subagents={subagents}
            monitors={monitors}
            onClose={() => setRail(null)}
          />
        )}
        </AnimatePresence>
        {/* Always mounted so Radix can play the close animation; the sheet
            overlays the page, so it is not a docked rail. */}
        {localModel && modelProvider && (
          <ModelSettingSheet
            model={localModel}
            provider={modelProvider}
            open={rail?.kind === 'model'}
            onOpenChange={(open) =>
              setRail((r) => (!open && r?.kind === 'model' ? null : r))
            }
          />
        )}
      </div>
      <AnimatePresence initial={false}>
        {overviewOpen && !dockedRail && (desktopOverview || overviewRequested) && (
          <CoworkOverviewPanel
            todos={session?.todos}
            attachments={attachments}
            artifacts={artifacts}
            files={fileDiffs}
            subagents={subagents}
            monitorCount={monitors.length}
            onPreview={showPreview}
            onChanges={() => {
              setOverviewOpen(false)
              setRail({ kind: 'diff' })
            }}
            onAgents={() => {
              setOverviewOpen(false)
              setRail({ kind: 'tasks' })
            }}
            onClose={() => setOverviewOpen(false)}
          />
        )}
      </AnimatePresence>
    </div>
  )
}
