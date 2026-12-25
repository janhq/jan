import { notifyRun } from '@/lib/runNotifications'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import {
  createFileRoute,
  redirect,
  useParams,
  useRouter,
  useSearch,
} from '@tanstack/react-router'

import HeaderPage from '@/containers/HeaderPage'
import { ConversationHeaderTitle } from '@/containers/ConversationHeaderTitle'
import { ConversationColumn } from '@/components/ai-elements/conversation-column'
import { useThreads } from '@/hooks/useThreads'
import ChatInput from '@/containers/ChatInput'
import { useShallow } from 'zustand/react/shallow'
import { MessageItem } from '@/containers/MessageItem'

import { useMessages } from '@/hooks/useMessages'
import { useMessageErrors } from '@/stores/message-errors'
import { buildLoadDiagnosticsReport } from '@/lib/loadDiagnosticsReport'
import { getServiceHub, useServiceHub } from '@/hooks/useServiceHub'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import GlobalError from '@/containers/GlobalError'
import { shouldRedirectThreadToCowork } from '@/lib/threadRouteGuard'
import {
  ThreadClassificationUnavailableError,
  resolveThreadForRoute,
} from '@/lib/threadRouteClassification'
import { useTools } from '@/hooks/useTools'
import { useAppState } from '@/hooks/useAppState'
import { SESSION_STORAGE_PREFIX, TEMPORARY_CHAT_ID } from '@/constants/chat'
import { useChat } from '@/hooks/use-chat'
import { useModelProvider } from '@/hooks/useModelProvider'
import { engineSlotsIdle } from '@janhq/tauri-plugin-llamacpp-api'
import { useInterfaceSettings } from '@/hooks/useInterfaceSettings'
import {
  deriveToolOutputCap,
  estimateConversationTokens,
} from '@/lib/context-manager'
import { renderInstructions } from '@/lib/instructionTemplate'
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from '@/components/ai-elements/conversation'
import { generateId } from 'ai'
import type { Chat, UIMessage } from '@ai-sdk/react'
import { useChatSessions } from '@/stores/chat-session-store'
import {
  convertThreadMessagesToUIMessages,
  extractContentPartsFromUIMessage,
  toolErrorsOf,
  uiMessageHasMeaningfulContent,
  threadMessageIsEmpty,
} from '@/lib/messages'
import { newUserThreadContent } from '@/lib/completion'
import {
  settleStoppedToolCalls,
  untilAborted,
  type ToolRunResult,
} from '@/lib/stopped-tool-calls'
import {
  computeActivePath,
  backfillParentIds,
  makeSibling,
  withActiveChild,
  getParentId,
  getSiblings,
  getVersionInfo,
  hasBranching,
  repairDetachedAssistants,
  planContinuation,
} from '@/lib/message-branching'
import {
  ThreadMessage,
  MessageStatus,
  ChatCompletionRole,
} from '@janhq/core'
import {
  createImageAttachment,
  createAudioAttachment,
  createVideoAttachment,
} from '@/types/attachment'
import {
  useChatAttachments,
  NEW_THREAD_ATTACHMENT_KEY,
} from '@/hooks/useChatAttachments'
import {
  applyIngestionChoices,
  needsIngestionChoice,
  processAttachmentsForSend,
  promptIngestionChoices,
  resolveAutoInlineBudget,
} from '@/lib/attachmentProcessing'
import { usePrompt } from '@/hooks/usePrompt'
import { useAttachments } from '@/hooks/useAttachments'
import { PromptProgress } from '@/components/PromptProgress'
import { useToolAvailable } from '@/hooks/useToolAvailable'
import { useChatShell } from '@/hooks/useChatShell'
import {
  OUT_OF_CONTEXT_SIZE,
  isContextOverflowMessage,
  isLocalContextOverflowMessage,
  parseContextOverflow,
} from '@/utils/error'
import { useTranslation, i18n } from '@/i18n/react-i18next-compat'
import {
  isContextLimitStop,
  isEmptyReply,
  offersContextIncrease,
} from '@/lib/chatFinish'
import { Button } from '@/components/ui/button'
import { IconAlertCircle, IconRefresh, IconLoader2 } from '@tabler/icons-react'
import { consentConsume } from '@janhq/tauri-plugin-agent-tools-api'
import {
  useToolApprovalRequests,
  type ApprovalOptions,
} from '@/hooks/useToolApprovalRequests'
import { useToolCallRuntime } from '@/hooks/useToolCallRuntime'
import { webToolRoute, executeWebTool } from '@/lib/webSearchTool'
import { useWebSearchConfig } from '@/hooks/useWebSearchConfig'
import { CHAT_AGENT_TOOL_NAMES, executeAgentTool } from '@/lib/agentTools'
import {
  CHAT_FOLDER_TOOL_NAMES,
  chatFolderOf,
  chatToolNeedsApproval,
} from '@/lib/chatFolder'
import { useChatFolder } from '@/hooks/useChatFolder'
import { CoworkComposerMenu } from '@/containers/CoworkComposerMenu'
import { ContinueAsTaskDialog } from '@/containers/dialogs/ContinueAsTaskDialog'
import { continueChatAsTask } from '@/lib/coworkSync'
import { route } from '@/constants/routes'
import { CoworkWorkspacePill } from '@/containers/CoworkWorkspacePill'
import { getExtensionHost } from '@/lib/extensions/host'
import { extensionAuthorOf } from '@/lib/extensions/authorship'
import { ServiceKeys } from '@janhq/core'
import { Shimmer } from '@/components/ai-elements/shimmer'
import { mergeQueued, useMessageQueue } from '@/stores/message-queue-store'
import { isChatClosing } from '@/lib/chatClose'
import { continueWithQueued, followUpUnlessQueued } from '@/lib/queuedFollowUp'
import { generateThreadTitle } from '@/lib/thread-title-summarizer'
import { useAutoScroll } from '@/hooks/useAutoScroll'
import {
  getLocalPropsExtension,
  readCtxLen,
} from '@/lib/llamacppRouterProps'
import { normalizeAppError } from '@/utils/appError'

const CHAT_STATUS = {
  STREAMING: 'streaming',
  SUBMITTED: 'submitted',
} as const

const TITLE_REFRESH_EVERY_N_ASSISTANT_MESSAGES = 4

// What an explicit Stop aborts to end a thread's running tool call, by thread.
// Aborted by Stop, and by deleting the thread, where the call's result has
// nowhere to go; leaving the thread does not. Keyed by thread because the route
// component is reused across thread switches, so a Stop in one thread can never
// reach another's call, and the Stop button still works after coming back.
const toolStopControllers = new Map<string, AbortController>()

// What ends a thread's tool loop: aborted when the thread is stopped or deleted,
// it stops the loop between calls and the auto follow-up of the turn. Leaving
// the thread does not abort it: the turn keeps running in the retained chat
// session, as a reply without tools does, and is there when the user returns.
// Keyed by thread for the same reason as the Stop controllers; a ref on the component
// would be shared by every thread's loop and let one thread's Stop, or one
// thread's loop finishing, end another's.
const toolLoopControllers = new Map<string, AbortController>()
// The message each thread's running tool call belongs to, keyed by its Stop
// controller, so a Stop settles that turn even when the user has sent another
// one since or left and came back.
const toolLoopTurns = new WeakMap<AbortController, string>()
// Which tool loop of a thread is the latest. A loop that was replaced (an edit or
// a regenerate started a newer turn) must not, as it winds down, settle the
// runtime, drop the approvals or clear the busy flag the newer loop now owns.
const toolLoopGeneration = new Map<string, number>()
// The tool turn whose automatic follow-up the user's queued message took over,
// by thread: its loop sends the two together (continueWithQueued).
const claimedFollowUps = new Map<string, string>()

// What a handler that starts a generation leaves for the onFinish that ends it,
// by thread. A turn can finish in the background while another thread is open
// (#9311), and the route component is reused across thread switches, so with a
// component ref that onFinish would consume what was set up for the open thread:
// link its reply under the other thread's message, or delete a message of the
// other thread as the "stale partial" of a Continue.
//
// The message the next assistant reply hangs off (versioning).
const pendingAssistantParents = new Map<string, string>()
// The stopped assistant message a Continue replaces in place.
const continueReplaceIds = new Map<string, string>()
// The partial output of a reply that stopped at the context limit, for the
// "Increase Context Size" button to resume from.
const pendingContinuations = new Map<
  string,
  { message: UIMessage; content: { text: string; reasoning: string } }
>()
// The n_ctx the thread's local model launched with, read by isContextLimitStop.
const launchedCtxLens = new Map<string, number | undefined>()
// The thread's in-flight title summarization. Only that thread's own activity
// cancels it.
const titleAborts = new Map<string, AbortController>()

// The text and reasoning a reply generated so far: what a resume replays as
// the assistant prefill, so a thinking model keeps its reasoning. Its author
// rides along: the resumed reply replaces this one and keeps rendering
// without remote images if an extension wrote it.
const partialOf = (message: UIMessage) => {
  const collect = (type: 'text' | 'reasoning') =>
    message.parts
      .filter((p) => p.type === type)
      .map((p) => (p as { text: string }).text)
      .join('')
  return {
    text: collect('text'),
    reasoning: collect('reasoning'),
    extensionAuthor: extensionAuthorOf(message.metadata),
  }
}

const takeFrom = <V,>(map: Map<string, V>, threadId: string) => {
  const value = map.get(threadId)
  map.delete(threadId)
  return value
}
const setOrClear = (
  map: Map<string, string>,
  threadId: string,
  value: string | null
) => {
  if (value == null) map.delete(threadId)
  else map.set(threadId, value)
}
const abortTitle = (threadId: string) => {
  takeFrom(titleAborts, threadId)?.abort()
}
// A deleted thread's hand-offs go with its chat session. Every thread that sets
// one has a session: the route creates it while rendering the thread.
useChatSessions.subscribe((state) => {
  for (const threadId of titleAborts.keys()) {
    if (!state.sessions[threadId]) abortTitle(threadId)
  }
  for (const map of [
    pendingAssistantParents,
    continueReplaceIds,
    pendingContinuations,
    launchedCtxLens,
  ]) {
    for (const threadId of map.keys()) {
      if (!state.sessions[threadId]) map.delete(threadId)
    }
  }
})

// Approval promises started in onToolCall (so the popup appears immediately) and
// awaited by the onFinish execution loop, keyed by thread and then toolCallId.
// Executing stays in onFinish so the tool result lands on a completed assistant
// message and the AI SDK's auto-resubmit (sendAutomaticallyWhen) fires. A
// component ref would be shared by every thread (the route is reused across
// thread switches), so one thread finishing or being left would drop another
// thread's pending approvals and prompt the user again. The origin the call was
// asked under travels with it, so execution runs what was approved.
type PendingApproval = { approved: Promise<boolean>; origin: ToolOrigin }
const toolApprovalPromises = new Map<string, Map<string, PendingApproval>>()
const approvalsOf = (threadId: string) => {
  let approvals = toolApprovalPromises.get(threadId)
  if (!approvals) {
    approvals = new Map()
    toolApprovalPromises.set(threadId, approvals)
  }
  return approvals
}
const forgetApprovals = (threadId: string) => {
  toolApprovalPromises.delete(threadId)
}

// Recorded for a call that never ran because its chat was closed (the thread was
// deleted) rather than because the user refused or stopped it.
const CHAT_CLOSED_TOOL_ERROR =
  'Tool call cancelled: the chat was closed before it ran.'

// Recorded for a call to the built-in shell while the user has the shell switch
// off. The model reads it on its next turn, so it says why the call did not run
// and that calling it again cannot succeed.
const SHELL_DISABLED_TOOL_ERROR =
  'Shell is turned off: the user disabled it, so this command was not run. ' +
  'Do not call the shell again in this chat; use another approach or tell the user it is needed.'

// Recorded for a call to a file tool (read, write, ...) in a chat with no folder
// attached, e.g. one issued before the user detached it.
const NO_FOLDER_TOOL_ERROR =
  'No folder is attached to this chat, so this call was not run. ' +
  'Do not call the file tools again unless the user attaches a folder.'

// Recorded for a call to a built-in web tool while the user has web search off
// and no MCP server provides a tool of that name.
const WEB_DISABLED_TOOL_ERROR =
  'Web search is turned off: the user disabled it, so this call was not run. ' +
  'Do not call web_search or web_fetch again in this chat; answer from what you know or tell the user it is needed.'

// Rewrites a turn that is already stored with what its live copy holds now. A
// turn is stored before its tools run, so a call's outcome (result, error,
// stopped) only reaches storage when a later reply rewrites the turn; when no
// reply follows (Stop) it has to be written here, or the call reloads as
// "Running" after a restart.
function rewriteStoredTurn(
  threadId: string,
  message: UIMessage,
  stopped: boolean
) {
  const { getMessages, updateMessage } = useMessages.getState()
  const stored = getMessages(threadId).find((m) => m.id === message.id)
  if (!stored) return
  const toolErrors = toolErrorsOf(message)
  updateMessage({
    ...stored,
    content: extractContentPartsFromUIMessage(message),
    metadata: {
      ...stored.metadata,
      ...(stopped ? { stopped: true } : {}),
      ...(toolErrors ? { toolErrors } : {}),
    },
  })
}

