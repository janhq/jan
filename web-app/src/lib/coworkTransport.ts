import type { Tool } from 'ai'
import { CustomChatTransport } from '@/lib/custom-chat-transport'
import { useCoworkRun } from '@/hooks/useCoworkRun'
import type { ModelLoadProgress } from '@/hooks/useAppState'
import { CHAT_SLOT_ID, coworkThreadId } from '@/constants/models'
import {
  getMemoryCatalog,
  sandboxEnforces,
  type MemoryCatalogEntry,
} from '@/lib/agentTools'
import {
  buildCoworkTools,
  coworkToolSignature,
  type CoworkToolOptions,
} from '@/lib/coworkTools'
import {
  buildCoworkSystemPrompt,
  type CoworkEnvironment,
} from '@/lib/coworkPrompt'
import { getCoworkEnvironment } from '@/lib/coworkEnv'
import { AGENT_CONTEXT_POLICY } from '@/lib/model-window'
import { useModelProvider } from '@/hooks/useModelProvider'

export type CoworkRunConfig = CoworkToolOptions & {
  model: ThreadModel
  workspacePath: string | null
  readOnlyFolder: string | null
}

/**
 * The chat transport, re-aimed at an agent run.
 *
 * Everything expensive is inherited: model creation and its abort-during-load
 * unload, the sampling/reasoning merge, attachment encoding, tool-call repair,
 * and the usage metadata. Cowork-specific behavior uses protected overrides,
 * including the model selection captured for the run.
 */
export class CoworkChatTransport extends CustomChatTransport {
  private config: CoworkRunConfig
  private runModel: ThreadModel
  /**
   * The advertised tool set, frozen for a run's lifetime.
   *
   * An agent turn calls `sendMessages` many times, and any change to the tool
   * JSON changes the prompt prefix, discarding the KV cache on every step. A
   * mode change therefore applies at the next message, not mid-run.
   */
  private frozenTools: Record<string, Tool> | null = null
  /** Last set actually built, kept across runs so an unchanged config does not
   * pay for a rebuild at every run boundary. */
  private builtTools: Record<string, Tool> | null = null
  private builtSig = ''
  /**
   * The memory catalog advertised this run. Snapshotted with the tool freeze,
   * for the same reason: a mid-run change to the prompt prefix discards the KV
   * cache on every step. A note written mid-run appears at the next run.
   */
  private memoryCatalog: MemoryCatalogEntry[] = []
  /** Snapshotted with the tool freeze: the date line changing mid-run would
   * discard the prompt prefix on every step, exactly like a catalog change. */
  private environment: CoworkEnvironment | null = null

  constructor(sessionId: string, config: CoworkRunConfig) {
    super(undefined, sessionId)
    this.config = config
    this.runModel = { ...config.model }
  }

  protected override getModelSelection() {
    const provider = useModelProvider
      .getState()
      .getProviderByName(this.runModel.provider)
    return {
      selectedProvider: this.runModel.provider,
      selectedModel: provider?.active
        ? (provider.models.find((model) => model.id === this.runModel.id) ??
          null)
        : null,
    }
  }

  /** Applied at the next run: changing it mid-run would invalidate the prefix. */
  setConfig(config: CoworkRunConfig) {
    this.config = config
  }

  /**
   * Load state (and the `llamacpp-model-load-progress` events keyed off
   * `currentStreamThreadId`) route to useCoworkRun's session mirror, keyed by
   * session id — never into useAppState's thread-keyed slots, which drive
   * chat-thread active detection. `threadId` here is the session id (the value
   * passed to the base constructor).
   */
  protected override get streamRoutesToCowork(): boolean {
    return true
  }

  protected override setLoadingModel(threadId: string, loading: boolean): void {
    useCoworkRun.getState().setSessionLoadingModel(threadId, loading)
  }

  protected override setModelLoadProgress(
    threadId: string,
    progress: ModelLoadProgress | undefined
  ): void {
    useCoworkRun.getState().setSessionModelLoadProgress(threadId, progress)
  }

  /** Drop the freeze so the next run re-reads the config. */
  unfreezeTools() {
    this.frozenTools = null
    this.runModel = { ...this.config.model }
  }

  /**
   * The set actually advertised this run, for narrowing a subagent's tools.
   *
   * A child's allowlist intersects with this rather than with the full built-in
   * list, so plan mode and a withheld `shell` propagate to children for free.
   */
  get advertisedTools(): Record<string, Tool> {
    return this.frozenTools ?? this.tools
  }

  /** Cowork shares slot 0 with the main chat, under a thread identity of its
   * own: the engine parks the outgoing thread's KV prefix when the identity on
   * the slot changes, so neither surface loses its cache to the other. */
  protected override slotParams(threadId?: string): Record<string, unknown> {
    return { id_slot: CHAT_SLOT_ID, thread_id: coworkThreadId(threadId) }
  }

  /**
   * Cowork's own prompt replaces the chat one wholesale — the agent-tools and
   * web-search blurbs are written for a chat that occasionally reaches for a
   * tool, not for a run whose whole purpose is tool use. Attached documents
   * need no instruction here either: they are copied into the workspace and
   * named in the question itself (`withAttachedFiles`).
   */
  protected override buildSystemPrompt(): string {
    return buildCoworkSystemPrompt({
      workspacePath: this.config.workspacePath,
      readOnlyFolder: this.config.readOnlyFolder,
      planMode: this.config.planMode,
      bashAvailable: sandboxEnforces(),
      subagentNames: this.config.allowSubagents
        ? this.config.subagentNames
        : [],
      webSearch: this.config.webSearch,
      memoryCatalog: this.memoryCatalog,
      environment: this.environment,
    })
  }

  /**
   * An agent run legitimately reaches a window whose only user turn is far
   * back, and tool results are the recent traffic. The parent's guard exists
   * for chat, where a window with no user turn means eviction ate the question;
   * here it would abort a healthy long run.
   */
  protected override assertSendable(): void {}

  /**
   * A run has no assistant of its own, so it compacts the way the agent does:
   * always, at the agent's trigger within the model's window. Without this it
   * took the chat's selected assistant, and with Auto Compact off there a long
   * run grew until the server rejected it.
   */
  protected override contextPolicy() {
    return AGENT_CONTEXT_POLICY
  }

  override async refreshTools(): Promise<void> {
    // Frozen means frozen: once a run is under way the advertised set is fixed
    // even if the config changed, because rebuilding it would change the tool
    // JSON and discard the prompt prefix on the next of this turn's many
    // prefills. `unfreezeTools()` at the run boundary is what lets it move.
    if (this.frozenTools) {
      this.tools = this.frozenTools
      return
    }
    // Run boundary: re-snapshot the catalog even when the tool set is reused,
    // since memory moves independently of the tool config.
    this.memoryCatalog = await getMemoryCatalog()
    this.environment = await getCoworkEnvironment()
    const sig = coworkToolSignature(this.config, sandboxEnforces())
    // Between runs, skip the rebuild when nothing that shapes the set changed.
    if (this.builtTools && this.builtSig === sig) {
      this.frozenTools = this.builtTools
      this.tools = this.builtTools
      return
    }
    const tools = await buildCoworkTools(this.config)
    this.builtTools = tools
    this.builtSig = sig
    this.frozenTools = tools
    this.tools = tools
  }
}
