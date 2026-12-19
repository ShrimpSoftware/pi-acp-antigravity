import {
  type Api,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type SimpleStreamOptions,
  type Tool,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { getCurrentTools } from "../tools/pi-compat.js";
import { AcpClient, type AcpClientHandlers } from "../acp/client.js";
import { buildAgyAcpArgs, spawnAgyAcpProcess, type ManagedAcpProcess } from "../acp/process.js";
import type {
  AcpContentBlock,
  AcpInitializeResult,
  AcpSessionStateResult,
  AcpTierInfo,
} from "../acp/protocol.js";
import {
  buildPiModelsFromAcpSession,
  fallbackCatalogModels,
  resolveAcpThoughtLevel,
} from "../catalog/models.js";
import { QuotaCache } from "../catalog/quota.js";
import type { BridgeLogger } from "../diagnostics/logger.js";
import {
  buildToolPolicyAppend,
  classifyHybridTools,
  PI_MODE_MCP_INSTRUCTIONS,
  type ClassifiedBridgeCatalog,
} from "../mcp/classifier.js";
import { HybridMcpServer } from "../mcp/server.js";
import {
  collectSystemText,
  collectUserText,
  extractDirectiveBlocks,
  extractSystemContextBlocks,
  fingerprintContextBlocks,
  fingerprintDirective,
  formatCarriedDirectives,
  formatContextBlocks,
} from "../stream/context-blocks.js";
import { extractContextTail, mergeUserMessagesToAcpBlocks } from "../stream/prompt-blocks.js";
import { PiEventWriter } from "../stream/writer.js";
import { MirrorRegistry } from "../tools/mirror-registry.js";
import type { TasksWidgetController } from "../tools/tasks-widget.js";
import {
  BridgeError,
  CURRENT_ANCHOR_VERSION,
  type AgyExecutionMode,
  type BridgeConfig,
  type SessionAnchor,
} from "../types.js";
import {
  checkHistoryDivergence,
  findLatestAcpSessionIdFromMessages,
  fingerprintMessages,
  highestTurnForAcpSession,
  isBackgroundNoteText,
} from "./anchor.js";
import {
  delegateAuxiliaryStream,
  type CompactionModelRegistry,
} from "./compaction.js";
import { TurnCoordinator } from "./coordinator.js";
import { evaluateStreamPolicy, type StreamKind } from "./policy.js";

export interface AcpTransportFactoryResult {
  client: AcpClient;
  process?: ManagedAcpProcess;
  dispose: () => Promise<void>;
}

export type AcpTransportFactory = (options: {
  cwd: string;
  config: BridgeConfig;
  logger: BridgeLogger;
  handlers: AcpClientHandlers;
  onStderrLine?: (line: string) => void;
}) => AcpTransportFactoryResult;

export interface SessionBinding {
  readonly key: string;
  readonly cwd: string;
  readonly transport: AcpTransportFactoryResult;
  readonly client: AcpClient;
  readonly mcpServer?: HybridMcpServer;
  readonly mirrorRegistry: MirrorRegistry;
  readonly coordinator: TurnCoordinator;
  acpSessionId: string;
  modelId: string;
  thoughtLevel?: string;
  mode: AgyExecutionMode;
  mcpFingerprint: string;
  /** Fingerprint of the standing context blocks this ACP session has acknowledged. */
  contextFingerprint?: string;
  /** Sent on the live turn; promoted to `contextFingerprint` only once that turn commits. */
  pendingContextFingerprint?: string;
  /** Bridged-tool catalog the session's tool policy describes. */
  toolPolicyFingerprint?: string;
  pendingToolPolicyFingerprint?: string;
  /** Fingerprints of directives (e.g. `<ultrawork-mode>`) this ACP session has received. */
  deliveredDirectives: Set<string>;
  pendingDirectives?: string[];
  /** Background notes (omo memory recalls) that arrived mid-turn, sent with the next prompt. */
  deferredInjected: AcpContentBlock[];
  pendingDeferredInjected?: AcpContentBlock[];
  lastActiveAt: number;
  anchor?: SessionAnchor;
  lastCatalog?: ClassifiedBridgeCatalog;
  dead: boolean;
}

export interface BridgeSessionManagerOptions {
  config: BridgeConfig;
  logger: BridgeLogger;
  tasksWidget?: TasksWidgetController;
  transportFactory?: AcpTransportFactory;
  onAnchorUpdate?: (anchor: SessionAnchor) => void;
  getPersistedAnchor?: () => SessionAnchor | undefined | Promise<SessionAnchor | undefined>;
  getWorkingDirectory?: () => string;
  getModelRegistry?: () => CompactionModelRegistry | undefined;
  /** The host's real session id, used to tell an interactive turn from a summary request. */
  getHostSessionId?: () => string | undefined;
  /** The host stamps interactive turns `streamKind: "main"`, so one without it is auxiliary. */
  hostMarksMainTurns?: boolean;
}

function defaultTransportFactory(options: {
  cwd: string;
  config: BridgeConfig;
  logger: BridgeLogger;
  handlers: AcpClientHandlers;
  onStderrLine?: (line: string) => void;
}): AcpTransportFactoryResult {
  const args = buildAgyAcpArgs(options.config);
  const managed = spawnAgyAcpProcess({
    bin: options.config.agyBin,
    args,
    cwd: options.cwd,
    logger: options.logger,
    onStderrLine: options.onStderrLine,
  });
  const client = new AcpClient({
    input: managed.child.stdout,
    output: managed.child.stdin,
    maxFrameBytes: options.config.maxFrameBytes,
    logger: options.logger,
    handlers: options.handlers,
  });
  return {
    client,
    process: managed,
    dispose: async () => {
      client.close();
      await managed.terminate();
    },
  };
}

/**
 * Manages warm `agy acp --process-per-session` worker bindings, dynamic model catalog
 * discovery, native `session/resume` & `session/fork` with mandatory config re-sync,
 * Hybrid loopback MCP lifecycle, and 30m idle worker cleanup.
 */
export class BridgeSessionManager {
  private readonly bindings = new Map<string, SessionBinding>();
  private readonly contextWindowByModel = new Map<string, number>();
  private readonly transportFactory: AcpTransportFactory;
  private readonly quotaCache: QuotaCache;
  private models: Model<Api>[] = fallbackCatalogModels();
  private tierInfo?: AcpTierInfo;
  private lastInitInfo?: AcpInitializeResult;
  private currentMode: AgyExecutionMode;
  private idleTimer?: ReturnType<typeof setInterval>;

  private activeConfig: BridgeConfig;

  constructor(private readonly options: BridgeSessionManagerOptions) {
    this.activeConfig = options.config;
    this.transportFactory = options.transportFactory ?? defaultTransportFactory;
    this.currentMode = options.config.mode;
    this.quotaCache = new QuotaCache(options.config.agyBin);
    this.startIdleReaper();
  }

  get config(): BridgeConfig {
    return this.activeConfig;
  }

  updateConfig(nextConfig: BridgeConfig): void {
    this.activeConfig = nextConfig;
    this.currentMode = nextConfig.mode;
    this.options.logger.reconfigure({
      debug: nextConfig.debug,
      logDir: nextConfig.logDir,
    });
  }

  async restartWorkers(): Promise<number> {
    const keys = [...this.bindings.keys()];
    await Promise.allSettled(keys.map((key) => this.dropBinding(key)));
    return keys.length;
  }

  get logger(): BridgeLogger {
    return this.options.logger;
  }

  get quota(): QuotaCache {
    return this.quotaCache;
  }

  get mode(): AgyExecutionMode {
    return this.currentMode;
  }

  get tier(): AcpTierInfo | undefined {
    return this.tierInfo;
  }

  get initializeInfo(): AcpInitializeResult | undefined {
    return this.lastInitInfo;
  }

  getModels(): readonly Model<Api>[] {
    return this.models;
  }

  setCachedModels(models: readonly Model<Api>[]): void {
    if (models.length > 0) {
      this.models = [...models];
    }
  }

  getActiveBinding(sessionKey?: string): SessionBinding | undefined {
    if (sessionKey) return this.bindings.get(sessionKey);
    // Return the most recently active binding
    let best: SessionBinding | undefined;
    for (const b of this.bindings.values()) {
      if (!b.dead && (!best || b.lastActiveAt > best.lastActiveAt)) {
        best = b;
      }
    }
    return best;
  }

  listBindings(): readonly SessionBinding[] {
    return [...this.bindings.values()];
  }

  getMirrorRegistryForActiveTurn(): MirrorRegistry {
    const active = this.getActiveBinding();
    if (active) return active.mirrorRegistry;
    return new MirrorRegistry(this.activeConfig.maxMirrorOutputBytes);
  }

  /**
   * Probes `agy acp --process-per-session` once to refresh the live model catalog,
   * exact per-model `thinkingLevelMap`, and account tier, then cleanly closes the probe session.
   */
  async refreshCatalog(signal?: AbortSignal): Promise<Model<Api>[]> {
    const cwd = this.options.getWorkingDirectory?.() ?? process.cwd();
    const transport = this.transportFactory({
      cwd,
      config: this.activeConfig,
      logger: this.options.logger,
      handlers: {},
    });

    try {
      const init = await transport.client.initialize(
        { name: "pi-acp-antigravity", version: "0.1.0" },
        signal,
      );
      this.lastInitInfo = init;

      const session = await transport.client.sessionNew({ cwd, mcpServers: [] }, signal);
      this.captureSessionMetadata(session);

      try {
        await transport.client.sessionClose({ sessionId: session.sessionId }, signal);
      } catch {
        // ignore close errors on ephemeral probe
      }

      const discovered = buildPiModelsFromAcpSession(session, this.contextWindowByModel);
      if (discovered.length > 0) {
        this.models = discovered;
      }
      return this.models;
    } finally {
      await transport.dispose();
    }
  }

  /**
   * Changes the active execution mode (`default`, `accept-edits`, `auto`, `plan`)
   * and live-syncs any warm ACP sessions via `session/set_config_option`.
   */
  async setMode(mode: AgyExecutionMode): Promise<void> {
    this.currentMode = mode;
    await Promise.allSettled(
      [...this.bindings.values()]
        .filter((b) => !b.dead)
        .map(async (binding) => {
          await binding.client.setConfigOption({
            sessionId: binding.acpSessionId,
            configId: "mode",
            value: mode,
          });
          binding.mode = mode;
        }),
    );
  }

  /**
   * Forks the warm ACP session natively using `session/fork` (verified supported on agy 1.5.32)
   * and immediately re-syncs `model`, `thought_level`, and `mode` (fixing agy's fork reset quirk).
   */
  async forkSession(
    sourceKey: string,
    newKey: string,
    signal?: AbortSignal,
  ): Promise<SessionAnchor | undefined> {
    const source = this.bindings.get(sourceKey);
    if (!source || source.dead) return undefined;

    const mcpServers = source.mcpServer ? [source.mcpServer.toAcpServerConfig()] : [];
    const forked = await source.client.sessionFork(
      {
        sessionId: source.acpSessionId,
        cwd: source.cwd,
        mcpServers,
      },
      signal,
    );

    // Mandatory post-fork config re-sync (agy 1.5.32 resets fork defaults to gemini-4-neon/high/default)
    await this.syncSessionConfig(
      source.client,
      forked.sessionId,
      source.modelId,
      source.thoughtLevel,
      source.mode,
      signal,
    );

    const forkedAnchor: SessionAnchor = {
      version: CURRENT_ANCHOR_VERSION,
      acpSessionId: forked.sessionId,
      forkedFromSessionId: source.acpSessionId,
      cwd: source.cwd,
      modelId: source.modelId,
      ...(source.thoughtLevel ? { thoughtLevel: source.thoughtLevel } : {}),
      mode: source.mode,
      turnCount: source.anchor?.turnCount ?? 0,
      ...(source.anchor?.lastResponseId ? { lastResponseId: source.anchor.lastResponseId } : {}),
      lastMessageFingerprint: source.anchor?.lastMessageFingerprint ?? "",
      mcpFingerprint: source.mcpFingerprint,
      ...(source.contextFingerprint ? { contextFingerprint: source.contextFingerprint } : {}),
      // A native `session/fork` copies Antigravity's history, directives included.
      ...(source.deliveredDirectives.size > 0
        ? { directiveFingerprints: [...source.deliveredDirectives] }
        : {}),
      updatedAt: Date.now(),
    };

    // Update source binding or hand off anchor for the new Pi branch
    if (newKey === sourceKey) {
      source.acpSessionId = forked.sessionId;
      source.coordinator.setAcpSessionId(forked.sessionId);
      source.anchor = forkedAnchor;
    }

    this.options.onAnchorUpdate?.(forkedAnchor);
    return forkedAnchor;
  }

  /**
   * Main Pi provider `streamSimple` implementation.
   */
  stream(
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions & { streamKind?: StreamKind },
  ): AssistantMessageEventStream {
    const desiredThought = resolveAcpThoughtLevel(model, options?.reasoning);
    const writer = new PiEventWriter({
      model,
      providerThinkingLevel: desiredThought,
    });

    const policy = evaluateStreamPolicy(
      options,
      this.options.getHostSessionId?.(),
      this.options.hostMarksMainTurns ?? false,
    );
    if (!policy.allowed) {
      const ref = this.activeConfig.compactionModel;
      const delegated = delegateAuxiliaryStream(
        this.options.getModelRegistry?.(),
        ref,
        context,
        options,
      );
      if (delegated.ok) {
        // warn, not info: info is debug-gated, and a request answered by a different
        // provider must leave a trace in the default log.
        this.options.logger.warn(
          "stream.auxiliary_delegated",
          `Auxiliary request answered by ${delegated.ref} instead of Antigravity (${policy.reason})`,
        );
        return delegated.stream;
      }
      queueMicrotask(() => {
        writer.fail(
          new BridgeError(
            "auxiliary_not_supported",
            `${policy.error!.message} No summary model answered it: ${delegated.reason} Run /agy setup or /agy set compactionModel <provider/modelId>.`,
            {
              retryable: false,
              details: { ...policy.error!.details, compactionModel: ref },
            },
          ),
          false,
        );
      });
      return writer.stream;
    }

    void this.driveStream(writer, model, context, options, desiredThought).catch((err) => {
      if (!writer.isFinished) {
        const isAbort =
          options?.signal?.aborted === true ||
          (err instanceof BridgeError && err.code === "aborted");
        writer.fail(err, isAbort);
      }
    });

    return writer.stream;
  }

  /** The host's session id as the bridge sees it; undefined means fork detection is inactive. */
  get hostSessionId(): string | undefined {
    return this.options.getHostSessionId?.();
  }

  /**
   * Pi's agent run ended while an ACP turn is still open. Neither host re-enters the
   * provider after an abort, so without this the Antigravity turn keeps running
   * server-side and its output surfaces against the next prompt.
   */
  abortOrphanedTurns(reason: string): number {
    let aborted = 0;
    for (const binding of this.bindings.values()) {
      if (binding.dead || !binding.coordinator.hasPendingContinuation) continue;
      binding.coordinator.abortActiveTurn(reason);
      aborted += 1;
    }
    if (aborted > 0) {
      this.options.logger.warn(
        "session.orphaned_turn_aborted",
        `Pi's run ended with ${aborted} Antigravity turn(s) still open: ${reason}`,
      );
    }
    return aborted;
  }

  async dropBinding(key: string): Promise<void> {
    const binding = this.bindings.get(key);
    if (!binding) return;
    this.bindings.delete(key);
    binding.dead = true;
    binding.coordinator.dispose();
    try {
      if (!binding.client.isClosed) {
        await Promise.race([
          binding.client.sessionClose({ sessionId: binding.acpSessionId }).catch(() => undefined),
          new Promise<void>((r) => setTimeout(r, 1000).unref?.()),
        ]);
      }
    } catch {
      // ignore close errors
    }
    await Promise.allSettled([
      binding.mcpServer?.close() ?? Promise.resolve(),
      binding.transport.dispose(),
    ]);
  }

  async releaseIdleBindings(nowMs = Date.now()): Promise<number> {
    let released = 0;
    for (const [key, binding] of [...this.bindings]) {
      if (binding.dead) {
        await this.dropBinding(key);
        released += 1;
        continue;
      }
      if (binding.coordinator.isTurnActive) continue;
      if (this.options.tasksWidget?.hasActiveBackgroundWork()) continue;
      if (nowMs - binding.lastActiveAt >= this.activeConfig.idleReleaseMs) {
        this.options.logger.info("session.idle_release", `Releasing idle worker for ${key}`);
        await this.dropBinding(key);
        released += 1;
      }
    }
    return released;
  }

  async shutdown(): Promise<void> {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
    }
    await Promise.allSettled([...this.bindings.keys()].map((key) => this.dropBinding(key)));
  }

  private async driveStream(
    writer: PiEventWriter,
    model: Model<Api>,
    context: Context,
    options: (SimpleStreamOptions & { streamKind?: StreamKind }) | undefined,
    desiredThought: string | undefined,
  ): Promise<void> {
    const signal = options?.signal;
    const sessionKey = options?.sessionId ?? "default";
    const cwd = this.options.getWorkingDirectory?.() ?? process.cwd();
    const tail = extractContextTail(context.messages);

    // 1. Continuation of an active or buffered in-flight turn (tool results or mid-turn steering!)
    // A continuation only makes sense while the ACP turn is genuinely live. An orphaned
    // turn's buffered output must never be handed back as the answer to a new prompt -
    // doing so also means the new prompt is never sent to Antigravity at all.
    const existing = this.bindings.get(sessionKey);
    const canContinue =
      existing !== undefined &&
      !existing.dead &&
      existing.coordinator.hasPendingContinuation &&
      (existing.coordinator.isTurnActive || tail.trailingUsers.length === 0);
    if (!canContinue && existing && !existing.dead && existing.coordinator.hasPendingContinuation) {
      this.options.logger.warn(
        "session.stale_turn_discarded",
        "Discarding buffered output from a turn that is no longer active so the new prompt is sent",
        { sessionKey },
      );
      existing.coordinator.abortActiveTurn("Superseded by a new user prompt");
    }
    if (canContinue && existing) {
      existing.lastActiveAt = Date.now();
      let steeringBlocks =
        tail.trailingUsers.length > 0 ? mergeUserMessagesToAcpBlocks(tail.trailingUsers) : [];
      if (steeringBlocks.length > 0 && existing.coordinator.isTurnActive) {
        if (isBackgroundNotesOnly(tail.trailingUsers)) {
          // Steering cancels the running ACP turn, which also stops every native agy
          // subagent and resolves pending permissions as "denied". A background memory
          // note is not a redirect, so it waits for the next prompt instead. Loop guards
          // and reminders still steer: the model has to see those now.
          existing.deferredInjected.push(...steeringBlocks);
          steeringBlocks = [];
          this.options.logger.info(
            "turn.background_note_deferred",
            "Held a background note that arrived mid-turn for the next prompt instead of cancelling the turn",
            { sessionKey },
          );
        } else {
          this.options.logger.warn(
            "turn.steering_cancel",
            "Mid-turn steering cancels the running Antigravity turn, including any native agy subagents it started",
            { sessionKey },
          );
        }
      }
      existing.coordinator.continueSlice(writer, tail.toolResults, steeringBlocks, signal);
      this.commitAnchorOnSliceFinish(existing, writer, [...context.messages]);
      return;
    }

    // 2. Starting a new turn: verify there is user input to send
    if (tail.trailingUsers.length === 0) {
      writer.fail(
        new BridgeError("protocol_error", "No user prompt found in Pi context to send to Antigravity."),
        false,
      );
      return;
    }

    // 3. Classify Pi tools for Hybrid (`1A`) MCP bridging
    const piTools = extractPiTools(context);
    const classified =
      this.activeConfig.toolMode === "native"
        ? { bridged: [], excludedNative: [], omissions: [], fingerprint: "disabled" }
        : classifyHybridTools(piTools, {
            mode: this.activeConfig.toolMode,
            extraExclude: this.activeConfig.mcpExcludeTools,
            includeOnly: this.activeConfig.mcpIncludeOnlyTools,
          });

    // 4. Divergence check against persisted or in-memory anchor
    const storedAnchor = existing?.anchor ?? (await this.options.getPersistedAnchor?.());

    // An anchor written by a different Pi session (a `/fork`, or a transcript copied
    // into a new session) still validates, so it would both pass the divergence check
    // and resume the ACP session that still holds the turns the fork dropped.
    const hostSessionId = this.options.getHostSessionId?.();
    const anchorIsOurs =
      storedAnchor !== undefined &&
      (storedAnchor.piSessionId === undefined ||
        hostSessionId === undefined ||
        storedAnchor.piSessionId === hostSessionId);
    if (storedAnchor && !anchorIsOurs) {
      this.options.logger.warn(
        "session.anchor_foreign",
        "Anchor belongs to another Pi session (fork or copied transcript); starting a fresh Antigravity session",
        { sessionKey, anchorSession: storedAnchor.acpSessionId },
      );
    }
    const persistedAnchor = anchorIsOurs ? storedAnchor : undefined;

    const divergence = checkHistoryDivergence(context.messages, persistedAnchor);
    if (divergence.status === "diverged") {
      this.options.logger.warn("session.diverged", divergence.reason, {
        sessionKey,
        expectedFingerprint: persistedAnchor?.lastMessageFingerprint,
        expectedResponseId: persistedAnchor?.lastResponseId,
        detail: divergence.detail,
      });
      writer.fail(new BridgeError("session_diverged", divergence.reason, { retryable: false }), false);
      return;
    }

    // 5. Ensure warm worker + ACP session (create or resume)
    const resumeSessionId =
      existing && !existing.dead
        ? existing.acpSessionId
        : persistedAnchor
          ? persistedAnchor.acpSessionId
          : storedAnchor
            ? undefined
            : findLatestAcpSessionIdFromMessages(context.messages);

    const binding = await this.ensureBinding({
      key: sessionKey,
      cwd,
      modelId: model.id,
      thoughtLevel: desiredThought,
      classified,
      resumeSessionId,
      initialTurnNumber: resumeSessionId
        ? highestTurnForAcpSession(context.messages, resumeSessionId)
        : 0,
      signal,
    });

    binding.lastActiveAt = Date.now();
    binding.lastCatalog = classified;

    if (
      binding.contextFingerprint === undefined &&
      persistedAnchor?.contextFingerprint &&
      persistedAnchor.acpSessionId === binding.acpSessionId
    ) {
      binding.contextFingerprint = persistedAnchor.contextFingerprint;
    }
    if (
      binding.deliveredDirectives.size === 0 &&
      persistedAnchor?.directiveFingerprints &&
      persistedAnchor.acpSessionId === binding.acpSessionId
    ) {
      for (const fp of persistedAnchor.directiveFingerprints) binding.deliveredDirectives.add(fp);
    }

    // 6. Sync model, thinking level, and mode if changed
    await this.syncBindingConfigIfNeeded(binding, model.id, desiredThought, this.currentMode, signal);

    // 7. Start the ACP turn with ONLY the new user message blocks (text + images, zero replay!)
    const promptBlocks = mergeUserMessagesToAcpBlocks(tail.trailingUsers);

    // Directives already riding in this turn's own text count as delivered with it.
    const forwardedDirectives = extractDirectiveBlocks(collectUserText(tail.trailingUsers)).map(
      fingerprintDirective,
    );
    const carried = extractDirectiveBlocks(
      collectUserText(context.messages, tail.lastAssistantIndex),
    ).filter((block) => {
      const fp = fingerprintDirective(block);
      return !binding.deliveredDirectives.has(fp) && !forwardedDirectives.includes(fp);
    });
    const carriedText = formatCarriedDirectives(carried);
    if (carriedText) {
      promptBlocks.unshift({ type: "text", text: carriedText });
      this.options.logger.info(
        "turn.directives_carried",
        `Carried ${carried.map((b) => b.name).join(", ")} into an Antigravity session that never received it`,
        { sessionKey },
      );
    }
    const deliveredThisTurn = [...forwardedDirectives, ...carried.map(fingerprintDirective)];
    if (deliveredThisTurn.length > 0) binding.pendingDirectives = deliveredThisTurn;

    if (binding.deferredInjected.length > 0) {
      const held = binding.deferredInjected.splice(0);
      promptBlocks.unshift(...held);
      binding.pendingDeferredInjected = held;
    }

    const refreshedPolicy = this.pendingToolPolicy(binding, classified);
    if (refreshedPolicy) {
      promptBlocks.unshift({ type: "text", text: refreshedPolicy.text });
      binding.pendingToolPolicyFingerprint = refreshedPolicy.fingerprint;
      this.options.logger.info(
        "turn.tool_policy_refresh",
        "Pi's bridged toolset changed; re-stating the tool policy for this session",
        { sessionKey, tools: classified.bridged.length },
      );
    }

    const standingContext = this.pendingStandingContext(binding, context);
    if (standingContext) {
      promptBlocks.unshift({ type: "text", text: standingContext.text });
      binding.pendingContextFingerprint = standingContext.fingerprint;
      this.options.logger.info(
        "turn.context_blocks",
        `Delivered standing context (${standingContext.names.join(", ")}) to the ACP session`,
        { sessionKey, chars: standingContext.text.length },
      );
    }

    // Content-free shape of what the turn forwards, so a "my directive never arrived"
    // report can be traced to the tail rather than guessed at. Extension messages
    // (omo's `ulw` directive, steering reminders) reach Pi's provider already
    // converted to `user`, so they are counted here.
    this.options.logger.debug("turn.prompt_tail", "Forwarding new user content to Antigravity", {
      sessionKey,
      trailingUsers: tail.trailingUsers.length,
      toolResults: tail.toolResults.length,
      blocks: promptBlocks.length,
      textChars: promptBlocks.reduce(
        (sum, block) => sum + (block.type === "text" ? block.text.length : 0),
        0,
      ),
    });

    binding.coordinator.startTurn(writer, promptBlocks, signal);
    this.commitAnchorOnSliceFinish(binding, writer, [...context.messages]);
  }

  /**
   * Standing harness context (persona, agreements, memory, skills) is delivered as user
   * content once per ACP session, and again only when it changes - Antigravity keeps it
   * in its own server-side history, so re-sending every turn would waste the window.
   */
  /**
   * The policy rides on `session/new`, so a toolset that changes mid-session (an extension
   * loading or unloading) would leave Antigravity following a stale list of tool names.
   */
  private pendingToolPolicy(
    binding: SessionBinding,
    classified: ClassifiedBridgeCatalog,
  ): { text: string; fingerprint: string } | undefined {
    if (!this.activeConfig.toolPolicyPrompt) return undefined;
    if (binding.toolPolicyFingerprint === undefined) return undefined;
    if (binding.toolPolicyFingerprint === classified.fingerprint) return undefined;
    if (binding.pendingToolPolicyFingerprint === classified.fingerprint) return undefined;

    const text = buildToolPolicyAppend(classified.bridged, this.activeConfig.toolMode);
    if (!text) return undefined;
    return { text, fingerprint: classified.fingerprint };
  }

  private pendingStandingContext(
    binding: SessionBinding,
    context: Context,
  ): { text: string; fingerprint: string; names: string[] } | undefined {
    const names = this.activeConfig.contextBlocks;
    if (names.length === 0) return undefined;

    const blocks = extractSystemContextBlocks(
      collectSystemText(context.systemPrompt, context.messages),
      names,
    );
    if (blocks.length === 0) return undefined;

    const fingerprint = fingerprintContextBlocks(blocks);
    if (fingerprint === binding.contextFingerprint) return undefined;
    if (fingerprint === binding.pendingContextFingerprint) return undefined;

    const text = formatContextBlocks(blocks);
    if (!text) return undefined;

    return { text, fingerprint, names: blocks.map((block) => block.name) };
  }

  private commitAnchorOnSliceFinish(
    binding: SessionBinding,
    writer: PiEventWriter,
    messagesSnapshot: Context["messages"],
  ): void {
    void writer.stream.result().then((finalMsg) => {
      if (finalMsg.stopReason === "error" || finalMsg.stopReason === "aborted") {
        // The turn never landed, so anything it carried must be sent again.
        binding.pendingContextFingerprint = undefined;
        binding.pendingToolPolicyFingerprint = undefined;
        binding.pendingDirectives = undefined;
        if (binding.pendingDeferredInjected) {
          binding.deferredInjected.unshift(...binding.pendingDeferredInjected);
          binding.pendingDeferredInjected = undefined;
        }
        return;
      }
      binding.pendingDeferredInjected = undefined;
      if (binding.pendingDirectives) {
        for (const fp of binding.pendingDirectives) binding.deliveredDirectives.add(fp);
        binding.pendingDirectives = undefined;
      }
      if (binding.pendingContextFingerprint) {
        binding.contextFingerprint = binding.pendingContextFingerprint;
        binding.pendingContextFingerprint = undefined;
      }
      if (binding.pendingToolPolicyFingerprint) {
        binding.toolPolicyFingerprint = binding.pendingToolPolicyFingerprint;
        binding.pendingToolPolicyFingerprint = undefined;
      }
      const committedMessages = [...messagesSnapshot, finalMsg];
      const anchor: SessionAnchor = {
        version: CURRENT_ANCHOR_VERSION,
        acpSessionId: binding.acpSessionId,
        cwd: binding.cwd,
        modelId: binding.modelId,
        ...(binding.thoughtLevel ? { thoughtLevel: binding.thoughtLevel } : {}),
        mode: binding.mode,
        turnCount: binding.coordinator.currentTurnNumber,
        ...(finalMsg.responseId ? { lastResponseId: finalMsg.responseId } : {}),
        lastMessageFingerprint: fingerprintMessages(committedMessages),
        mcpFingerprint: binding.mcpFingerprint,
        ...(this.options.getHostSessionId?.()
          ? { piSessionId: this.options.getHostSessionId() }
          : {}),
        ...(binding.contextFingerprint ? { contextFingerprint: binding.contextFingerprint } : {}),
        ...(binding.deliveredDirectives.size > 0
          ? { directiveFingerprints: [...binding.deliveredDirectives] }
          : {}),
        updatedAt: Date.now(),
      };
      binding.anchor = anchor;
      this.options.onAnchorUpdate?.(anchor);
    });
  }

  private async ensureBinding(params: {
    key: string;
    cwd: string;
    modelId: string;
    thoughtLevel?: string;
    classified: ClassifiedBridgeCatalog;
    resumeSessionId?: string;
    initialTurnNumber?: number;
    signal?: AbortSignal;
  }): Promise<SessionBinding> {
    const existing = this.bindings.get(params.key);
    if (existing && !existing.dead && !existing.client.isClosed) {
      // Keep loopback MCP tool catalog synced cleanly
      if (existing.mcpServer && existing.mcpFingerprint !== params.classified.fingerprint) {
        existing.mcpServer.setTools(params.classified.bridged);
        existing.mcpFingerprint = params.classified.fingerprint;
      }
      return existing;
    }

    if (existing) {
      await this.dropBinding(params.key);
    }

    // Start per-binding loopback Hybrid MCP server if enabled
    let mcpServer: HybridMcpServer | undefined;
    let coordinatorRef: TurnCoordinator | undefined;

    if (this.activeConfig.toolMode !== "native") {
      mcpServer = new HybridMcpServer({
        preDetachMs: this.activeConfig.mcpPreDetachMs,
        progressIntervalMs: this.activeConfig.mcpProgressIntervalMs,
        logger: this.options.logger,
        ...(this.activeConfig.toolMode === "pi"
          ? { instructions: PI_MODE_MCP_INSTRUCTIONS }
          : {}),
        onToolCall: (invocation) => {
          if (!coordinatorRef) {
            return Promise.resolve({
              content: [{ type: "text", text: "Bridge coordinator is not ready yet." }],
              isError: true,
            });
          }
          return coordinatorRef.handleMcpToolCall(invocation);
        },
      });
      mcpServer.setTools(params.classified.bridged);
      await mcpServer.start();
    }

    const mirrorRegistry = new MirrorRegistry(this.activeConfig.maxMirrorOutputBytes);
    let bindingRef: SessionBinding | undefined;

    const transport = this.transportFactory({
      cwd: params.cwd,
      config: this.activeConfig,
      logger: this.options.logger,
      onStderrLine: (line) => {
        coordinatorRef?.inspectStderrLine(line);
      },
      handlers: {
        onSessionUpdate: (note) => {
          this.handleSessionUpdateMeta(note);
          coordinatorRef?.handleSessionUpdate(note);
        },
        onRequestPermission: (req) => {
          if (!coordinatorRef) return { outcome: { outcome: "cancelled" } };
          return coordinatorRef.handlePermissionRequest(req);
        },
        onCreateElicitation: (req) => {
          if (!coordinatorRef) return { action: "cancel" };
          return coordinatorRef.handleElicitationRequest(req);
        },
        onClose: (err) => {
          if (bindingRef) {
            bindingRef.dead = true;
            if (err) {
              this.options.logger.warn("acp.worker_closed", err.message, { key: params.key });
            }
          }
        },
      },
    });

    try {
      const init = await transport.client.initialize(
        { name: "pi-acp-antigravity", version: "0.1.0" },
        params.signal,
      );
      this.lastInitInfo = init;

      const mcpServers = mcpServer ? [mcpServer.toAcpServerConfig()] : [];
      let sessionState: AcpSessionStateResult;

      const policyAppend = this.activeConfig.toolPolicyPrompt
        ? buildToolPolicyAppend(params.classified.bridged, this.activeConfig.toolMode)
        : undefined;
      const sessionMeta = policyAppend
        ? { _meta: { antigravity: { systemPrompt: { append: policyAppend } } } }
        : {};
      if (policyAppend) {
        this.options.logger.debug(
          "acp.tool_policy",
          "Sending the bridged-tool policy as a supported prompt extension",
          { chars: policyAppend.length, tools: params.classified.bridged.length },
        );
      }

      if (params.resumeSessionId) {
        try {
          sessionState = await transport.client.sessionResume(
            { sessionId: params.resumeSessionId, cwd: params.cwd, mcpServers, ...sessionMeta },
            params.signal,
          );
        } catch (err) {
          this.options.logger.warn(
            "acp.resume_failed_fallback_new",
            `session/resume failed for ${params.resumeSessionId}; opening fresh session`,
            { error: err instanceof Error ? err.message : String(err) },
          );
          sessionState = await transport.client.sessionNew(
            { cwd: params.cwd, mcpServers, ...sessionMeta },
            params.signal,
          );
        }
      } else {
        sessionState = await transport.client.sessionNew(
          { cwd: params.cwd, mcpServers, ...sessionMeta },
          params.signal,
        );
      }

      this.captureSessionMetadata(sessionState);

      // Sync desired model, thought_level, and mode immediately
      await this.syncSessionConfig(
        transport.client,
        sessionState.sessionId,
        params.modelId,
        params.thoughtLevel,
        this.currentMode,
        params.signal,
      );

      coordinatorRef = new TurnCoordinator({
        acpSessionId: sessionState.sessionId,
        client: transport.client,
        mirrorRegistry,
        mcpServer,
        tasksWidget: this.options.tasksWidget,
        logger: this.options.logger,
        ...(params.initialTurnNumber ? { initialTurnNumber: params.initialTurnNumber } : {}),
        toolBatchDebounceMs: this.activeConfig.toolBatchDebounceMs,
        toolBatchMaxMs: this.activeConfig.toolBatchMaxMs,
        watchdogIdleMs: this.activeConfig.watchdogIdleMs,
        watchdogBusyMs: this.activeConfig.watchdogBusyMs,
        onUsageUpdate: (_used, size) => {
          if (typeof size === "number" && size > 0 && bindingRef) {
            this.contextWindowByModel.set(bindingRef.modelId, size);
          }
        },
      });

      const binding: SessionBinding = {
        key: params.key,
        cwd: params.cwd,
        transport,
        client: transport.client,
        mcpServer,
        mirrorRegistry,
        coordinator: coordinatorRef,
        acpSessionId: sessionState.sessionId,
        modelId: params.modelId,
        thoughtLevel: params.thoughtLevel,
        mode: this.currentMode,
        mcpFingerprint: params.classified.fingerprint,
        ...(policyAppend ? { toolPolicyFingerprint: params.classified.fingerprint } : {}),
        deliveredDirectives: new Set<string>(),
        deferredInjected: [],
        lastActiveAt: Date.now(),
        lastCatalog: params.classified,
        dead: false,
      };
      bindingRef = binding;
      this.bindings.set(params.key, binding);
      return binding;
    } catch (err) {
      await Promise.allSettled([
        mcpServer?.close() ?? Promise.resolve(),
        transport.dispose(),
      ]);
      throw err;
    }
  }

  private async syncBindingConfigIfNeeded(
    binding: SessionBinding,
    modelId: string,
    thoughtLevel: string | undefined,
    mode: AgyExecutionMode,
    signal?: AbortSignal,
  ): Promise<void> {
    if (binding.modelId !== modelId) {
      await binding.client.setConfigOption(
        { sessionId: binding.acpSessionId, configId: "model", value: modelId },
        signal,
      );
      binding.modelId = modelId;
      // Model switch may reset thought_level on the server; always re-apply thought_level right after
      if (thoughtLevel) {
        await binding.client.setConfigOption(
          { sessionId: binding.acpSessionId, configId: "thought_level", value: thoughtLevel },
          signal,
        );
        binding.thoughtLevel = thoughtLevel;
      }
    } else if (thoughtLevel && binding.thoughtLevel !== thoughtLevel) {
      await binding.client.setConfigOption(
        { sessionId: binding.acpSessionId, configId: "thought_level", value: thoughtLevel },
        signal,
      );
      binding.thoughtLevel = thoughtLevel;
    }

    if (binding.mode !== mode) {
      await binding.client.setConfigOption(
        { sessionId: binding.acpSessionId, configId: "mode", value: mode },
        signal,
      );
      binding.mode = mode;
    }
  }

  private async syncSessionConfig(
    client: AcpClient,
    sessionId: string,
    modelId: string,
    thoughtLevel: string | undefined,
    mode: AgyExecutionMode,
    signal?: AbortSignal,
  ): Promise<void> {
    if (modelId) {
      await client.setConfigOption({ sessionId, configId: "model", value: modelId }, signal);
    }
    if (thoughtLevel) {
      await client
        .setConfigOption({ sessionId, configId: "thought_level", value: thoughtLevel }, signal)
        .catch(() => {
          // Orchestrator models have no thought_level config option; tolerate cleanly.
        });
    }
    await client.setConfigOption({ sessionId, configId: "mode", value: mode }, signal);
  }

  private captureSessionMetadata(state: AcpSessionStateResult): void {
    if (state._meta?.antigravity?.tier) {
      this.tierInfo = state._meta.antigravity.tier;
    }
  }

  private handleSessionUpdateMeta(note: { update: { sessionUpdate: string; used?: number; size?: number } }): void {
    if (note.update.sessionUpdate === "usage_update" && typeof note.update.size === "number") {
      const active = this.getActiveBinding();
      if (active) {
        this.contextWindowByModel.set(active.modelId, note.update.size);
      }
    }
  }

  private startIdleReaper(): void {
    const interval = Math.min(60_000, Math.max(5_000, Math.floor(this.activeConfig.idleReleaseMs / 4)));
    this.idleTimer = setInterval(() => {
      void this.releaseIdleBindings();
    }, interval);
    this.idleTimer.unref?.();
  }
}

function extractPiTools(context: Context): Tool[] {
  try {
    const fromTranscript = getCurrentTools(context.messages);
    if (fromTranscript.length > 0) return fromTranscript;
  } catch {
    // Fallback if caller passed a legacy Context
  }
  return context.tools ? [...context.tools] : [];
}

/** Every message is background notes only: no typed words, no images, no reminders. */
function isBackgroundNotesOnly(users: readonly UserMessage[]): boolean {
  return (
    users.length > 0 &&
    users.every((user) => {
      if (Array.isArray(user.content) && user.content.some((part) => part.type !== "text")) {
        return false;
      }
      return isBackgroundNoteText(collectUserText([user]));
    })
  );
}