// Once a thread has branches, link a new user turn into the active path so the
// assistant reply attaches to it. Legacy threads stay linear.
function linkToActivePath(
  threadId: string,
  message: ThreadMessage
): ThreadMessage {
  const branchedMessages = useMessages.getState().getMessages(threadId)
  if (!hasBranching(branchedMessages)) return message
  const activeRootId = (
    useThreads.getState().threads[threadId]?.metadata as
      | Record<string, unknown>
      | undefined
  )?.activeRootId as string | undefined
  const path = computeActivePath(branchedMessages, activeRootId)
  const parentId = path.length ? path[path.length - 1].id : null
  pendingAssistantParents.set(threadId, message.id)
  return {
    ...message,
    metadata: { ...(message.metadata ?? {}), parentId },
  }
}

// Sends queued text as a user turn, text only: attachments in the composer
// belong to the next message the user sends, not to one queued earlier. Works
// on the thread's own chat, so a thread running in the background is served
// as well as the open one. A message that steers a running turn is marked so
// the transport keeps that turn's model; only the chat's copy carries the
// mark, the stored message is an ordinary one.
function sendQueuedTurn(
  threadId: string,
  chat: Chat<UIMessage>,
  text: string,
  { steer = false }: { steer?: boolean } = {}
) {
  const messageId = generateId()
  const userMessage = linkToActivePath(
    threadId,
    newUserThreadContent(threadId, text, [], messageId)
  )
  useMessages.getState().addMessage(userMessage)
  void chat.sendMessage({
    parts: [{ type: 'text', text }],
    id: messageId,
    metadata: steer
      ? { ...(userMessage.metadata ?? {}), steer: true }
      : userMessage.metadata,
  })
}

// Sends everything queued for the thread as one user turn once nothing is
// running there. Checked and taken in one synchronous step, so a refused
// delivery keeps the queue and two callers cannot both send it. Not while
// the window closes: the close guard would swallow the send, and the message
// would be gone from the queue without having been sent.
function deliverQueued(threadId: string): boolean {
  const queue = useMessageQueue.getState()
  if (queue.held[threadId] || queue.getQueue(threadId).length === 0) {
    return false
  }
  if (isChatClosing()) return false
  const chat = useChatSessions.getState().sessions[threadId]?.chat
  if (!chat || chat.status !== 'ready') return false
  // Busy covers the tool loop, which runs after the stream has ended and
  // status is already 'ready'; a typed message never answers an approval.
  if (useAppState.getState().busyThreads[threadId]) return false
  const approvals = useToolApprovalRequests.getState().pending
  if (Object.values(approvals).some((a) => a.threadId === threadId)) {
    return false
  }
  const batch = queue.drain(threadId)
  if (batch.length === 0) return false
  sendQueuedTurn(threadId, chat, mergeQueued(batch))
  return true
}

// Recorded for an approved call whose tool came to be served by someone else
// (an extension loaded or unloaded) while it waited: the grant was for the other.
const ORIGIN_CHANGED_TOOL_ERROR =
  'Tool call refused: the tool changed while it was waiting for approval.'

// Who serves a call and under which server, so an approval prompt can offer
// to trust the whole server. Resolved once when the call arrives and carried
// to the approval, the running timer and execution, so a grant keyed as MCP
// never runs a contributed tool of the same name. A name both claim is the
// extension's.
type ToolOrigin = ReturnType<typeof toolOriginOf>
function toolOriginOf(toolName: string) {
  const extensionTool = extensionToolOf(toolName)
  if (extensionTool) {
    return {
      origin: 'extension' as const,
      server: extensionTool.server,
      extensionTool,
      mcpGeneration: undefined,
    }
  }
  const mcpTool = useAppState
    .getState()
    .tools.find((tool) => tool.name === toolName)
  return {
    origin: 'mcp' as const,
    server: mcpTool?.server,
    extensionTool: undefined,
    // The connection that listed the tool. The call carries it, so a server
    // restarted between the call arriving and it running refuses it rather
    // than the new process running a call it never offered.
    mcpGeneration: mcpTool?.generation,
  }
}

// The contributed tool a call names, by its wire name. Read per call, so a
// tool whose extension stopped since the model was offered it is not found.
function extensionToolOf(toolName: string) {
  return useAppState
    .getState()
    .extensionTools.find((tool) => tool.wireName === toolName)
}

// The model a thread's turn runs on. A turn can finish in the background while
// another thread is open, and the global selection follows the open thread.
function turnModelOf(threadId: string) {
  return (
    useChatSessions
      .getState()
      .sessions[threadId]?.transport.getTurnModelSelection() ??
    useModelProvider.getState()
  )
}

// How a call to a built-in chat agent tool name is served. The shell switch and
// the attached folder are enforced where the command would run, not only where
// the tool is offered: a call can still arrive from replayed history or from a
// turn in flight when they change. Such a call is refused outright, before any
// approval prompt, because a prompt for a tool the user turned off could save a
// permission for it. When the built-in is not offered, an MCP tool of the same
// name is the user's own: it is served as an MCP tool and prompts like any
// other.
function chatAgentRoute(
  toolName: string,
  threadId: string
): 'builtin' | 'disabled' | 'other' {
  let offered: boolean
  if (CHAT_FOLDER_TOOL_NAMES.has(toolName)) {
    offered = chatFolderOf(threadId) !== null
  } else if (CHAT_AGENT_TOOL_NAMES.has(toolName)) {
    offered = useChatShell.getState().shellEnabled
  } else {
    return 'other'
  }
  if (offered) return 'builtin'
  return useAppState.getState().mcpToolNames.has(toolName) ? 'other' : 'disabled'
}

function disabledChatAgentToolError(
  toolName: string,
  threadId: string
): string | null {
  if (chatAgentRoute(toolName, threadId) !== 'disabled') return null
  return CHAT_FOLDER_TOOL_NAMES.has(toolName)
    ? NO_FOLDER_TOOL_ERROR
    : SHELL_DISABLED_TOOL_ERROR
}

// How a call to a built-in web tool name is served. Same contract as the shell:
// while web search is on the built-in is what was offered, so it serves the
// call; while it is off nothing is offered, so an MCP tool of the same name is
// the user's own and is served as an MCP tool (it prompts like any other); with
// no such MCP tool the call is refused instead of reaching the search provider
// the user switched off.
function webRoute(toolName: string): 'builtin' | 'disabled' | 'other' {
  return webToolRoute(
    toolName,
    useWebSearchConfig.getState().webSearchEnabled,
    useAppState.getState().mcpToolNames
  )
}

// Internal tools never prompt: RAG and the native web tools are Jan's own, and
// the built-in tools are gated in Rust (execute_tool refuses anything needing
// approval), so only workspace-confined calls ever reach here. Two exceptions
// ask. The web tools on a turn an extension's provider serves: there the model
// is the extension's, and a free `web_fetch` would reach any host its network
// grants leave out. And with a folder attached, every call that can change it
// (write, edit, shell): the folder is the user's own files, not a scratch space.
function isAutoAllowedTool(toolName: string, threadId: string): boolean {
  return (
    useAppState.getState().ragToolNames.has(toolName) ||
    (webRoute(toolName) === 'builtin' && !turnOnExtensionProvider(threadId)) ||
    (chatAgentRoute(toolName, threadId) === 'builtin' &&
      !chatToolNeedsApproval(toolName, threadId))
  )
}

// Asked for on its own, with neither "allow all MCP" nor a saved grant covering
// it: every call the model an extension serves makes, and a built-in call that
// changes the attached folder (no "allow always" for writing the user's files).
// Rust refuses such a built-in call unless this one call was approved.
function approvalOptions(
  threadId: string,
  toolName: string,
  origin: ToolOrigin['origin']
): ApprovalOptions {
  if (chatAgentRoute(toolName, threadId) === 'builtin') {
    return { strict: true, origin: 'builtin' }
  }
  return turnOnExtensionProvider(threadId)
    ? { strict: true, origin }
    : { origin }
}

function turnOnExtensionProvider(threadId: string): boolean {
  const providerName = turnModelOf(threadId).selectedProvider
  return Boolean(
    useModelProvider.getState().getProviderByName(providerName)?.source
  )
}

// Persist the out-of-context error onto the latest user message so the banner
// survives thread switches, mirroring how LlamacppOomListener stamps oom/backend.
function stampContextErrorOnThread(
  threadId: string,
  message: string = OUT_OF_CONTEXT_SIZE
) {
  const messages = useMessages.getState().getMessages(threadId)
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== 'user') continue
    const meta = (m.metadata as Record<string, unknown> | undefined) ?? {}
    if (typeof meta.contextError === 'string') return
    useMessages.getState().updateMessage({
      ...m,
      metadata: { ...meta, contextError: message },
    })
    return
  }
}

type ThreadModel = {
  id: string
  provider: string
}

type SearchParams = {
  threadModel?: ThreadModel
}

/**
 * Route-local error screen. A classification failure (the conversation backend
 * never answered within the startup retry window) is recoverable: Retry re-runs
 * `beforeLoad` via router.invalidate(), so the deep link is not stranded on the
 * root GlobalError, which only offers a full reload. Any other error keeps the
 * root boundary's presentation.
 */
function ThreadRouteError({ error }: { error: Error }) {
  const router = useRouter()
  const { t } = useTranslation()
  if (error instanceof ThreadClassificationUnavailableError) {
    return (
      <div className="flex h-full w-full items-center justify-center p-5">
        <div className="max-w-md text-center">
          <IconAlertCircle className="mx-auto size-8 text-destructive" />
          <h2 className="mt-3 text-base font-semibold text-main-view-fg">
            {t('common:threadRoute.notReadyTitle')}
          </h2>
          <p className="mt-2 text-sm text-muted-foreground">
            {t('common:threadRoute.notReadyDescription')}
          </p>
          <Button
            variant="outline"
            size="sm"
            className="mt-4"
            onClick={() => void router.invalidate()}
          >
            <IconRefresh className="size-4 mr-2" />
            {t('common:threadRoute.retry')}
          </Button>
        </div>
      </div>
    )
  }
  return <GlobalError error={error} />
}

// as route.threadsDetail
export const Route = createFileRoute('/threads/$threadId')({
  // A Cowork conversation runs on the Cowork runner and its transcript has a
  // sidecar authority: mounting the writable chat view over it would fork the
  // transcript into messages.jsonl. Decide before the chat view mounts.
  beforeLoad: async ({ params }) => {
    const { threadId } = params as { threadId: string }
    let thread: Thread | undefined = useThreads.getState().threads[threadId]
    // A deep link can load before the threads store hydrates, so a Cowork
    // thread would look like a chat. Look it up from the backend (bounded
    // retries, store re-read around every await; nothing fetched is written
    // back). An undecidable thread throws a typed error, rendered as Retry,
    // instead of mounting a writable chat. The temporary chat is never stored.
    if (!thread && threadId !== TEMPORARY_CHAT_ID) {
      thread = await resolveThreadForRoute<Thread>({
        threadId,
        readThread: () => useThreads.getState().threads[threadId],
        fetchThreads: () => getServiceHub().threads().fetchThreads(),
        isHydrated: () => useThreads.getState().threadsHydrated,
      })
    }
    if (
      shouldRedirectThreadToCowork(
        threadId,
        useCoworkSessions.getState().sessions,
        thread
      )
    ) {
      throw redirect({
        to: '/cowork/$sessionId',
        params: { sessionId: threadId },
        replace: true,
      })
    }
  },
  component: ThreadDetail,
  errorComponent: ThreadRouteError,
  validateSearch: (search: Record<string, unknown>): SearchParams => {
    return {
      threadModel: search.threadModel as ThreadModel | undefined,
    }
  },
})

function ThreadDetail() {
  const serviceHub = useServiceHub()
  const { threadId } = useParams({ from: Route.id })
  const search = useSearch({ from: Route.id })
  const searchThreadModel = search.threadModel
  const fontSize = useInterfaceSettings((state) => state.fontSize)
  const messageZoom = useInterfaceSettings((state) => state.messageZoom)
  const setCurrentThreadId = useThreads((state) => state.setCurrentThreadId)
  const setMessages = useMessages((state) => state.setMessages)
  const addMessage = useMessages((state) => state.addMessage)
  const updateMessage = useMessages((state) => state.updateMessage)
  const deleteMessage = useMessages((state) => state.deleteMessage)
  const currentThread = useRef<string | undefined>(undefined)

  useTools()
  const chatFolder = useChatFolder(threadId)
  const taskRouter = useRouter()
  const [continueAsTaskOpen, setContinueAsTaskOpen] = useState(false)
  const continueAsTask = useCallback(async () => {
    await continueChatAsTask(threadId)
    void taskRouter.navigate({
      to: route.coworkSession,
      params: { sessionId: threadId },
    } as never)
  }, [threadId, taskRouter])

  // Get attachments for this thread
  const attachmentsKey = threadId ?? NEW_THREAD_ATTACHMENT_KEY
  const getAttachments = useChatAttachments((state) => state.getAttachments)
  const clearAttachmentsForThread = useChatAttachments(
    (state) => state.clearAttachments
  )
  const setAttachmentsForThread = useChatAttachments(
    (state) => state.setAttachments
  )

  // Session data for tool call tracking
  const getSessionData = useChatSessions((state) => state.getSessionData)
  const sessionData = getSessionData(threadId)

  // The thread on screen. onFinish is a closure of the render that created its
  // chat, so this is how a turn finishing in the background tells it is not.
  const openThreadIdRef = useRef(threadId)
  openThreadIdRef.current = threadId

  // Check if we should follow up with tool calls (respects abort signal).
  // A message queued while the tools ran takes the follow-up over, so the
  // model reads it before its next step rather than after the whole turn.
  const followUpMessage = useCallback(
    ({ messages }: { messages: UIMessage[] }) => {
      const controller = toolLoopControllers.get(threadId)
      return followUpUnlessQueued(
        messages,
        !controller || controller.signal.aborted,
        (messageId) => {
          // Only for the turn the running loop executes: after a version
          // switch the chat can end on another turn's completed calls.
          const stop = toolStopControllers.get(threadId)
          if (!stop || toolLoopTurns.get(stop) !== messageId) return false
          const queue = useMessageQueue.getState()
          if (queue.held[threadId] || queue.getQueue(threadId).length === 0) {
            return false
          }
          claimedFollowUps.set(threadId, messageId)
          return true
        }
      )
    },
    [threadId]
  )

  // Subscribe directly to the thread data to ensure updates when model changes
  const thread = useThreads(useShallow((state) => state.threads[threadId]))

  // Get model and provider for useChat
  const selectedModel = useModelProvider((state) => state.selectedModel)
  const selectedProvider = useModelProvider((state) => state.selectedProvider)
  const getProviderByName = useModelProvider((state) => state.getProviderByName)
  const threadRef = useRef(thread)
  const projectId = threadRef.current?.metadata?.project?.id

  // Get system message from thread's assistant instructions (if thread has an assigned assistant)
  // Only use assistant instructions if the thread was created with one (e.g., via a project)
  const threadAssistant = thread?.assistants?.[0]
  const systemMessage = threadAssistant?.instructions
    ? renderInstructions(threadAssistant.instructions)
    : undefined

  useEffect(() => {
    threadRef.current = thread
  }, [thread])

  // Holds the partial assistant message while the model reloads after a
  // context-limit hit, so the user sees it instead of a blank gap. Tagged with
  // its thread: the turn it resumes can finish while another thread is open, so
  // it is shown only in its own thread and cleared by that turn.
  const [pendingContinue, setPendingContinue] = useState<{
    threadId: string
    message: UIMessage
  } | null>(null)
  const pendingContinueMessage =
    pendingContinue && pendingContinue.threadId === threadId
      ? pendingContinue.message
      : null
  const clearPendingContinue = useCallback(
    (ofThread: string) =>
      setPendingContinue((prev) => (prev?.threadId === ofThread ? null : prev)),
    []
  )
  const [contextLimitError, setContextLimitError] = useState<Error | null>(null)
  // Per-thread so the shimmer survives navigating away and back while the
  // embedding run is still in flight.
  const processingEmbeddings = useAppState(
    (s) => !!s.embeddingThreads[threadId]
  )
  const { t } = useTranslation()

  // llama-server's overflow string is raw English; localize it, interpolating
  // the parsed request/context token counts when available. Any other wording
  // is a provider's own error (Anthropic, OpenAI), which already says what to
  // cut, so it is shown as is rather than hidden behind the generic text.
  const contextBannerMessage = useMemo(() => {
    const raw = contextLimitError?.message
    if (!raw) return undefined
    const info = parseContextOverflow(raw)
    if (info)
      return t('model-errors:contextOverflowDetail', {
        request: info.requestTokens.toLocaleString(),
        context: info.contextTokens.toLocaleString(),
      })
    if (!isLocalContextOverflowMessage(raw)) return raw
    return t('model-errors:contextOverflowGeneric')
  }, [contextLimitError, t])

  // Refs so onFinish (captured in closure) always calls the latest callbacks
  const oomErrorRaw = useAppState((s) => s.oomError)
  const setOomError = useAppState((s) => s.setOomError)
  const backendErrorRaw = useAppState((s) => s.backendError)
  const setBackendError = useAppState((s) => s.setBackendError)

  // These signals come from the llamacpp router via global Tauri events.
  // Mask them when the active provider isn't llamacpp so a router crash
  // doesn't decorate chats running against MLX / OpenAI / Anthropic / etc.
  const isLlamacppActive = selectedProvider === 'llamacpp'
  const oomError = isLlamacppActive ? oomErrorRaw : undefined
  const backendError = isLlamacppActive ? backendErrorRaw : undefined

  const handleContextSizeIncreaseRef = useRef<(() => void) | null>(null)
  const setChatMessagesRef = useRef<
    ((updater: (prev: UIMessage[]) => UIMessage[]) => void) | null
  >(null)
  // The per-turn hand-offs to onFinish (pending parent, Continue target,
  // context-limit partial, launched n_ctx) are module maps keyed by thread; see
  // pendingAssistantParents.

  // Use the AI SDK chat hook
  const {
    messages: chatMessages,
    status,
    error,
    sendMessage,
    regenerate,
    setMessages: setChatMessages,
    stop,
    addToolOutput,
    updateRagToolsAvailability,
    setContinueFromContent,
  } = useChat({
    sessionId: threadId,
    sessionTitle: thread?.title,
    systemMessage,
    experimental_throttle: 50,
    onFinish: ({ message: finishedMessage, isAbort, isError }) => {
      // A stopped turn can end with a tool call that never got to run; settle
      // it before it is persisted so its card does not read "Running" forever.
      const message = isAbort
        ? settleStoppedToolCalls([finishedMessage])[0]
        : finishedMessage
      // The live copy too, for every aborted turn: one stopped before its tool
      // call had any input has nothing meaningful to persist below, but its
      // card still reads "Running". Only this turn's message: the setter is the
      // open thread's, and a background thread's turn can abort while another
      // thread is in front.
      if (isAbort) {
        setChatMessagesRef.current?.((prev) =>
          prev.map((m) =>
            m.id === finishedMessage.id ? settleStoppedToolCalls([m])[0] : m
          )
        )
      }
      const msgMeta = message.metadata as Record<string, unknown> | undefined
      const finishReason = msgMeta?.finishReason as string | undefined
      // Consume once per generation so a skipped persist (error/empty) can't
      // leak the replace target into a later, unrelated turn.
      const continueReplaceId = takeFrom(continueReplaceIds, threadId) ?? null

      // Context limit hit: send partial content as prefill so the model continues
      // from where it stopped. The stream wrapper injects it as the first text-delta
      // of the new message, so the user sees the partial text immediately.
      let hitContextLimit = false
      if (!isAbort && finishReason === 'length') {
        const providerState = turnModelOf(threadId)
        const isContextLimit = isContextLimitStop({
          provider: providerState.selectedProvider,
          usage: msgMeta?.usage as
            | { inputTokens?: number; outputTokens?: number }
            | undefined,
          ctxLen:
            providerState.selectedModel?.settings?.ctx_len?.controller_props
              ?.value,
          launchedCtxLen: launchedCtxLens.get(threadId),
        })

        hitContextLimit = isContextLimit
        if (isContextLimit) {
          // Stash the partial so the manual "Increase Context Size" button can
          // resume from here. Surface the standard banner with the manual
          // button - auto-increase was removed; the user explicitly opts in.
          const content = partialOf(message)
          if (content.text || content.reasoning) {
            pendingContinuations.set(threadId, { message, content })
          }
          // Stamped on the thread's own messages, so a thread that finished in
          // the background shows the banner when the user returns to it.
          stampContextErrorOnThread(threadId)
          if (openThreadIdRef.current === threadId) {
            setContextLimitError(new Error(OUT_OF_CONTEXT_SIZE))
          }
          // Falls through to store the partial as a stopped reply: returning
          // here dropped everything the model had generated.
        }
        // Any other length stop is the output-token cap: the partial is stored
        // as stopped so the "Continue" button can resume it.
      }

      const failed =
        isError ||
        hitContextLimit ||
        isEmptyReply({ message, isAbort, isError, finishReason })
      // A failed or stopped turn holds the queue until the user acts; only the
      // open thread sends what is queued (see deliverQueued).
      if (isAbort || failed) useMessageQueue.getState().hold(threadId)
      const queuedNext =
        !isAbort &&
        !failed &&
        openThreadIdRef.current === threadId &&
        !useMessageQueue.getState().held[threadId] &&
        useMessageQueue.getState().getQueue(threadId).length > 0
      if (finishReason !== 'tool-calls' && !queuedNext) {
        void notifyRun({
          kind: isAbort ? 'cancel' : failed ? 'error' : 'finish',
          threadId,
          eventId: finishedMessage.id,
        })
      }

      if (!isAbort && message.parts.length) clearPendingContinue(threadId)

      // Nothing would be persisted for an empty reply, so without this the
      // turn silently vanishes and the user cannot tell it failed. The error
      // goes on the user turn it answers (as the stream-error path does):
      // that message is persisted, and the errorEntries effect below copies
      // the error into its metadata.error, which hydration restores on reload.
      if (isEmptyReply({ message, isAbort, isError, finishReason })) {
        const userTurnId =
          takeFrom(pendingAssistantParents, threadId) ??
          resolveAssistantParent(undefined)
        if (userTurnId) {
          useMessageErrors
            .getState()
            .setError(userTurnId, i18n.t('model-errors:emptyReply'))
        }
      }

      // The turn ended before completion (user hit Stop, or the model hit its
      // output-token cap). Persist the partial marked `stopped` so the UI can
      // offer a "Continue" affordance, and stamp the live message so the button
      // appears without waiting for a reload.
      const isStoppedTurn = isAbort || finishReason === 'length'

      // Persist assistant message to backend (skip if aborted).
      // For continuations, message.parts already contains partial + new content
      // because the stream wrapper prepended the partial text as the first delta.
      if (
        message.role === 'assistant' &&
        uiMessageHasMeaningfulContent(message)
      ) {
        const contentParts = extractContentPartsFromUIMessage(message)
        const toolErrors = toolErrorsOf(message)
        const messageMetadata = {
          ...((message.metadata || {}) as Record<string, unknown>),
          ...(isStoppedTurn ? { stopped: true } : {}),
          ...(toolErrors ? { toolErrors } : {}),
        }

        if (isStoppedTurn) {
          setChatMessagesRef.current?.((prev) =>
            prev.map((m) =>
              m.id === message.id
                ? {
                    ...m,
                    metadata: {
                      ...(m.metadata as Record<string, unknown> | undefined),
                      stopped: true,
                    },
                  }
                : m
            )
          )
        }

        // A continuation resumes a stopped turn: the stale partial is deleted
        // below so the continued reply takes its place instead of forking a new
        // version. Inherit the partial's parent so the branch link holds.
        const continuation = planContinuation(
          useMessages.getState().getMessages(threadId),
          message.id,
          continueReplaceId,
          takeFrom(pendingAssistantParents, threadId) ?? null
        )

        let parentForAssistant = continuation.parentId

        // Never persist a detached assistant in a branched thread: if the
        // pending link was lost (e.g. a multi-step turn consumed the ref before
        // this reply finished), fall back to the user message this reply
        // answers. A null parentId would make computeActivePath treat the
        // assistant as a phantom root and drop it from the visible path.
        if (
          parentForAssistant == null &&
          hasBranching(useMessages.getState().getMessages(threadId))
        ) {
          parentForAssistant = resolveAssistantParent(undefined)
        }

        const assistantMessage: ThreadMessage = {
          type: 'text',
          role: ChatCompletionRole.Assistant,
          content: contentParts,
          id: message.id,
          object: 'thread.message',
          thread_id: threadId,
          status: MessageStatus.Ready,
          created_at: Date.now(),
          completed_at: Date.now(),
          metadata:
            parentForAssistant != null
              ? { ...messageMetadata, parentId: parentForAssistant }
              : messageMetadata,
        }

        const existingMessages = useMessages.getState().getMessages(threadId)
        const existingMessage = existingMessages.find(
          (m) => m.id === message.id
        )

        if (existingMessage) {
          // Preserve the existing branch link on re-runs of onFinish.
          const existingParent = getParentId(existingMessage)
          updateMessage(
            existingParent != null
              ? {
                  ...assistantMessage,
                  metadata: {
                    ...assistantMessage.metadata,
                    parentId: existingParent,
                  },
                }
              : assistantMessage
          )
        } else {
          addMessage(assistantMessage)
          // New generation becomes the active branch under its parent so
          // version navigation lands on the latest reply by default.
          if (parentForAssistant) {
            const parent = existingMessages.find(
              (m) => m.id === parentForAssistant
            )
            if (parent) updateMessage(withActiveChild(parent, assistantMessage.id))
          }
        }

        // Drop the stale partial so the resumed turn replaces it in place
        // rather than appearing as a separate version of the same reply.
        if (continuation.deletePartialId) {
          deleteMessage(threadId, continuation.deletePartialId)
          useMessageErrors.getState().clearError(continuation.deletePartialId)
        }

        for (const m of existingMessages) {
          const meta = m.metadata as Record<string, unknown> | undefined
          if (meta?.error) {
            const rest = { ...meta }
            delete rest.error
            updateMessage({ ...m, metadata: rest })
          }
          useMessageErrors.getState().clearError(m.id)
        }
      }

      // Stopped: none of this turn's tools will run. Left alone, their approval
      // prompts stay up, and a late "Allow" would run the tool and resume the
      // reply the user just stopped.
      if (isAbort) {
        forgetApprovals(threadId)
        sessionData.tools = []
        useToolApprovalRequests.getState().clearPendingForThread(threadId)
        return
      }

      // Execute tool calls here, after the assistant message has completed, so
      // each addToolOutput lands on a finished message and the SDK's
      // auto-resubmit (sendAutomaticallyWhen) fires. Approval is requested
      // earlier in onToolCall (popup appears without waiting for this callback);
      // we await that already-started promise here rather than prompting again.
      // A reply without tool calls has no loop. It must not register
      // controllers, settle the runtime or clear the busy flag, or it would take
      // them from an earlier turn whose call is still running.
      const hasTools = sessionData.tools.length > 0
      const callController = new AbortController()
      const signal = callController.signal
      const stopController = new AbortController()
      const stopSignal = stopController.signal
      const generation = hasTools
        ? (toolLoopGeneration.get(threadId) ?? 0) + 1
        : -1
      // The chat this loop's outcomes land in; a follow-up it sends goes there.
      const loopChat = useChatSessions.getState().sessions[threadId]?.chat
      if (hasTools) {
        toolLoopGeneration.set(threadId, generation)
        toolLoopControllers.set(threadId, callController)
        toolStopControllers.set(threadId, stopController)
        toolLoopTurns.set(stopController, message.id)
      }

      const ragToolNames = useAppState.getState().ragToolNames
      const mcpToolNames = useAppState.getState().mcpToolNames

      // Keep the thread marked busy while awaiting approval and executing tools,
      // since streaming has already ended and isSessionBusy's tools-array read isn't reactive.
      if (hasTools) {
        useAppState.getState().setThreadBusy(threadId, true)

        // Tools run one at a time below, so the rest are genuinely queued.
        useToolCallRuntime
          .getState()
          .enqueue(
            sessionData.tools.map((tc) => tc.toolCallId),
            threadId
          )
      }

      // Deleting the thread removes its chat session, and that ends the loop:
      // nothing may run, prompt, or call the model again for a thread that is
      // gone. Released approvals resolve as denied, so the loop is not left
      // waiting on a prompt nobody can see, and a call still running is ended
      // as by Stop, since its result has nowhere to go. Leaving the thread ends
      // nothing.
      let released = false
      const unwatchSession = hasTools
        ? useChatSessions.subscribe((state) => {
            if (released || state.sessions[threadId]) return
            released = true
            callController.abort()
            stopController.abort()
            forgetApprovals(threadId)
            useToolApprovalRequests.getState().clearPendingForThread(threadId)
          })
        : undefined
      // An explicit Stop, which settles the turn's calls itself (see
      // handleStop). Deleting the thread also aborts the Stop signal, to end the
      // running call, but the loop still records the calls it cuts short.
      const stoppedByUser = () => stopSignal.aborted && !released

      // The SDK applies each output in its own job queue, and decides on the
      // follow-up request in the job of the last one. The loop waits for them
      // before it lets go of the turn (busy, controllers): until then the
      // thread must not look idle, or what is queued would be sent ahead of
      // that follow-up, and the late output would land on the queued turn.
      const recorded: Array<void | PromiseLike<void>> = []
      const record = (output: Parameters<typeof addToolOutput>[0]) => {
        recorded.push(addToolOutput(output))
      }

      ;(async () => {
        // Record nothing before onFinish has returned: the SDK checks for the
        // follow-up right after it, and an output that is already in place
        // then (a refused call is recorded at once) would be followed up a
        // second time by the output's own check.
        await Promise.resolve()
        for (const toolCall of sessionData.tools) {
          if (stoppedByUser()) break
          // The thread was deleted before this call's turn came: it will not run.
          // Recorded as the chat closing, like a cut-short approval below, so
          // every call of the turn ends with an outcome.
          if (signal.aborted) {
            record({
              state: 'output-error',
              tool: toolCall.toolName,
              toolCallId: toolCall.toolCallId,
              errorText: CHAT_CLOSED_TOOL_ERROR,
            })
            useToolCallRuntime.getState().markSettled(toolCall.toolCallId)
            continue
          }

          try {
            const toolName = toolCall.toolName

            if (webRoute(toolName) === 'disabled') {
              record({
                state: 'output-error',
                tool: toolCall.toolName,
                toolCallId: toolCall.toolCallId,
                errorText: WEB_DISABLED_TOOL_ERROR,
              })
              continue
            }

            const disabledError = disabledChatAgentToolError(toolName, threadId)
            if (disabledError) {
              record({
                state: 'output-error',
                tool: toolCall.toolName,
                toolCallId: toolCall.toolCallId,
                errorText: disabledError,
              })
              continue
            }

            const pending = approvalsOf(threadId).get(toolCall.toolCallId)
            const origin = pending?.origin ?? toolOriginOf(toolName)
            const approved = isAutoAllowedTool(toolName, threadId)
              ? true
              : await (pending?.approved ??
                  useToolApprovalRequests
                    .getState()
                    .requestApproval(
                      toolCall.toolCallId,
                      toolName,
                      threadId,
                      origin.server,
                      approvalOptions(threadId, toolName, origin.origin)
                    ))
            approvalsOf(threadId).delete(toolCall.toolCallId)
            // Only an explicit Stop skips the result. Deleting the thread also
            // resolves a pending approval as denied, recorded below as the chat
            // closing rather than as the user's refusal.
            if (stoppedByUser()) break

            if (!approved) {
              record({
                state: 'output-error',
                tool: toolCall.toolName,
                toolCallId: toolCall.toolCallId,
                // Deleting the thread resolves a pending approval as denied; that
                // was not the user's decision.
                errorText: signal.aborted
                  ? CHAT_CLOSED_TOOL_ERROR
                  : 'Tool execution denied by user',
              })
              continue
            }

            // Re-resolved only to compare: running either tool now would act
            // on a grant given for the other.
            if (toolOriginOf(toolName).origin !== origin.origin) {
              record({
                state: 'output-error',
                tool: toolCall.toolName,
                toolCallId: toolCall.toolCallId,
                errorText: ORIGIN_CHANGED_TOOL_ERROR,
              })
              continue
            }

            // Timed from here, not from approval, so a long approval wait is
            // not reported as the tool being slow.
            useToolCallRuntime
              .getState()
              .markRunning(toolCall.toolCallId, origin.server)

            // A tool result is injected into conversation history verbatim, so a
            // page-sized one can exhaust the context on its own. This is the
            // budget the window this model actually has affords; it is narrowed
            // against the user's configured ceiling where the result is built.
            const ctxLen = turnModelOf(threadId).selectedModel?.settings
              ?.ctx_len?.controller_props?.value
            const maxOutputChars = deriveToolOutputCap(
              typeof ctxLen === 'number' ? ctxLen : undefined
            )

            // Raced against Stop: a call that never returns (a runaway shell,
            // a hung MCP server) must not hold the loop, and the thread, busy.
            const result = await untilAborted<ToolRunResult>(
              (async () => {
                const { extensionTool } = origin
                if (webRoute(toolName) === 'builtin') {
                  return await executeWebTool(toolName, toolCall.input, {
                    maxOutputChars,
                  })
                } else if (chatAgentRoute(toolName, threadId) === 'builtin') {
                  // Chat's shell runs with the sandbox network closed: the
                  // default `allowNetwork = false` is the contract here, not an
                  // accident.
                  const agentResult = await executeAgentTool(
                    toolName,
                    toolCall.input,
                    threadId,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    toolCall.toolCallId
                  )
                  // The diff is display-only, so it goes to the runtime store
                  // rather than into `result`: anything in `result` reaches the
                  // model, and a full diff there would duplicate the file it
                  // just wrote.
                  const { diff, ...rest } = agentResult
                  if (diff) {
                    useToolCallRuntime
                      .getState()
                      .recordDiff(toolCall.toolCallId, diff)
                  }
                  return rest
                } else if (ragToolNames.has(toolName)) {
                  return await serviceHub.rag().callTool({
                    toolName,
                    arguments: toolCall.input,
                    threadId,
                    projectId: projectId,
                    scope: projectId ? 'project' : 'thread',
                  })
                } else if (extensionTool) {
                  // Contributed tools always prompt (they are never in
                  // isAutoAllowedTool); Stop cancels the call in the
                  // extension's worker, not only here. The extension host
                  // runs it, so the approval is used up here, as Rust uses
                  // up the ones for the calls it runs.
                  await consentConsume(
                    threadId,
                    toolCall.toolCallId,
                    toolName,
                    origin.server,
                    'extension'
                  )
                  return await getExtensionHost().callTool(
                    extensionTool.extensionId,
                    extensionTool.name,
                    toolCall.input,
                    {
                      signal: stopSignal,
                      maxOutputChars,
                      generation: extensionTool.generation,
                    }
                  )
                } else if (mcpToolNames.has(toolName)) {
                  // Give the backend the budget scaled to the window; it narrows
                  // that against the user's configured ceiling. Cancellable, so
                  // Stop ends the call on the backend as well as in this loop.
                  const call = serviceHub.mcp().callToolWithCancellation({
                    toolName,
                    serverName: origin.server,
                    serverGeneration: origin.mcpGeneration,
                    arguments: toolCall.input,
                    maxOutputChars,
                    threadId,
                    callId: toolCall.toolCallId,
                  })
                  const cancel = () => void call.cancel().catch(() => {})
                  stopSignal.addEventListener('abort', cancel, { once: true })
                  try {
                    return await call.promise
                  } finally {
                    stopSignal.removeEventListener('abort', cancel)
                  }
                } else {
                  return {
                    error: `Tool '${toolName}' not found in any service`,
                  }
                }
              })(),
              stopSignal
            )

            if (result.error) {
              record({
                state: 'output-error',
                tool: toolCall.toolName,
                toolCallId: toolCall.toolCallId,
                errorText: `Error: ${result.error}`,
              })
            } else {
              record({
                tool: toolCall.toolName,
                toolCallId: toolCall.toolCallId,
                output: result.content,
              })
            }
          } catch (error) {
            if ((error as Error).name !== 'AbortError') {
              console.error('Tool call error:', error)
              record({
                state: 'output-error',
                tool: toolCall.toolName,
                toolCallId: toolCall.toolCallId,
                errorText: `Error: ${normalizeAppError(error)}`,
              })
            }
          } finally {
            // Covers every exit from the iteration, including the denied path.
            useToolCallRuntime.getState().markSettled(toolCall.toolCallId)
          }
        }

        await Promise.allSettled(recorded)
        unwatchSession?.()
        // Whether a queued message took this batch's follow-up over: it is
        // then sent here, with it, and nowhere else.
        const claimed = claimedFollowUps.get(threadId) === message.id
        if (claimed) claimedFollowUps.delete(threadId)
        if (!hasTools || toolLoopGeneration.get(threadId) !== generation) {
          if (claimed) useMessageQueue.getState().hold(threadId)
          return
        }
        if (claimed) {
          continueWithQueued({
            chat: loopChat!,
            messageId: message.id,
            canContinue: () =>
              !!loopChat &&
              !signal.aborted &&
              !stopSignal.aborted &&
              !failed &&
              !isChatClosing() &&
              loopChat.status === 'ready' &&
              useChatSessions.getState().sessions[threadId]?.chat ===
                loopChat &&
              !Object.values(useToolApprovalRequests.getState().pending).some(
                (approval) => approval.threadId === threadId
              ),
            take: () => {
              // Stored with its outcomes now: a reply to the queued message
              // goes under that message and no longer rewrites this turn.
              const turn = loopChat!.messages[loopChat!.messages.length - 1]
              rewriteStoredTurn(threadId, turn, false)
              const queue = useMessageQueue.getState()
              const queued = queue.getQueue(threadId)
              if (queue.held[threadId] || queued.length === 0) return null
              // Only when nothing would be trimmed away with it; otherwise the
              // outcomes go alone and the message waits for the turn's end.
              const text = mergeQueued(queued)
              const transport =
                useChatSessions.getState().sessions[threadId]?.transport
              const fits = transport?.fitsContextBudget([
                ...loopChat!.messages,
                {
                  id: 'queued',
                  role: 'user',
                  parts: [{ type: 'text', text }],
                },
              ])
              if (fits === false) return null
              return mergeQueued(queue.drain(threadId))
            },
            send: (text) =>
              sendQueuedTurn(threadId, loopChat!, text, { steer: true }),
            hold: () => useMessageQueue.getState().hold(threadId),
          })
        }
        useToolCallRuntime.getState().settleRemaining(threadId)
        forgetApprovals(threadId)
        sessionData.tools = []
        // Only this loop's own: a later loop of the thread may have replaced it.
        if (toolLoopControllers.get(threadId) === callController) {
          toolLoopControllers.delete(threadId)
        }
        if (toolStopControllers.get(threadId) === stopController) {
          toolStopControllers.delete(threadId)
        }
        useAppState.getState().setThreadBusy(threadId, false)
      })().catch((error) => {
        if (error.name !== 'AbortError') {
          console.error('Tool call error:', error)
        }
        unwatchSession?.()
        // A follow-up claimed for this batch is not sent: the queue waits.
        if (claimedFollowUps.get(threadId) === message.id) {
          claimedFollowUps.delete(threadId)
          useMessageQueue.getState().hold(threadId)
        }
        if (!hasTools || toolLoopGeneration.get(threadId) !== generation) return
        useToolCallRuntime.getState().settleRemaining(threadId)
        forgetApprovals(threadId)
        sessionData.tools = []
        if (toolLoopControllers.get(threadId) === callController) {
          toolLoopControllers.delete(threadId)
        }
        if (toolStopControllers.get(threadId) === stopController) {
          toolStopControllers.delete(threadId)
        }
        useAppState.getState().setThreadBusy(threadId, false)
      })

      if (!isAbort) {
        const localMessages = useMessages.getState().getMessages(threadId)
        const assistantCount = localMessages.filter(
          (m) => m.role === 'assistant'
        ).length
        const isRefreshTick =
          assistantCount === 1 ||
          (assistantCount > 0 &&
            assistantCount % TITLE_REFRESH_EVERY_N_ASSISTANT_MESSAGES === 0)
        const currentThread = useThreads.getState().threads[threadId]
        const autoGenerateTitle =
          useInterfaceSettings.getState().autoGenerateTitle
        if (
          autoGenerateTitle &&
          isRefreshTick &&
          !currentThread?.metadata?.titleSetManually
        ) {
          const TITLE_TRANSCRIPT_MAX_TURNS = 8
          const recent = localMessages.slice(-TITLE_TRANSCRIPT_MAX_TURNS)
          const inputText =
            recent
              .map((m) => {
                const text = m.content
                  ?.map((c) => c?.text?.value ?? '')
                  .join('')
                  .trim()
                if (!text) return ''
                const role = m.role === 'assistant' ? 'Assistant' : 'User'
                return `${role}: ${text}`
              })
              .filter(Boolean)
              .join('\n\n') ||
            useThreads.getState().threads[threadId]?.title
          if (inputText) {
            const turnModel = turnModelOf(threadId)
            const provider = turnModel.selectedProvider
            const modelId = turnModel.selectedModel?.id
            ;(async () => {
              if (provider === 'llamacpp' && modelId) {
                let idle = false
                for (let attempt = 0; attempt < 6; attempt++) {
                  try {
                    idle = await engineSlotsIdle(modelId)
                  } catch {
                    idle = true
                    break
                  }
                  if (idle) break
                  await new Promise((r) => setTimeout(r, 150))
                }
                if (!idle) return
              }
              // Deleted while waiting for the engine: nothing to name, and the
              // deletion has already cancelled what it could.
              if (!useChatSessions.getState().sessions[threadId]) return
              titleAborts.get(threadId)?.abort()
              const controller = new AbortController()
              titleAborts.set(threadId, controller)
              const title = await generateThreadTitle(
                inputText,
                controller.signal,
                turnModel
              )
              if (titleAborts.get(threadId) === controller) {
                titleAborts.delete(threadId)
              }
              if (!title || controller.signal.aborted) return
              useThreads.getState().updateThread(threadId, { title })
            })()
          }
        }
      }
    },
    onToolCall: ({ toolCall }) => {
      // Collect the tool for the onFinish execution loop, and request approval
      // right now so the popup appears immediately instead of waiting for the
      // stream's terminal finish chunk (a stalled stream would otherwise leave
      // the tool at "Running..." with no popup). Execution itself stays in
      // onFinish so the tool result lands on a completed message. Internal tools
      // never prompt (see isAutoAllowedTool).
      sessionData.tools.push(toolCall)
      if (
        !isAutoAllowedTool(toolCall.toolName, threadId) &&
        !disabledChatAgentToolError(toolCall.toolName, threadId) &&
        webRoute(toolCall.toolName) !== 'disabled' &&
        !approvalsOf(threadId).has(toolCall.toolCallId)
      ) {
        const origin = toolOriginOf(toolCall.toolName)
        approvalsOf(threadId).set(toolCall.toolCallId, {
          approved: useToolApprovalRequests
            .getState()
            .requestApproval(
              toolCall.toolCallId,
              toolCall.toolName,
              threadId,
              origin.server,
              approvalOptions(threadId, toolCall.toolName, origin.origin)
            ),
          origin,
        })
      }
    },
    sendAutomaticallyWhen: followUpMessage,
  })

  // Our error banners (oom/backend/context) can arrive out-of-band for the
  // router path, leaving the SDK stream stuck at 'submitted' so the
  // "Using tools…" indicator shimmers forever. Force a terminal status when a
  // banner is up — regenerate/reload restarts the turn anyway.
  const hasBannerError = !!(oomError || backendError || contextLimitError)
  const effectiveStatus = hasBannerError ? 'ready' : status

  // The stream has ended but the turn's tools are still running or waiting on
  // approval. `status` is `ready` then, so without this the composer offers a
  // send arrow and no way to stop a runaway command.
  const toolsBusy = useAppState((s) => !!s.busyThreads[threadId])
  const toolsRunning = toolsBusy && !processingEmbeddings

  // Read at send or stop time without making those callbacks depend on every
  // streamed token.
  const chatMessagesRef = useRef(chatMessages)
  chatMessagesRef.current = chatMessages

  // Stop ends the whole turn, not just the stream: it aborts the tool loop,
  // drops the approval prompts, and settles whatever tool call never got to
  // finish so its card stops saying "Running" (and stays settled on reload).
  const handleStop = useCallback(() => {
    // Nothing queued is sent after a Stop; the next turn the user starts
    // releases it. Set here, not only in onFinish: a Stop while the tools run
    // ends no stream, so onFinish does not run again.
    useMessageQueue.getState().hold(threadId)
    // The Stop controller is what says which turn is still running a call. One
    // already aborted was stopped earlier; its loop is only winding down.
    const stopping = toolStopControllers.get(threadId)
    const running = stopping?.signal.aborted ? undefined : stopping
    // The turn whose call this aborts; with none running (the reply is still
    // streaming) it is the last message.
    const turnId = running ? toolLoopTurns.get(running) : undefined
    toolLoopControllers.get(threadId)?.abort()
    running?.abort()
    useToolApprovalRequests.getState().clearPendingForThread(threadId)
    stop()

    // Only the turn being stopped. Taken from the SDK's own chat state, which
    // is current: the rendered snapshot is throttled and can lag the stream, so
    // a call whose result just landed would still look unfinished there and be
    // saved as stopped while the live copy holds its result.
    const live =
      useChatSessions.getState().sessions[threadId]?.chat.messages ??
      chatMessagesRef.current
    const settled = settleStoppedToolCalls(live, turnId)
    if (settled === live) return
    setChatMessages((prev) => settleStoppedToolCalls(prev, turnId))
    // A turn that was still streaming is persisted by onFinish; one that is
    // already stored (its tools were running) has to be rewritten here. It was
    // stored before any tool ran, so the output of a call that did finish is
    // only in the rendered message, and the follow-up reply that would have
    // persisted it never happens.
    const stoppedId = turnId ?? live[live.length - 1].id
    const stoppedTurn = settled.find((m) => m.id === stoppedId)
    if (stoppedTurn) rewriteStoredTurn(threadId, stoppedTurn, true)
  }, [threadId, stop, setChatMessages])

  // A new reply (regenerate, edit) replaces the turn it answers, so a tool call
  // that turn still has running is abandoned: ended like a Stop, before the new
  // turn can register its own loop over it.
  const endRunningTools = useCallback(() => {
    const running = toolStopControllers.get(threadId)
    if (running && !running.signal.aborted) handleStop()
  }, [threadId, handleStop])

  // Global disabled-tools set; re-run the effect below when it changes.
  const disabledTools = useToolAvailable((state) => state.disabledTools)

  // Update RAG tools availability when documents, model, or tool availability changes
  useEffect(() => {
    const checkDocumentsAvailability = async () => {
      const hasThreadDocuments = Boolean(thread?.metadata?.hasDocuments)
      let hasProjectDocuments = false

      // Check if thread belongs to a project and if that project has files
      const projectId = thread?.metadata?.project?.id
      if (projectId) {
        try {
          const vectorDB = getExtensionHost().services.get(
            ServiceKeys.VectorDB
          )
          if (vectorDB) {
            const projectFiles =
              await vectorDB.listAttachmentsForProject(projectId)
            hasProjectDocuments = projectFiles.length > 0
          }
        } catch (error) {
          console.warn('Failed to check project files:', error)
        }
      }

      const hasDocuments = hasThreadDocuments || hasProjectDocuments
      const ragFeatureAvailable = Boolean(useAttachments.getState().enabled)
      const modelSupportsTools =
        selectedModel?.capabilities?.includes('tools') ?? false

      updateRagToolsAvailability(
        hasDocuments,
        modelSupportsTools,
        ragFeatureAvailable
      )
    }

    checkDocumentsAvailability()
  }, [
    thread?.metadata?.hasDocuments,
    thread?.metadata?.project?.id,
    selectedModel?.capabilities,
    updateRagToolsAvailability,
    disabledTools, // Re-run when tools are enabled/disabled
  ])

  // Auto-scroll the reasoning container during streaming, pausing when the user scrolls up
  const {
    containerRef: reasoningContainerRef,
    isAtBottom: isReasoningAtBottom,
    handleScroll: handleReasoningScroll,
    scrollToBottom: scrollReasoningToBottom,
    forceScrollToBottom: forceScrollReasoningToBottom,
    reset: resetReasoningScroll,
  } = useAutoScroll()

  const lastIsAssistant = useMemo(() => {
    const last = chatMessages[chatMessages.length - 1]
    return !!last && last.role === 'assistant'
  }, [chatMessages])

  useEffect(() => {
    if (status === 'streaming') {
      resetReasoningScroll()
    }
  }, [status, resetReasoningScroll])

  useEffect(() => {
    if (status !== 'streaming') return
    launchedCtxLens.delete(threadId)
    // The model the streaming turn runs on, which a follow-up keeps even if
    // the selection has changed since the turn started.
    const { selectedModel: turnModel, selectedProvider: turnProvider } =
      turnModelOf(threadId)
    const modelId = turnModel?.id
    const ext = getLocalPropsExtension(turnProvider)
    if (!modelId || !ext?.getModelProps) return
    let cancelled = false
    ext
      .getModelProps(modelId)
      .then((props) => {
        if (!cancelled) launchedCtxLens.set(threadId, readCtxLen(props?.nCtx))
      })
      .catch(() => {
        // Router unreachable: isContextLimitStop falls back to its default.
      })
    return () => {
      cancelled = true
    }
  }, [status, threadId])

  useEffect(() => {
    if (status === 'streaming') {
      scrollReasoningToBottom()
    }
  }, [status, chatMessages, scrollReasoningToBottom])

  useEffect(() => {
    setCurrentThreadId(threadId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId])

  // Load messages on first mount
  useEffect(() => {
    // Skip if chat already has messages (e.g., returning to a streaming conversation)
    const existingSession = useChatSessions.getState().sessions[threadId]
    if (
      existingSession?.chat.messages.length > 0 ||
      existingSession?.isStreaming ||
      currentThread.current === threadId
    ) {
      return
    }

    serviceHub
      .messages()
      .fetchMessages(threadId)
      .then((fetchedMessages) => {
        if (fetchedMessages && fetchedMessages.length > 0) {
          const currentLocalMessages = useMessages
            .getState()
            .getMessages(threadId)

          let messagesToSet = fetchedMessages

          // Merge with local-only messages if needed
          if (currentLocalMessages && currentLocalMessages.length > 0) {
            const fetchedIds = new Set(fetchedMessages.map((m) => m.id))
            const localOnlyMessages = currentLocalMessages.filter(
              (m) => !fetchedIds.has(m.id)
            )

            if (localOnlyMessages.length > 0) {
              messagesToSet = [...fetchedMessages, ...localOnlyMessages].sort(
                (a, b) => (a.created_at || 0) - (b.created_at || 0)
              )
            }
          }

          // Drop and delete any persisted empty assistant rows produced by
          // the old bug where errored generations were written as empty-text
          // messages. Lossless cleanup — these carry no information.
          const emptyAssistantIds = messagesToSet
            .filter(threadMessageIsEmpty)
            .map((m) => m.id)
          if (emptyAssistantIds.length > 0) {
            messagesToSet = messagesToSet.filter(
              (m) => !emptyAssistantIds.includes(m.id)
            )
            for (const id of emptyAssistantIds) {
              deleteMessage(threadId, id)
            }
          }

          // Migrate threads corrupted by the pre-#8357 bug: assistant replies
          // saved with parentId:null are phantom roots that computeActivePath
          // drops. Re-parent them to the user turn they answer and persist.
          const repaired = repairDetachedAssistants(messagesToSet)
          if (repaired.length > 0) {
            const byId = new Map(repaired.map((m) => [m.id, m]))
            messagesToSet = messagesToSet.map((m) => byId.get(m.id) ?? m)
            for (const m of repaired) updateMessage(m)
          }

          setMessages(threadId, messagesToSet)

          const hydrated: Record<string, string> = {}
          for (const m of messagesToSet) {
            const err = (m.metadata as Record<string, unknown> | undefined)
              ?.error
            if (typeof err === 'string' && err.length > 0) {
              hydrated[m.id] = err
            }
          }
          useMessageErrors.getState().hydrate(hydrated)

          const activeRootId = (
            useThreads.getState().threads[threadId]?.metadata as
              | Record<string, unknown>
              | undefined
          )?.activeRootId as string | undefined
          const uiMessages = convertThreadMessagesToUIMessages(
            computeActivePath(messagesToSet, activeRootId)
          )
          setChatMessages(uiMessages)
          currentThread.current = threadId
        }
      })
      .catch((error) =>
        console.error('Failed to fetch messages for thread:', threadId, error)
      )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, serviceHub])

  useEffect(() => {
    // A title being summarized is left to finish: it belongs to its thread,
    // not to the screen, and only writes that thread's title.
    return () => {
      setCurrentThreadId(undefined)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The route component is reused across thread switches (no remount). Leaving
  // a thread must not end its turn: its tool loop, any approval it waits on and
  // the follow-up reply live in module state and the retained chat session, so
  // they carry on in the background and the approval prompt is still there on
  // return (#9311). Only Stop or deleting the thread ends the loop.
  useEffect(() => {
    return () => {
      // Drop the left thread's settled timing/progress/diff state from the
      // shared runtime store: its cards are unmounting. Calls its loop still
      // has queued or running are kept for its return. (code.tsx re-hydrates
      // its own diffs on mount, so it is unaffected by clearing here.)
      useToolCallRuntime.getState().releaseSettled(threadId)
      // Cowork's calls have no owner and nothing else releases them; this is
      // where the whole store used to be reset, so they go at the same point.
      useToolCallRuntime.getState().releaseSettled()
    }
  }, [threadId])

  // Resync the OOM/backend banner from message metadata on every thread switch.
  // Persisted by LlamacppOomListener at error time; unset state when this
  // thread carries no such metadata so the banner doesn't leak across threads.
  const threadMessagesForBanner = useMessages((s) => s.messages?.[threadId])
  useEffect(() => {
    let oom: string | undefined
    let be: string | undefined
    let ctx: string | undefined
    for (const m of threadMessagesForBanner ?? []) {
      const meta = m.metadata as Record<string, unknown> | undefined
      const o = meta?.oomError
      if (typeof o === 'string' && o.length > 0) oom = o
      const b = meta?.backendError
      if (typeof b === 'string' && b.length > 0) be = b
      const c = meta?.contextError
      if (typeof c === 'string' && c.length > 0) ctx = c
    }
    useAppState.getState().setOomError(oom)
    useAppState.getState().setBackendError(be)
    setContextLimitError(ctx ? new Error(ctx) : null)
  }, [threadId, threadMessagesForBanner])

  // Consolidated function to process and send a message
  const processAndSendMessage = useCallback(
    async (
      text: string,
      files?: Array<{ type: string; mediaType: string; url: string }>,
      draft: string = text
    ) => {
      // Cancel any in-flight title summarization so it doesn't compete with this request
      abortTitle(threadId)

      // Get all attachments from the store (media transferred from the
      // new-thread key, plus documents).
      const allAttachments = getAttachments(attachmentsKey)

      // In-thread sends pass media inline via `files`; reconstruct typed by
      // mediaType (image/audio/video — not all images). New-thread sends pass
      // no media in `files` (quota), so fall back to media already in the store.
      const fileMediaAttachments = (files ?? []).map((file) => {
        const base64 = file.url.split(',')[1] || ''
        const size = Math.ceil((base64.length * 3) / 4) // Estimate from base64
        if (file.mediaType.startsWith('audio/')) {
          return createAudioAttachment({
            name: `audio-${Date.now()}`,
            mimeType: file.mediaType,
            dataUrl: file.url,
            base64,
            audioFormat: file.mediaType === 'audio/mpeg' ? 'mp3' : 'wav',
            size,
          })
        }
        if (file.mediaType.startsWith('video/')) {
          return createVideoAttachment({
            name: `video-${Date.now()}`,
            mimeType: file.mediaType,
            dataUrl: file.url,
            base64,
            size,
          })
        }
        return createImageAttachment({
          name: `image-${Date.now()}`,
          mimeType: file.mediaType,
          dataUrl: file.url,
          base64,
          size,
        })
      })

      const storeMediaAttachments = allAttachments.filter(
        (a) => a.type === 'image' || a.type === 'audio' || a.type === 'video'
      )
      const mediaAttachments = fileMediaAttachments.length
        ? fileMediaAttachments
        : storeMediaAttachments

      // Combine media attachments with document attachments from the store
      let combinedAttachments = [
        ...mediaAttachments,
        ...allAttachments.filter((a) => a.type === 'document'),
      ]

      const projectId = thread?.metadata?.project?.id
      const { parseMode: parsePreference, autoInlineContextRatio } =
        useAttachments.getState()
      const contextThreshold = combinedAttachments.some(
        (a) => a.type === 'document' && !a.processed
      )
        ? await resolveAutoInlineBudget(
            useModelProvider.getState().selectedModel,
            selectedProvider,
            autoInlineContextRatio,
            estimateConversationTokens(chatMessagesRef.current)
          )
        : undefined
      // The budget can be gone since attach time (model switched or unloaded,
      // conversation grown), so 'auto' documents that would now silently
      // fall back to embeddings are put to the user. Project files always
      // embed, so there is nothing to ask.
      const unrouted =
        projectId || contextThreshold !== undefined
          ? []
          : combinedAttachments.filter(
              (a) =>
                a.type === 'document' &&
                needsIngestionChoice(a, parsePreference, false)
            )
      if (unrouted.length > 0) {
        const choices = await promptIngestionChoices(unrouted)
        if (!choices) {
          // ChatInput cleared the input on submit; hand the draft back so
          // cancelling only cancels the send. `text` has @path references
          // expanded, so restore what the user actually typed.
          setAttachmentsForThread(attachmentsKey, allAttachments)
          usePrompt.getState().setPrompt(draft)
          return
        }
        combinedAttachments = applyIngestionChoices(
          combinedAttachments,
          choices
        )
      }

      const messageId = generateId()
      const hasDocuments = combinedAttachments.some(
        (a) => a.type === 'document' && !a.processed
      )
      const hasEmbeddingDocuments = combinedAttachments.some(
        (a) =>
          a.type === 'document' &&
          !a.processed &&
          a.parseMode !== 'inline'
      )

      // When there are unprocessed documents (e.g. first-message flow),
      // show the user message in the conversation immediately so the UI
      // doesn't hang while embeddings are generated.
      if (hasDocuments) {
        const previewMessage = newUserThreadContent(
          threadId,
          text,
          combinedAttachments,
          messageId
        )
        const previewUI =
          convertThreadMessagesToUIMessages([previewMessage])
        setChatMessages((prev) => [...prev, ...previewUI])
      }

      // Clear attachment chips from the input — they are now either
      // about to be sent or visible in the preview message above.
      clearAttachmentsForThread(attachmentsKey)

      // Process attachments (ingest images, parse/index documents)
      let processedAttachments = combinedAttachments
      if (combinedAttachments.length > 0) {
        if (hasEmbeddingDocuments) {
          useAppState.getState().setThreadEmbedding(threadId, true)
          useAppState.getState().setThreadBusy(threadId, true)
        }
        try {
          const result = await processAttachmentsForSend({
            attachments: combinedAttachments,
            threadId,
            projectId,
            serviceHub,
            selectedProvider,
            modelSupportsTools:
              useModelProvider
                .getState()
                .selectedModel?.capabilities?.includes('tools') ?? false,
            parsePreference,
            contextThreshold,
          })
          processedAttachments = result.processedAttachments

          // Update thread metadata if documents were embedded
          if (result.hasEmbeddedDocuments) {
            // Merge into the thread's metadata as it is now, not as it was at
            // send: replacing it drops `metadata.project` and detaches the
            // thread from its project, and a stale copy reverts a project move
            // or rename made while the documents were embedding.
            useThreads.getState().updateThread(threadId, {
              metadata: {
                ...(useThreads.getState().threads[threadId]?.metadata ?? {}),
                hasDocuments: true,
              },
            })
          }
        } catch (error) {
          console.error('Failed to process attachments:', error)
          // Remove the preview message on failure
          if (hasDocuments) {
            setChatMessages((prev) =>
              prev.filter((m) => m.id !== messageId)
            )
          }
          // ChatInput cleared the input on submit and nothing was sent, so
          // hand the draft and attachments back; the user fixes the cause and
          // sends again. Attachments are keyed by thread and go back in front
          // of anything added since. The prompt store is shared by every
          // thread and Home, so the draft returns only while this thread is
          // still the open one (the store clears it on leaving) and only if
          // nothing has been typed there since.
          setAttachmentsForThread(attachmentsKey, (prev) => [
            ...allAttachments,
            ...prev,
          ])
          const composer = usePrompt.getState()
          if (
            useThreads.getState().currentThreadId === threadId &&
            !composer.prompt
          ) {
            composer.setPrompt(draft)
          }
          return
        } finally {
          useAppState.getState().setThreadEmbedding(threadId, false)
          useAppState.getState().setThreadBusy(threadId, false)
        }
      }

      // Remove the preview before sendMessage adds the real user message
      // with the same id — this prevents duplicates.
      if (hasDocuments) {
        setChatMessages((prev) => prev.filter((m) => m.id !== messageId))
      }

      // Persist the final message to backend
      const baseUserMessage = newUserThreadContent(
        threadId,
        text,
        processedAttachments,
        messageId
      )
      const userMessage = linkToActivePath(threadId, baseUserMessage)
      addMessage(userMessage)

      // Build parts for AI SDK. Derive media file parts from the resolved
      // attachments (not the raw `files` arg) so the first-message flow — where
      // media lives in the store and `files` is empty — still renders live.
      const parts: Array<
        | { type: 'text'; text: string }
        | { type: 'file'; mediaType: string; url: string }
      > = [
        {
          type: 'text',
          text: userMessage.content[0].text?.value ?? text,
        },
      ]

      mediaAttachments.forEach((a) => {
        if (a.dataUrl && a.mimeType) {
          parts.push({
            type: 'file',
            mediaType: a.mimeType,
            url: a.dataUrl,
          })
        }
      })

      // The turn the user starts releases what an earlier stop or failure
      // held. Only here, as it is handed to the chat: a send cancelled while
      // its attachments were prepared starts nothing, so it releases nothing,
      // and neither does one the closing window swallows.
      if (!isChatClosing()) useMessageQueue.getState().release(threadId)
      sendMessage({
        parts,
        id: messageId,
        metadata: { ...userMessage.metadata, createdAt: new Date() },
      })
    },
    [
      sendMessage,
      threadId,
      thread,
      addMessage,
      getAttachments,
      attachmentsKey,
      setChatMessages,
      clearAttachmentsForThread,
      setAttachmentsForThread,
      serviceHub,
      selectedProvider,
    ]
  )

  // Check for and send initial message from sessionStorage
  const initialMessageSentRef = useRef(false)

  useEffect(() => {
    // Prevent duplicate sends
    if (initialMessageSentRef.current) return

    const initialMessageKey = `${SESSION_STORAGE_PREFIX.INITIAL_MESSAGE}${threadId}`

    const storedMessage = sessionStorage.getItem(initialMessageKey)

    if (storedMessage) {
      // Mark as sent immediately to prevent duplicate sends
      sessionStorage.removeItem(initialMessageKey)
      initialMessageSentRef.current = true

      // Process message asynchronously
      ;(async () => {
        try {
          const message = JSON.parse(storedMessage) as {
            text: string
            draft?: string
            files?: Array<{ type: string; mediaType: string; url: string }>
          }

          await processAndSendMessage(
            message.text,
            message.files,
            message.draft
          )
        } catch (error) {
          console.error('Failed to parse initial message:', error)
        }
      })()
    }
  }, [threadId, processAndSendMessage])

  const stripBannerMetadata = useCallback(() => {
    const tmsgs = useMessages.getState().getMessages(threadId)
    for (const m of tmsgs) {
      const meta = m.metadata as Record<string, unknown> | undefined
      if (!meta) continue
      if (
        meta.oomError == null &&
        meta.backendError == null &&
        meta.contextError == null
      )
        continue
      const nextMeta = { ...meta }
      delete nextMeta.oomError
      delete nextMeta.backendError
      delete nextMeta.contextError
      updateMessage({ ...m, metadata: nextMeta })
    }
  }, [threadId, updateMessage])

  // Dismiss any active thread-level banner error and strip its persisted
  // metadata. The banner stands in for a failed last assistant turn (hidden by
  // the render filter), so leaving it set would blank a healthy assistant on
  // whatever branch we navigate to next.
  const clearBannerErrors = useCallback(() => {
    if (oomError) setOomError(undefined)
    if (backendError) setBackendError(undefined)
    if (contextLimitError) setContextLimitError(null)
    if (oomError || backendError || contextLimitError) stripBannerMetadata()
  }, [
    oomError,
    setOomError,
    backendError,
    setBackendError,
    contextLimitError,
    stripBannerMetadata,
  ])

  // Handle submit from ChatInput
  const handleSubmit = useCallback(
    async (
      text: string,
      files?: Array<{ type: string; mediaType: string; url: string }>,
      // This route reads documents back out of the attachments store.
      _documents?: unknown,
      draft?: string
    ) => {
      clearBannerErrors()
      await processAndSendMessage(text, files, draft)
    },
    [processAndSendMessage, clearBannerErrors]
  )

  // Versioning helpers --------------------------------------------------------

  // Assign parentId along the current linear path the first time a thread forks,
  // so siblings and subtrees are well-defined. Idempotent. Returns the store.
  const ensureBranched = useCallback(() => {
    const msgs = useMessages.getState().getMessages(threadId)
    if (hasBranching(msgs)) return msgs
    const filled = backfillParentIds(msgs)
    filled.forEach((m) => updateMessage(m))
    return useMessages.getState().getMessages(threadId)
  }, [threadId, updateMessage])

  // Make `node` the active branch under its parent (or active root).
  const setActiveBranch = useCallback(
    (node: ThreadMessage) => {
      const parentId = getParentId(node)
      if (!parentId) {
        const t = useThreads.getState().threads[threadId]
        useThreads.getState().updateThread(threadId, {
          metadata: {
            ...((t?.metadata as Record<string, unknown> | undefined) ?? {}),
            activeRootId: node.id,
          },
        })
        return
      }
      const parent = useMessages
        .getState()
        .getMessages(threadId)
        .find((m) => m.id === parentId)
      if (parent) updateMessage(withActiveChild(parent, node.id))
    },
    [threadId, updateMessage]
  )

  // Rebuild the rendered conversation from the active path in the store.
  const syncActivePath = useCallback(() => {
    const msgs = useMessages.getState().getMessages(threadId)
    const activeRootId = (
      useThreads.getState().threads[threadId]?.metadata as
        | Record<string, unknown>
        | undefined
    )?.activeRootId as string | undefined
    setChatMessages(
      convertThreadMessagesToUIMessages(computeActivePath(msgs, activeRootId))
    )
  }, [threadId, setChatMessages])

  // Switch the visible version of a message (the `< n/m >` control).
  const handleSwitchVersion = useCallback(
    (messageId: string, dir: -1 | 1) => {
      const msgs = useMessages.getState().getMessages(threadId)
      const target = msgs.find((m) => m.id === messageId)
      if (!target) return
      const siblings = getSiblings(msgs, target)
      const idx = siblings.findIndex((m) => m.id === messageId)
      const next = siblings[idx + dir]
      if (!next) return
      abortTitle(threadId)
      clearBannerErrors()
      setActiveBranch(next)
      syncActivePath()
    },
    [threadId, setActiveBranch, syncActivePath, clearBannerErrors]
  )

  // Resolve the user message that an assistant reply hangs off of.
  const resolveAssistantParent = useCallback(
    (messageId: string | undefined): string | null => {
      const msgs = useMessages.getState().getMessages(threadId)
      const activeRootId = (
        useThreads.getState().threads[threadId]?.metadata as
          | Record<string, unknown>
          | undefined
      )?.activeRootId as string | undefined
      const path = computeActivePath(msgs, activeRootId)
      const idx =
        messageId == null
          ? path.length - 1
          : path.findIndex((m) => m.id === messageId)
      if (idx === -1) return null
      const sel = path[idx]
      if (sel.role === 'user') return sel.id
      for (let i = idx; i >= 0; i--) {
        if (path[i].role === 'user') return path[i].id
      }
      return null
    },
    [threadId]
  )

  // Regenerate keeps the previous reply as a prior version (no deletion); the
  // new reply arrives in onFinish as a sibling and becomes the active branch.
  const handleRegenerate = useCallback(
    (messageId?: string) => {
      const hadBannerError =
        useAppState.getState().oomError != null ||
        useAppState.getState().backendError != null ||
        contextLimitError != null
      if (useAppState.getState().oomError) {
        useAppState.getState().setOomError(undefined)
      }
      if (useAppState.getState().backendError) {
        useAppState.getState().setBackendError(undefined)
      }
      if (contextLimitError) setContextLimitError(null)
      if (hadBannerError) stripBannerMetadata()
      abortTitle(threadId)

      ensureBranched()
      setOrClear(
        pendingAssistantParents,
        threadId,
        resolveAssistantParent(messageId)
      )

      endRunningTools()
      // As in processAndSendMessage: released as the turn is handed over, and
      // only if the chat will take it. It refuses a message that is not in
      // its history, which a delayed regenerate can meet after a version
      // switch.
      const live = useChatSessions.getState().sessions[threadId]?.chat?.messages
      if (
        !isChatClosing() &&
        (!messageId || !live || live.some((m) => m.id === messageId))
      ) {
        useMessageQueue.getState().release(threadId)
      }
      regenerate(messageId ? { messageId } : undefined)
    },
    [
      regenerate,
      endRunningTools,
      stripBannerMetadata,
      contextLimitError,
      ensureBranched,
      resolveAssistantParent,
      threadId,
    ]
  )

  // Resume a turn that was stopped before it finished: replay the partial text
  // as an assistant prefill so the model continues from where it left off. The
  // transport re-emits the partial as the first delta, so the regenerated
  // message reconstitutes partial + new content and the KV cache is reused.
  const handleContinue = useCallback(
    (messageId: string) => {
      const msg = chatMessages.find((m) => m.id === messageId)
      if (!msg) return
      const partial = partialOf(msg)
      if (!partial.text && !partial.reasoning) return
      setContinueFromContent(partial)
      continueReplaceIds.set(threadId, messageId)
      handleRegenerate(messageId)
    },
    [chatMessages, setContinueFromContent, handleRegenerate, threadId]
  )

  // Editing forks a new sibling version (the original + its subtree are kept).
  // User edits regenerate a reply for the new branch; assistant edits don't.
  const handleEditMessage = useCallback(
    (messageId: string, newText: string) => {
      const msgs = ensureBranched()
      const target = msgs.find((m) => m.id === messageId)
      if (!target) return

      useMessageErrors.getState().clearError(messageId)
      abortTitle(threadId)

      const newId = generateId()
      const sibling = makeSibling(target, {
        id: newId,
        createdAt: Date.now(),
        text: newText,
      })
      addMessage(sibling)
      setActiveBranch(sibling)

      if (target.role === 'user') {
        pendingAssistantParents.set(threadId, newId)
        syncActivePath()
        endRunningTools()
        if (!isChatClosing()) useMessageQueue.getState().release(threadId)
        regenerate({ messageId: newId })
      } else {
        syncActivePath()
      }
    },
    [
      ensureBranched,
      addMessage,
      setActiveBranch,
      syncActivePath,
      regenerate,
      endRunningTools,
      threadId,
    ]
  )

  // Handle delete message
  const handleDeleteMessage = useCallback(
    (messageId: string) => {
      deleteMessage(threadId, messageId)
      useMessageErrors.getState().clearError(messageId)

      // Update chat messages for UI
      const updatedChatMessages = chatMessages.filter(
        (msg) => msg.id !== messageId
      )
      setChatMessages(updatedChatMessages)
    },
    [threadId, deleteMessage, chatMessages, setChatMessages]
  )

  // Handler for increasing context size
  const handleContextSizeIncrease = useCallback(async () => {
    if (!selectedModel) return

    // The reply this click resumes if the turn that stopped is not in
    // pendingContinuations (a restart empties it): the stored partial, marked
    // `stopped`, that hydration restored. Read before the awaits below, while
    // the open thread is still this one.
    const lastMessage = chatMessagesRef.current.at(-1)
    const stoppedPartial =
      lastMessage?.role === 'assistant' &&
      (lastMessage.metadata as { stopped?: boolean } | undefined)?.stopped
        ? { message: lastMessage, content: partialOf(lastMessage) }
        : undefined
    const storedPartial =
      stoppedPartial?.content.text || stoppedPartial?.content.reasoning
        ? stoppedPartial
        : undefined

    const updateProvider = useModelProvider.getState().updateProvider
    const provider = getProviderByName(selectedProvider)
    if (!provider) return

    const modelIndex = provider.models.findIndex(
      (m) => m.id === selectedModel.id
    )
    if (modelIndex === -1) return

    const model = provider.models[modelIndex]

    // Increase context length in steps: <8192 -> 8192 -> 32768 -> x1.5
    // An empty ctx_len is left to fit, so the window to grow from is the one
    // the model launched with, not a guess that could be below it.
    const currentCtxLen =
      readCtxLen(model.settings?.ctx_len?.controller_props?.value) ??
      launchedCtxLens.get(threadId) ??
      8192
    const maxCtxLen =
      (model.settings?.ctx_len?.controller_props?.max as number) || 131072

    let newCtxLen: number
    if (currentCtxLen < 8192) {
      newCtxLen = 8192
    } else if (currentCtxLen < 32768) {
      newCtxLen = 32768
    } else {
      newCtxLen = Math.round(currentCtxLen * 1.5)
    }

    newCtxLen = Math.min(newCtxLen, maxCtxLen)
    if (newCtxLen <= currentCtxLen) {
      stampContextErrorOnThread(threadId)
      setContextLimitError(new Error(OUT_OF_CONTEXT_SIZE))
      return
    }

    const updatedModel = {
      ...model,
      settings: {
        ...model.settings,
        ctx_len: {
          ...(model.settings?.ctx_len ?? {}),
          controller_props: {
            ...(model.settings?.ctx_len?.controller_props ?? {}),
            value: newCtxLen,
          },
        },
      },
    }

    const updatedModels = [...provider.models]
    updatedModels[modelIndex] = updatedModel as Model

    updateProvider(provider.provider, {
      models: updatedModels,
    })

    // For llamacpp the router reads ctx-size from the preset, not from any
    // request param — so we must write model.yml and bounce the router before
    // the regenerate, otherwise the next load picks up the OLD context size.
    // Other providers consume the new Zustand value directly on next load.
    if (provider.provider === 'llamacpp') {
      try {
        await serviceHub
          .models()
          .updateModelSettings(selectedModel.id, { ctx_len: newCtxLen })
      } catch (e) {
        updateProvider(provider.provider, {
          models: provider.models,
        })
        console.error('Failed to persist increased ctx_len', e)
        stampContextErrorOnThread(threadId)
        setContextLimitError(new Error(OUT_OF_CONTEXT_SIZE))
        return
      }
    } else {
      await serviceHub.models().stopModel(selectedModel.id)
    }

    // Resume from the partial the reply stopped at: the one captured at the
    // `finishReason === 'length'` event, or, when none was (the Map is empty
    // after an application restart), the stored reply read above. The
    // regenerate then continues it, and the "Growing the Mind…" shimmer renders
    // while the model reloads.
    // The prefill goes on this thread's own transport: the user may have
    // opened another thread while the model reloaded.
    const pending =
      takeFrom(pendingContinuations, threadId) ?? storedPartial
    if (pending) {
      useChatSessions
        .getState()
        .sessions[threadId]?.transport.setContinueFromContent(pending.content)
      setPendingContinue({ threadId, message: pending.message })
      // The partial is stored (see onFinish), so the resumed reply replaces it
      // in place rather than forking a second version of the same answer.
      continueReplaceIds.set(threadId, pending.message.id)
    }

    setTimeout(() => {
      handleRegenerate(pending?.message.id)
    }, 1000)
  }, [
    selectedModel,
    selectedProvider,
    getProviderByName,
    serviceHub,
    handleRegenerate,
    threadId,
  ])

  // Keep refs in sync so onFinish always calls the latest versions
  handleContextSizeIncreaseRef.current = handleContextSizeIncrease
  setChatMessagesRef.current = setChatMessages

  useEffect(() => {
    if (
      (oomError || backendError || contextLimitError) &&
      (status === 'streaming' || status === 'submitted')
    ) {
      try {
        stop()
      } catch (e) {
        console.warn('router error stop() threw:', e)
      }
    }
  }, [oomError, backendError, contextLimitError, status, stop])

  useEffect(() => {
    if (status === 'streaming') {
      // The new turn is now flowing; drop the saved partial so it can't be
      // consumed by a later, unrelated "Increase Context Size" click.
      pendingContinuations.delete(threadId)
    }
    if (status === 'error') clearPendingContinue(threadId)
  }, [status]) // eslint-disable-line react-hooks/exhaustive-deps

  // Message queue: what was typed while the reply ran goes out as the next
  // turn once the thread is idle. Only the open thread starts such a turn: it
  // runs on the composer's model, which is the one the user sees. A thread
  // that finishes in the background keeps its queue until it is opened. Also
  // re-checked when something is queued or released, since a message whose
  // references took a while to expand can arrive after the run has ended. A
  // failed or stopped turn holds the queue: it stays as chips, and nothing is
  // sent until the user starts the next turn.
  // A message can be queued for a thread the user has since left (its
  // references were still expanding), for another thread or for a screen
  // without one: it then waits for that thread to open.
  const deliverQueuedIfOpen = useCallback((queueId: string) => {
    if (queueId === useThreads.getState().currentThreadId) {
      deliverQueued(queueId)
    }
  }, [])
  const queuedCount = useMessageQueue(
    (state) => state.queues[threadId]?.length ?? 0
  )
  const queueHeld = useMessageQueue((state) => !!state.held[threadId])
  useEffect(() => {
    if (status !== 'ready' || toolsBusy) return
    deliverQueued(threadId)
  }, [status, toolsBusy, queuedCount, queueHeld, threadId])

  // Attach the error to the assistant turn it belongs to so the banner renders
  // alongside any tool-call parts the model already produced. Falls back to the
  // last user message if no assistant message exists yet (e.g. provider 4xx
  // before streaming starts).
  useEffect(() => {
    if (!error) return
    let targetId: string | undefined
    let lastUserIdx = -1
    for (let i = chatMessages.length - 1; i >= 0; i--) {
      if (chatMessages[i].role === 'user') {
        lastUserIdx = i
        break
      }
    }
    for (let i = chatMessages.length - 1; i > lastUserIdx; i--) {
      if (chatMessages[i].role === 'assistant') {
        targetId = chatMessages[i].id
        break
      }
    }
    if (!targetId && lastUserIdx >= 0) {
      targetId = chatMessages[lastUserIdx].id
    }
    if (!targetId) return
    const errMessage =
      error instanceof Error ? error.message : String(error || 'Error')
    // Context overflow is owned by the global "Increase Context Size" banner;
    // a per-message Regenerate would just re-overflow the same prompt.
    if (isContextOverflowMessage(errMessage)) {
      stampContextErrorOnThread(threadId, errMessage)
      setContextLimitError(new Error(errMessage))
      useMessageErrors.getState().clearError(targetId)
      return
    }
    useMessageErrors.getState().setError(targetId, errMessage)
    const reportTarget = targetId
    // The turn's own model, not the one selected by the time anyone reads
    // this: the check offered from the message has to be about the model
    // that actually failed.
    const failedTurn = turnModelOf(threadId)
    const failedModel =
      failedTurn.selectedProvider === 'llamacpp'
        ? failedTurn.selectedModel?.id
        : undefined
    void buildLoadDiagnosticsReport(error)
      .then((report) => {
        // Only if this is still the error on screen: a second failure on the
        // same message must not be handed the previous one's report, and one
        // that resolves after `clearError` must not put it back.
        if (!report) return
        if (useMessageErrors.getState().errors[reportTarget] !== errMessage) {
          return
        }
        useMessageErrors.getState().setReport(reportTarget, report, failedModel)
      })
      .catch((e) =>
        console.warn('could not build the load diagnostics report:', e)
      )
    const tm = useMessages.getState().getMessages(threadId).find(
      (m) => m.id === targetId
    )
    if (tm) {
      const existingError = (tm.metadata as Record<string, unknown> | undefined)
        ?.error
      if (existingError !== errMessage) {
        updateMessage({
          ...tm,
          metadata: { ...(tm.metadata || {}), error: errMessage },
        })
      }
    }
  }, [status, error, threadId, chatMessages, updateMessage])

  // Persist whenever the user message lands in useMessages — covers the race
  // where the stamping effect ran before addMessage's commit was observable.
  const localThreadMessages = useMessages((s) => s.messages?.[threadId])
  const errorEntries = useMessageErrors((s) => s.errors)
  useEffect(() => {
    if (!localThreadMessages) return
    for (const m of localThreadMessages) {
      const err = errorEntries[m.id]
      if (typeof err !== 'string' || !err) continue
      const existing = (m.metadata as Record<string, unknown> | undefined)
        ?.error
      if (existing === err) continue
      updateMessage({
        ...m,
        metadata: { ...(m.metadata || {}), error: err },
      })
    }
  }, [localThreadMessages, errorEntries, updateMessage])

  const threadModel = useMemo(
    () => searchThreadModel ?? thread?.model,
    [searchThreadModel, thread]
  )

  // Per-message version counts for the `< n/m >` navigation control.
  const versionInfoById = useMemo(() => {
    const map: Record<string, { index: number; count: number }> = {}
    if (!localThreadMessages || !hasBranching(localThreadMessages)) return map
    for (const m of localThreadMessages) {
      const info = getVersionInfo(localThreadMessages, m)
      if (info.count > 1) map[m.id] = info
    }
    return map
  }, [localThreadMessages])

  return (
    <div className="flex flex-col h-[calc(100dvh-(env(safe-area-inset-bottom)+env(safe-area-inset-top)))]">
      <HeaderPage>
        <div className="flex items-center justify-between w-full pr-2">
          <ConversationHeaderTitle
            title={thread?.title}
            project={thread?.metadata?.project}
          />
        </div>
      </HeaderPage>
      <div className="flex flex-1 flex-col h-full overflow-hidden">
        {/* Messages Area */}
        <div
          className="message-zoom flex-1 relative"
          style={
            {
              '--font-size-base': `calc(${fontSize} * ${messageZoom})`,
            } as CSSProperties
          }
        >
          <Conversation className="absolute inset-0 text-start">
            <ConversationContent column className="pb-4">
              {chatMessages.map((message, index) => {
                const isLastMessage = index === chatMessages.length - 1
                const isFirstMessage = index === 0
                // An out-of-memory or backend error stands in for the failed
                // assistant turn: regenerate/reload restarts it from scratch, so
                // hide the partial (tool calls, "Worked for Ns") and show only
                // the banner. A context-limit stop keeps its partial: that text
                // was generated and stored, and the banner only offers a bigger
                // context to resume it.
                if (
                  isLastMessage &&
                  (oomError || backendError) &&
                  message.role === 'assistant'
                )
                  return null
                return (
                  <MessageItem
                    key={message.id}
                    message={message}
                    isFirstMessage={isFirstMessage}
                    isLastMessage={isLastMessage}
                    status={effectiveStatus}
                    reasoningContainerRef={reasoningContainerRef}
                    isReasoningAtBottom={isReasoningAtBottom}
                    onReasoningScroll={handleReasoningScroll}
                    onReasoningScrollToBottom={forceScrollReasoningToBottom}
                    onRegenerate={handleRegenerate}
                    onContinue={handleContinue}
                    onEdit={handleEditMessage}
                    onDelete={handleDeleteMessage}
                    versionInfo={versionInfoById[message.id]}
                    onSwitchVersion={handleSwitchVersion}
                    isAnimating={!pendingContinueMessage}
                    hideActions={!!pendingContinueMessage}
                    threadId={threadId}
                  />
                )
              })}
              {pendingContinueMessage && status === 'submitted' && (
                <MessageItem
                  key={`continue-placeholder-${pendingContinueMessage.id}`}
                  message={pendingContinueMessage}
                  isFirstMessage={false}
                  isLastMessage={true}
                  status={effectiveStatus}
                  reasoningContainerRef={reasoningContainerRef}
                  isReasoningAtBottom={isReasoningAtBottom}
                  onReasoningScroll={handleReasoningScroll}
                  onReasoningScrollToBottom={forceScrollReasoningToBottom}
                  onRegenerate={handleRegenerate}
                  onEdit={handleEditMessage}
                  onDelete={handleDeleteMessage}
                  hideActions
                  isAnimating={false}
                />
              )}
              {processingEmbeddings && (
                <div className="flex items-start gap-3 px-4 py-3 mx-4 my-2 rounded-lg border border-primary/20 bg-primary/5">
                  <IconLoader2 className="size-5 text-primary shrink-0 mt-0.5 animate-spin" />
                  <div className="flex-1">
                    <p className="text-sm font-medium text-main-view-fg mb-0.5">
                      {t('chat:embeddings.title')}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t('chat:embeddings.description')}
                    </p>
                  </div>
                </div>
              )}
              {!oomError &&
                !backendError &&
                !contextLimitError &&
                status === CHAT_STATUS.SUBMITTED && (
                <div className="flex flex-row items-center gap-2">
                  {pendingContinueMessage && (
                    <Shimmer duration={1}>Growing the Mind...</Shimmer>
                  )}
                  {!pendingContinueMessage && !lastIsAssistant && (
                    <PromptProgress />
                  )}
                </div>
              )}
              {(contextLimitError || oomError || backendError) && (
                <div className="px-4 py-3 mx-4 my-2 rounded-lg border border-destructive/10 bg-destructive/10">
                  <div className="flex items-start gap-3">
                    <IconAlertCircle className="size-5 text-destructive shrink-0 mt-0.5" />
                    <div className="flex-1">
                      <p className="text-sm font-medium text-destructive mb-1">
                        {oomError
                          ? 'llama.cpp ran out of memory'
                          : backendError
                            ? 'GGML backend encountered an error'
                            : 'Model ran out of context size'}
                      </p>
                      <div className="table table-fixed w-full">
                        <span
                          className={
                            (oomError || backendError
                              ? 'text-xs font-mono'
                              : 'text-sm') +
                            ' text-muted-foreground table-cell align-middle'
                          }
                          style={{ wordWrap: 'break-word' }}
                        >
                          {oomError ?? backendError ?? contextBannerMessage}
                        </span>
                      </div>
                      {oomError && (
                        <ul className="mt-2 list-disc pl-5 text-xs text-muted-foreground space-y-0.5">
                          <li>Reduce context size (ctx-size)</li>
                          <li>Disable MTP (Multi-Token Prediction)</li>
                          <li>Lower n-gpu-layers or switch to a CPU backend</li>
                          <li>Use a smaller / more quantized model</li>
                        </ul>
                      )}
                      {offersContextIncrease(
                        selectedProvider,
                        (error ?? contextLimitError)?.message
                      ) ? (
                        <Button
                          variant="outline"
                          size="sm"
                          className="mt-3"
                          onClick={handleContextSizeIncrease}
                        >
                          <IconAlertCircle className="size-4 mr-2" />
                          Increase Context Size
                        </Button>
                      ) : oomError || backendError ? (
                        <Button
                          variant="outline"
                          size="sm"
                          className="mt-3"
                          onClick={() => handleRegenerate()}
                        >
                          <IconRefresh className="size-4 mr-2" />
                          Reload
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </div>
              )}
            </ConversationContent>
            <ConversationScrollButton />
          </Conversation>
        </div>

        {/* Chat Input - Fixed at bottom. No top padding: the scroll area (and
            its fade) runs right up to the composer, with the resting gap kept
            inside the scroll content as pb-4. */}
        <ConversationColumn reserveScrollGutter className="pb-4">
          <ChatInput
            model={threadModel}
            onSubmit={handleSubmit}
            onQueued={deliverQueuedIfOpen}
            onStop={handleStop}
            chatStatus={effectiveStatus}
            toolsRunning={toolsRunning}
            menuWorkspace={
              chatFolder.available ? (
                <CoworkComposerMenu
                  onAttachFolder={chatFolder.folder ? undefined : chatFolder.attach}
                  onContinueAsTask={
                    chatMessages.length > 0 &&
                    effectiveStatus === 'ready' &&
                    !toolsRunning
                      ? () => setContinueAsTaskOpen(true)
                      : undefined
                  }
                />
              ) : undefined
            }
            surfaceControls={
              chatFolder.folder ? (
                <CoworkWorkspacePill
                  folder={chatFolder.folder}
                  onAttach={chatFolder.attach}
                  onDetach={chatFolder.detach}
                  footnote={t('common:workspace.chatFootnote')}
                />
              ) : undefined
            }
          />
          <ContinueAsTaskDialog
            open={continueAsTaskOpen}
            onOpenChange={setContinueAsTaskOpen}
            folder={chatFolder.folder}
            onConfirm={continueAsTask}
          />
        </ConversationColumn>
      </div>
    </div>
  )
}
