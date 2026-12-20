import crypto from "node:crypto";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { AcpClient } from "../acp/client.js";
import type {
  AcpContentBlock,
  AcpCreateElicitationParams,
  AcpCreateElicitationResult,
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
  AcpSessionNotification,
  AcpSessionPromptResult,
  AcpTurnUsage,
} from "../acp/protocol.js";
import { PromptWatchdog } from "../acp/watchdog.js";
import type { BridgeLogger } from "../diagnostics/logger.js";
import { sanitizeText, truncateUtf8 } from "../diagnostics/redact.js";
import type { HybridMcpServer, McpCallToolResult, McpToolInvocation } from "../mcp/server.js";
import { QuotaRetryGuard } from "../stream/retry-guard.js";
import type { PiEventWriter } from "../stream/writer.js";
import { isInternalBridgeToolCall } from "../tools/mirror-normalize.js";
import type { MirrorRegistry } from "../tools/mirror-registry.js";
import type { TasksWidgetController } from "../tools/tasks-widget.js";
import { BridgeError } from "../types.js";
import { formatResponseId } from "./anchor.js";

type OutboxItem =
  | { kind: "thinking"; delta: string }
  | { kind: "text"; delta: string }
  | {
      kind: "tool_call";
      id: string;
      name: string;
      args: Record<string, unknown>;
      flushImmediately?: boolean;
    }
  | { kind: "usage"; used: number; size?: number }
  | {
      kind: "terminal_done";
      reason: "stop" | "length";
      rawStopReason?: string;
      usage?: AcpTurnUsage;
    }
  | { kind: "terminal_error"; error: Error; aborted: boolean };

interface ParkedMcpCall {
  readonly invocation: McpToolInvocation;
  readonly resolve: (result: McpCallToolResult) => void;
  readonly releaseWatchdog: () => void;
}

export interface PendingPermissionEntry {
  readonly id: string;
  readonly params: AcpRequestPermissionParams;
  readonly resolve: (result: AcpRequestPermissionResult) => void;
  readonly releaseWatchdog: () => void;
}

export interface PendingQuestionEntry {
  readonly id: string;
  readonly params: AcpCreateElicitationParams;
  readonly resolve: (result: AcpCreateElicitationResult) => void;
  readonly releaseWatchdog: () => void;
}

export interface TurnCoordinatorOptions {
  acpSessionId: string;
  client: AcpClient;
  mirrorRegistry: MirrorRegistry;
  mcpServer?: HybridMcpServer;
  tasksWidget?: TasksWidgetController;
  logger?: BridgeLogger;
  toolBatchDebounceMs: number;
  toolBatchMaxMs: number;
  watchdogIdleMs: number;
  watchdogBusyMs: number;
  maxMcpResultBytes?: number;
  onUsageUpdate?: (used: number, size?: number) => void;
  onTurnSettled?: (turnNumber: number) => void;
  /** Highest turn already present in the transcript for this ACP session. */
  initialTurnNumber?: number;
  /**
   * Answers a permission request or question without a Pi tool card, using the same
   * rules as the card. Used when no Pi slice is attached: Pi is then running the
   * turn's tool cards, often a native command still awaiting this very answer, so a
   * card queued for the next slice would never be shown.
   */
  resolveInteraction?: InteractionResolver;
}

export interface InteractionResolver {
  permission(params: AcpRequestPermissionParams): Promise<AcpRequestPermissionResult>;
  question(params: AcpCreateElicitationParams): Promise<AcpCreateElicitationResult>;
}

function mapToolResultToMcp(
  result: ToolResultMessage,
  maxBytes: number,
): McpCallToolResult {
  const blocks: McpCallToolResult["content"] = [];
  for (const part of result.content) {
    if (part.type === "text") {
      const bounded = truncateUtf8(part.text, maxBytes);
      blocks.push({ type: "text", text: bounded.text });
    } else if (part.type === "image") {
      blocks.push({
        type: "image",
        data: part.data,
        mimeType: part.mimeType,
      });
    }
  }
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: result.isError ? "Tool failed." : "Done." });
  }
  return {
    content: blocks,
    isError: result.isError,
  };
}

type ToolCallOutboxItem = Extract<OutboxItem, { kind: "tool_call" }>;

/**
 * senpi stops a run to compact with `CompactionAbortError` as the abort reason and
 * resumes it afterwards. The class is senpi's, so it is matched by name.
 */
export function isCompactionPause(reason: unknown): boolean {
  return reason instanceof Error && reason.name === "CompactionAbortError";
}

/** Text-only by construction: see `takesQueuedNotes`. */
function formatQueuedNotes(notes: readonly AcpContentBlock[]): string {
  const texts = notes.map((block) => (block.type === "text" ? block.text : "")).filter(Boolean);
  return [
    "<pi-queued-messages>",
    "These messages arrived in the user's session while you were working. They are not part of this tool's output. Read them now and act on them as you would on a message from the user.",
    "",
    texts.join("\n\n"),
    "</pi-queued-messages>",
  ].join("\n");
}

/**
 * Single-owner turn coordinator bridging Pi's slice-driven `streamSimple` loop to
 * Antigravity's continuous-turn ACP `session/prompt` stream.
 *
 * Key architecture guarantee:
 * A typed FIFO `outbox` buffers any ACP `thinking`, `text`, native `tool_call`,
 * permission, elicitation, OR Hybrid MCP `tools/call` that arrives while Pi is
 * executing the previous slice (`activeWriter === undefined`).
 * Nothing is ever dropped or rejected due to slice boundaries - enabling rock-solid
 * parallel native tools, parallel Pi MCP tools, and mixed native+MCP turns.
 */
export class TurnCoordinator {
  private readonly outbox: OutboxItem[] = [];
  private readonly parkedMcp = new Map<string, ParkedMcpCall>();
  private readonly pendingPermissions = new Map<string, PendingPermissionEntry>();
  private readonly pendingQuestions = new Map<string, PendingQuestionEntry>();
  private readonly retryGuard = new QuotaRetryGuard();
  private readonly maxMcpResultBytes: number;

  private activeWriter?: PiEventWriter;
  private activeSliceAbortCleanup?: () => void;
  private batchDebounceTimer?: ReturnType<typeof setTimeout>;
  private batchMaxTimer?: ReturnType<typeof setTimeout>;
  private watchdog?: PromptWatchdog;
  private turnActive = false;
  private turnEpoch?: number;
  private turnNumber: number;
  private sliceNumber = 0;
  private contextUsed = 0;
  private aborted = false;
  private disposed = false;
  /**
   * User content that arrived while the ACP turn was running. ACP cannot add a message
   * to a running turn, and cancelling it would also stop every native agy subagent, so
   * these wait for the main agent's next Pi tool result, or for the turn to end.
   */
  private readonly queuedNotes: AcpContentBlock[] = [];
  /** Tool calls handed to the current Pi slice, re-sent if that slice is dropped by a compaction pause. */
  private sliceToolCalls: ToolCallOutboxItem[] = [];
  /** Set while the host compacts mid-run; releases the watchdog hold taken for the pause. */
  private compactionPause?: () => void;
  /**
   * Taken once the turn starts native agy subagents. agy reports `invoke_subagent` as
   * completed when the subagent starts, and the main agent then waits for it in
   * silence, so without this the idle window would cancel the turn and the subagents.
   */
  private subagentHold?: () => void;
  private promptEpoch = 0;
  private acpSessionId: string;

  constructor(private readonly options: TurnCoordinatorOptions) {
    this.maxMcpResultBytes = options.maxMcpResultBytes ?? 128 * 1024;
    this.acpSessionId = options.acpSessionId;
    this.turnNumber = options.initialTurnNumber ?? 0;
  }

  /**
   * Points this coordinator at a new ACP session after native `session/fork`.
   * Everything the coordinator emits (prompts, cancels, responseIds, update
   * filters) must follow the forked session id or the fork is cosmetic.
   */
  setAcpSessionId(sessionId: string): void {
    this.acpSessionId = sessionId;
  }

  get isTurnActive(): boolean {
    return this.turnActive;
  }

  get hasPendingContinuation(): boolean {
    return this.turnActive || this.outbox.length > 0;
  }

  get currentTurnNumber(): number {
    return this.turnNumber;
  }

  get lastContextUsed(): number {
    return this.contextUsed;
  }

  takePendingPermission(id: string): PendingPermissionEntry | undefined {
    const entry = this.pendingPermissions.get(id);
    if (entry) this.pendingPermissions.delete(id);
    return entry;
  }

  takePendingQuestion(id: string): PendingQuestionEntry | undefined {
    const entry = this.pendingQuestions.get(id);
    if (entry) this.pendingQuestions.delete(id);
    return entry;
  }

  /**
   * Starts a brand-new ACP `session/prompt` turn and attaches the initial Pi slice writer.
   */
  startTurn(
    writer: PiEventWriter,
    promptBlocks: AcpContentBlock[],
    signal?: AbortSignal,
  ): void {
    // Every startTurn begins a new prompt generation, including calls that
    // return early below: the previous turn's in-flight prompt must be
    // invalidated even when this call never reaches ACP.
    const epoch = ++this.promptEpoch;
    // A turn that never starts must leave no continuation state behind: stale
    // buffered output would otherwise make the next Pi stream a phantom
    // continueSlice that never reaches ACP.
    this.outbox.length = 0;
    if (this.activeWriter && !this.activeWriter.isFinished) {
      this.activeWriter.fail(new BridgeError("aborted", "Superseded by a new turn"), true);
      this.detachWriter();
    }
    if (this.disposed) {
      writer.fail(new BridgeError("aborted", "Session closed"), true);
      return;
    }
    if (signal?.aborted) {
      writer.fail(new BridgeError("aborted", "Request aborted before starting turn"), true);
      return;
    }

    this.endCompactionPause();
    this.turnNumber += 1;
    this.sliceNumber = 1;
    this.turnActive = true;
    this.aborted = false;
    this.retryGuard.reset();
    this.options.mirrorRegistry.clear();

    writer.setResponseId(formatResponseId(this.acpSessionId, this.turnNumber, this.sliceNumber));
    this.attachWriter(writer, signal);

    if (this.options.mcpServer) {
      this.turnEpoch = this.options.mcpServer.beginTurnEpoch();
    }

    this.startWatchdog();
    this.options.tasksWidget?.setWorkingMessage("Antigravity thinking...");

    // Messages queued on a turn that was aborted or failed before delivering them.
    const leftover = this.queuedNotes.splice(0);
    void this.runAcpPrompt([...leftover, ...promptBlocks], epoch);
  }

  /**
   * Continues an in-flight ACP turn on a new Pi slice after Pi executed the previous
   * slice's mirror and/or Hybrid MCP tools.
   */
  continueSlice(
    writer: PiEventWriter,
    toolResults: readonly ToolResultMessage[],
    steeringBlocks: readonly AcpContentBlock[],
    signal?: AbortSignal,
  ): void {
    if (signal?.aborted) {
      if (isCompactionPause(signal.reason)) {
        this.pauseForCompaction();
        writer.fail(new BridgeError("aborted", "Paused to compact the conversation"), true);
      } else {
        this.abortActiveTurn("Aborted by user");
        writer.fail(new BridgeError("aborted", "Aborted by user"), true);
      }
      return;
    }
    this.endCompactionPause();

    // 1. Queue mid-turn user content first, so a message that arrives together with a
    //    tool result can ride on that very result.
    if (steeringBlocks.length > 0) {
      this.queuedNotes.push(...steeringBlocks);
      this.options.logger?.info(
        "turn.message_queued",
        "Queued a message that arrived mid-turn for the main agent's next tool result",
        { queued: this.queuedNotes.length },
      );
    }

    // 2. Deliver Pi's tool results to any parked Hybrid MCP promises
    this.resolveParkedMcpResults(toolResults);

    // 3. Normal continuation: attach the new Pi writer and immediately drain buffered Outbox
    this.sliceNumber += 1;
    writer.setResponseId(formatResponseId(this.acpSessionId, this.turnNumber, this.sliceNumber));
    this.attachWriter(writer, signal);
    this.watchdog?.noteActivity();
    this.drainOutbox();

    // If the ACP turn had already settled cleanly and no terminal event remained in outbox
    if (!this.turnActive && !writer.isFinished) {
      writer.done("stop");
      this.detachWriter();
    }
  }

  /**
   * Handles incoming ACP `session/update` notifications for this session.
   */
  handleSessionUpdate(notification: AcpSessionNotification): void {
    if (notification.sessionId !== this.acpSessionId) return;
    if (!this.turnActive && notification.update.sessionUpdate !== "usage_update") return;

    this.watchdog?.noteActivity();
    const update = notification.update;

    switch (update.sessionUpdate) {
      case "agent_thought_chunk": {
        if (update.content?.type === "text" && typeof update.content.text === "string") {
          this.enqueue({ kind: "thinking", delta: update.content.text });
        }
        return;
      }

      case "agent_message_chunk": {
        if (update.content?.type === "text" && typeof update.content.text === "string") {
          const check = this.retryGuard.feed(update.content.text);
          if (check.safeText) {
            this.enqueue({ kind: "text", delta: check.safeText });
          }
          if (check.detectedReason) {
            this.triggerQuotaKillSwitch(check.detectedReason);
          }
        }
        return;
      }

      case "tool_call":
      case "tool_call_update": {
        if (isInternalBridgeToolCall(update)) {
          // Suppress duplicate mirror cards for our own pi-bridge MCP calls & schema probes
          return;
        }
        this.watchdog?.noteToolState(update.toolCallId, update.status);
        const { isNew, record } = this.options.mirrorRegistry.upsertFromAcp(
          update,
          () => `agy_tc_${crypto.randomUUID().slice(0, 12)}`,
        );

        if (
          !this.subagentHold &&
          (record.toolName === "agy_subagent" || update.name === "send_message")
        ) {
          this.subagentHold = this.watchdog?.hold();
        }

        // Track subagent / background task activity in the widget controller
        if (record.toolName === "agy_subagent") {
          this.options.tasksWidget?.upsertTask({
            id: record.acpToolCallId,
            title: record.args.role || record.args.title || "Subagent",
            kind: "subagent",
            status: record.status,
            detail: record.args.summary,
          });
        }

        if (isNew) {
          this.options.tasksWidget?.setWorkingMessage(
            `Running ${record.args.title || record.toolName}...`,
          );
          this.enqueue({
            kind: "tool_call",
            id: record.piToolCallId,
            name: record.toolName,
            args: record.args as unknown as Record<string, unknown>,
          });
        }
        return;
      }

      case "plan": {
        if (Array.isArray(update.entries)) {
          this.options.tasksWidget?.updatePlan(update.entries);
        }
        return;
      }

      case "usage_update": {
        if (typeof update.used === "number" && update.used >= 0) {
          this.contextUsed = update.used;
          this.options.onUsageUpdate?.(update.used, update.size);
          if (this.turnActive) {
            this.enqueue({ kind: "usage", used: update.used, size: update.size });
          }
        }
        return;
      }

      default:
        return;
    }
  }

  /**
   * Inspects ACP stderr lines for inline 429 retry loops.
   */
  inspectStderrLine(line: string): void {
    if (!this.turnActive) return;
    const reason = this.retryGuard.inspectStderrLine(line);
    if (reason) {
      this.triggerQuotaKillSwitch(reason);
    }
  }

  /**
   * Called by HybridMcpServer when Antigravity invokes a bridged Pi extension tool.
   * Parks the HTTP request cleanly and enqueues a real Pi `ToolCall` into the Outbox —
   * EVEN IF the previous slice already closed! Zero dropped parallel siblings.
   */
  handleMcpToolCall(invocation: McpToolInvocation): Promise<McpCallToolResult> {
    if (!this.turnActive || this.aborted) {
      return Promise.resolve({
        content: [{ type: "text", text: "Turn is not active; cannot execute Pi tool." }],
        isError: true,
      });
    }

    return new Promise<McpCallToolResult>((resolve) => {
      const releaseWatchdog = this.watchdog?.hold() ?? (() => undefined);
      const parked: ParkedMcpCall = {
        invocation,
        resolve: (res) => {
          releaseWatchdog();
          resolve(res);
        },
        releaseWatchdog,
      };
      this.parkedMcp.set(invocation.callId, parked);

      invocation.signal.addEventListener(
        "abort",
        () => {
          const entry = this.parkedMcp.get(invocation.callId);
          if (entry) {
            this.parkedMcp.delete(invocation.callId);
            // The call was answered without running: if Pi has not picked it up yet,
            // drop it. Executing it later writes a result nobody is waiting for, which
            // can undo work Antigravity did after giving up on us.
            const queued = this.outbox.findIndex(
              (item) => item.kind === "tool_call" && item.id === invocation.callId,
            );
            if (queued !== -1) {
              this.outbox.splice(queued, 1);
              this.options.logger?.warn(
                "mcp.detached_call_dropped",
                `Dropped queued Pi tool ${invocation.piName}: its MCP request was already answered`,
              );
            }
            entry.resolve({
              content: [{ type: "text", text: "MCP request connection closed before tool finished." }],
              isError: true,
            });
          }
        },
        { once: true },
      );

      this.options.tasksWidget?.setWorkingMessage(`Running Pi tool ${invocation.piName}...`);
      this.enqueue({
        kind: "tool_call",
        id: invocation.callId,
        name: invocation.piName,
        args: invocation.arguments,
      });
    });
  }

  /**
   * Handles ACP `session/request_permission` by routing through the `agy_permission` mirror tool
   * so Pi/TUI/RPC renders and resolves it cleanly inside the turn.
   */
  handlePermissionRequest(
    params: AcpRequestPermissionParams,
  ): Promise<AcpRequestPermissionResult> {
    if (!this.turnActive || this.aborted) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }
    const direct = this.options.resolveInteraction;
    if (direct && !this.activeWriter) {
      this.options.logger?.info(
        "turn.permission_direct",
        "Answered a permission request directly: no Pi slice was attached to show it",
        { title: params.toolCall.title },
      );
      return this.whileHoldingWatchdog(direct.permission(params)).catch(
        (): AcpRequestPermissionResult => ({ outcome: { outcome: "cancelled" } }),
      );
    }
    const id = `agy_perm_${crypto.randomUUID().slice(0, 12)}`;
    return new Promise<AcpRequestPermissionResult>((resolve) => {
      const releaseWatchdog = this.watchdog?.hold() ?? (() => undefined);
      this.pendingPermissions.set(id, {
        id,
        params,
        resolve: (res) => {
          releaseWatchdog();
          resolve(res);
        },
        releaseWatchdog,
      });
      this.enqueue({
        kind: "tool_call",
        id,
        name: "agy_permission",
        args: {
          acpToolCallId: id,
          title: params.toolCall.title ?? "Permission request",
          kind: params.toolCall.kind,
          summary: params.options.map((o) => o.name).join(" / "),
        },
        flushImmediately: true,
      });
    });
  }

  /**
   * Handles ACP `elicitation/create` by routing through the `agy_question` mirror tool.
   */
  handleElicitationRequest(
    params: AcpCreateElicitationParams,
  ): Promise<AcpCreateElicitationResult> {
    if (!this.turnActive || this.aborted) {
      return Promise.resolve({ action: "cancel" });
    }
    const direct = this.options.resolveInteraction;
    if (direct && !this.activeWriter) {
      return this.whileHoldingWatchdog(direct.question(params)).catch(
        (): AcpCreateElicitationResult => ({ action: "cancel" }),
      );
    }
    const id = `agy_ask_${crypto.randomUUID().slice(0, 12)}`;
    return new Promise<AcpCreateElicitationResult>((resolve) => {
      const releaseWatchdog = this.watchdog?.hold() ?? (() => undefined);
      this.pendingQuestions.set(id, {
        id,
        params,
        resolve: (res) => {
          releaseWatchdog();
          resolve(res);
        },
        releaseWatchdog,
      });
      this.enqueue({
        kind: "tool_call",
        id,
        name: "agy_question",
        args: {
          acpToolCallId: id,
          title: "Question",
          summary: sanitizeText(params.message, 180),
        },
        flushImmediately: true,
      });
    });
  }

  /**
   * Cleanly aborts an in-flight turn across all 4 states without leaking promises or timers.
   */
  get isPausedForCompaction(): boolean {
    return this.compactionPause !== undefined;
  }

  /**
   * The host stopped its run only to compact the conversation and will resume it. The
   * ACP turn - and every native agy subagent it started - keeps running; its output
   * buffers in the outbox until the resumed run continues the turn.
   */
  pauseForCompaction(): void {
    if (!this.turnActive && this.outbox.length === 0 && !this.activeWriter) return;
    const writer = this.activeWriter;
    if (writer && !writer.isFinished) {
      // senpi drops an aborted message, and every tool call in it, from the resumed
      // context. Calls still waiting on an answer would otherwise wait forever.
      const unanswered = this.sliceToolCalls.filter(
        (item) =>
          this.parkedMcp.has(item.id) ||
          this.pendingPermissions.has(item.id) ||
          this.pendingQuestions.has(item.id),
      );
      this.outbox.unshift(...unanswered);
      this.clearBatchTimers();
      writer.fail(new BridgeError("aborted", "Paused to compact the conversation"), true);
      this.detachWriter();
    }
    if (!this.compactionPause) {
      // Compacting a long history can outlast the idle window; hold the watchdog on
      // its busy window so the pause itself never cancels the turn.
      this.compactionPause = this.watchdog?.hold() ?? (() => undefined);
      this.options.logger?.info(
        "turn.compaction_pause",
        "The host paused its run to compact; the Antigravity turn keeps running",
      );
    }
  }

  private whileHoldingWatchdog<T>(work: Promise<T>): Promise<T> {
    const release = this.watchdog?.hold() ?? (() => undefined);
    return work.finally(release);
  }

  private endCompactionPause(): void {
    this.compactionPause?.();
    this.compactionPause = undefined;
  }

  abortActiveTurn(reason = "Aborted by user"): void {
    this.endCompactionPause();
    if (!this.turnActive && !this.activeWriter) return;
    this.aborted = true;
    // The turn is dead: drop any buffered output so the next Pi stream starts
    // a real turn instead of draining leftovers as a phantom continuation.
    this.outbox.length = 0;
    this.clearBatchTimers();
    this.disposeWatchdog();

    this.options.client.cancel({ sessionId: this.acpSessionId });
    this.rejectAllParkedMcp(reason);
    this.cancelAllPendingInteractions();
    this.options.mirrorRegistry.settleAllOpen("failed", reason);
    this.options.tasksWidget?.settleOpenTasks("failed");

    if (this.turnEpoch !== undefined && this.options.mcpServer) {
      this.options.mcpServer.endTurnEpoch(this.turnEpoch);
      this.turnEpoch = undefined;
    }

    this.turnActive = false;
    this.options.tasksWidget?.clearTurnPlan();

    if (this.activeWriter && !this.activeWriter.isFinished) {
      this.activeWriter.fail(new BridgeError("aborted", reason), true);
    }
    this.detachWriter();
  }

  dispose(): void {
    this.disposed = true;
    this.abortActiveTurn("Session closed");
  }

  private async runAcpPrompt(promptBlocks: AcpContentBlock[], epoch: number): Promise<void> {
    try {
      const result: AcpSessionPromptResult = await this.options.client.prompt({
        sessionId: this.acpSessionId,
        prompt: promptBlocks,
      });

      // A newer turn has already started: this stale (usually cancelled) prompt
      // must never touch the live turn's writer or turn state.
      if (epoch !== this.promptEpoch) return;
      if (this.aborted) return;
      // The watchdog (or the quota guard) may already have cancelled and settled this
      // turn; agy then answers the cancel, and settling twice poisons the next turn.
      if (!this.turnActive) return;

      // Flush any trailing safe text buffered in the 429 guard
      const trailing = this.retryGuard.flush();
      if (trailing) {
        this.enqueue({ kind: "text", delta: trailing });
      }

      if (this.retryGuard.isTripped) return;

      // Settle any native mirror tools that never got an explicit terminal status frame
      this.options.mirrorRegistry.settleAllOpen("completed");
      this.options.tasksWidget?.settleOpenTasks("completed");

      const usage = result._meta?.antigravity?.turnUsage ?? result.usage;
      const reason: "stop" | "length" =
        result.stopReason === "max_tokens" ? "length" : "stop";

      if (result.stopReason === "cancelled") {
        this.finishTurnWithError(new BridgeError("aborted", "Antigravity cancelled turn"), true);
        return;
      }

      this.finishTurnCleanly(reason, result.stopReason, usage);
    } catch (err) {
      if (epoch !== this.promptEpoch) return;
      if (this.aborted) return;
      if (!this.turnActive) return;
      const error = err instanceof Error ? err : new Error(String(err));
      const isAbort = error instanceof BridgeError && error.code === "aborted";
      this.finishTurnWithError(error, isAbort);
    }
  }

  private triggerQuotaKillSwitch(detectedReason: string): void {
    if (this.aborted) return;
    this.options.logger?.warn("acp.quota_retry_spam_intercepted", detectedReason);
    this.options.client.cancel({ sessionId: this.acpSessionId });
    this.finishTurnWithError(
      new BridgeError(
        "quota_exhausted",
        `Antigravity quota/rate limit reached (${detectedReason}). Stopped retry loop; check '/agy usage'.`,
        { retryable: false, details: { intercepted: detectedReason } },
      ),
      false,
    );
  }

  private finishTurnCleanly(
    reason: "stop" | "length",
    rawStopReason: string | undefined,
    usage: AcpTurnUsage | undefined,
  ): void {
    // Messages that never reached the main agent: Pi already has them in history and
    // will not ask again, so the same Pi run continues with them as a follow-up prompt.
    if (this.queuedNotes.length > 0) {
      const notes = this.queuedNotes.splice(0);
      this.options.logger?.info(
        "turn.messages_followup",
        "The turn ended before the main agent's next tool result; sending queued messages as a follow-up prompt",
        { count: notes.length },
      );
      this.watchdog?.noteActivity();
      void this.runAcpPrompt(notes, ++this.promptEpoch);
      return;
    }
    this.disposeWatchdog();
    if (this.turnEpoch !== undefined && this.options.mcpServer) {
      this.options.mcpServer.endTurnEpoch(this.turnEpoch);
      this.turnEpoch = undefined;
    }
    this.turnActive = false;
    this.options.tasksWidget?.clearTurnPlan();
    this.options.onTurnSettled?.(this.turnNumber);

    this.enqueue({
      kind: "terminal_done",
      reason,
      rawStopReason,
      usage,
    });
  }

  private finishTurnWithError(error: Error, aborted: boolean): void {
    this.clearBatchTimers();
    this.disposeWatchdog();
    this.rejectAllParkedMcp(error.message);
    this.cancelAllPendingInteractions();
    this.options.mirrorRegistry.settleAllOpen("failed", error.message);
    this.options.tasksWidget?.settleOpenTasks("failed");
    if (this.turnEpoch !== undefined && this.options.mcpServer) {
      this.options.mcpServer.endTurnEpoch(this.turnEpoch);
      this.turnEpoch = undefined;
    }
    this.turnActive = false;
    this.options.tasksWidget?.clearTurnPlan();
    // Drop any queued tool_call/text items from the dead turn so a subsequent
    // continueSlice cannot execute rejected MCP tools or orphaned mirror calls.
    this.outbox.length = 0;

    this.enqueue({ kind: "terminal_error", error, aborted });
  }

  private enqueue(item: OutboxItem): void {
    this.outbox.push(item);
    this.drainOutbox();
  }

  private drainOutbox(): void {
    while (this.activeWriter && !this.activeWriter.isFinished && this.outbox.length > 0) {
      const item = this.outbox.shift()!;
      const writer = this.activeWriter;

      switch (item.kind) {
        case "thinking":
          if (this.batchDebounceTimer || this.batchMaxTimer) {
            this.outbox.unshift(item);
            this.flushToolSlice();
            return;
          }
          writer.thinking(item.delta);
          break;

        case "text":
          if (this.batchDebounceTimer || this.batchMaxTimer) {
            this.outbox.unshift(item);
            this.flushToolSlice();
            return;
          }
          writer.text(item.delta);
          break;

        case "usage":
          writer.updateUsage({ totalTokens: item.used });
          break;

        case "tool_call": {
          writer.toolCall(item.id, item.name, item.args);
          this.sliceToolCalls.push(item);
          const nextIsQueuedTool = this.outbox[0]?.kind === "tool_call";
          if (item.flushImmediately || (this.options.toolBatchDebounceMs === 0 && !nextIsQueuedTool)) {
            this.flushToolSlice();
          } else if (!nextIsQueuedTool) {
            this.scheduleToolSliceFlush();
          }
          break;
        }

        case "terminal_done": {
          // If a tool batch is already staged on this writer, keep terminal_done queued
          // so Pi executes the tools first and receives the clean stop on the follow-up slice!
          if (this.batchDebounceTimer || this.batchMaxTimer) {
            this.outbox.unshift(item);
            this.flushToolSlice();
            return;
          }
          if (item.usage) {
            writer.updateUsage({
              input: item.usage.inputTokens,
              output: item.usage.outputTokens,
              cacheRead: item.usage.cachedReadTokens,
              cacheWrite: item.usage.cachedWriteTokens,
              totalTokens: item.usage.totalTokens ?? (this.contextUsed > 0 ? this.contextUsed : undefined),
            });
          } else if (this.contextUsed > 0) {
            writer.updateUsage({ totalTokens: this.contextUsed });
          }
          writer.done(item.reason, item.rawStopReason);
          this.detachWriter();
          return;
        }

        case "terminal_error": {
          this.clearBatchTimers();
          writer.fail(item.error, item.aborted);
          this.detachWriter();
          return;
        }
      }
    }
  }

  private scheduleToolSliceFlush(): void {
    if (this.batchDebounceTimer) clearTimeout(this.batchDebounceTimer);
    this.batchDebounceTimer = setTimeout(() => {
      this.flushToolSlice();
    }, this.options.toolBatchDebounceMs);
    this.batchDebounceTimer.unref?.();

    if (!this.batchMaxTimer) {
      this.batchMaxTimer = setTimeout(() => {
        this.flushToolSlice();
      }, this.options.toolBatchMaxMs);
      this.batchMaxTimer.unref?.();
    }
  }

  private flushToolSlice(): void {
    this.clearBatchTimers();
    const writer = this.activeWriter;
    if (!writer || writer.isFinished) return;
    writer.done("toolUse");
    this.detachWriter();
  }

  private clearBatchTimers(): void {
    if (this.batchDebounceTimer) {
      clearTimeout(this.batchDebounceTimer);
      this.batchDebounceTimer = undefined;
    }
    if (this.batchMaxTimer) {
      clearTimeout(this.batchMaxTimer);
      this.batchMaxTimer = undefined;
    }
  }

  private attachWriter(writer: PiEventWriter, signal?: AbortSignal): void {
    this.detachWriter();
    this.activeWriter = writer;
    this.sliceToolCalls = [];
    if (signal) {
      const onAbort = () => {
        if (isCompactionPause(signal.reason)) {
          this.pauseForCompaction();
        } else {
          this.abortActiveTurn("Aborted by user");
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.activeSliceAbortCleanup = () => signal.removeEventListener("abort", onAbort);
    }
  }

  private detachWriter(): void {
    this.activeSliceAbortCleanup?.();
    this.activeSliceAbortCleanup = undefined;
    this.activeWriter = undefined;
  }

  private resolveParkedMcpResults(toolResults: readonly ToolResultMessage[]): void {
    for (const tr of toolResults) {
      const parked = this.parkedMcp.get(tr.toolCallId);
      if (!parked) continue;
      this.parkedMcp.delete(tr.toolCallId);
      const result = mapToolResultToMcp(tr, this.maxMcpResultBytes);
      if (this.takesQueuedNotes(parked.invocation)) {
        const notes = this.queuedNotes.splice(0);
        result.content = [...result.content, { type: "text", text: formatQueuedNotes(notes) }];
        this.options.logger?.info(
          "turn.messages_delivered",
          `Delivered ${notes.length} queued message(s) with the main agent's ${parked.invocation.piName} result`,
        );
      }
      parked.resolve(result);
    }
  }

  /**
   * Only the main agent receives queued messages: a native agy subagent's MCP calls
   * carry their own conversation id. Images cannot ride in a tool result, so a queue
   * holding one waits for the follow-up prompt instead.
   */
  private takesQueuedNotes(invocation: McpToolInvocation): boolean {
    if (this.queuedNotes.length === 0) return false;
    if (invocation.conversationId !== undefined && invocation.conversationId !== this.acpSessionId) {
      return false;
    }
    return this.queuedNotes.every((block) => block.type === "text");
  }

  private rejectAllParkedMcp(reason: string): void {
    for (const [, parked] of this.parkedMcp) {
      parked.resolve({
        content: [{ type: "text", text: reason }],
        isError: true,
      });
    }
    this.parkedMcp.clear();
  }

  private cancelAllPendingInteractions(): void {
    for (const [, perm] of this.pendingPermissions) {
      perm.resolve({ outcome: { outcome: "cancelled" } });
    }
    this.pendingPermissions.clear();
    for (const [, q] of this.pendingQuestions) {
      q.resolve({ action: "cancel" });
    }
    this.pendingQuestions.clear();
  }

  private startWatchdog(): void {
    this.disposeWatchdog();
    this.watchdog = new PromptWatchdog(
      this.options.watchdogIdleMs,
      this.options.watchdogBusyMs,
      ({ busy, timeoutMs }) => {
        const secs = Math.round(timeoutMs / 1000);
        const msg = busy
          ? `Antigravity ACP turn stalled for ${secs}s while a tool/permission was active.`
          : `Antigravity ACP turn produced no output for ${secs}s.`;
        this.options.logger?.error("acp.watchdog_timeout", msg, { busy, timeoutMs });
        this.options.client.cancel({ sessionId: this.acpSessionId });
        this.finishTurnWithError(
          new BridgeError("watchdog_timeout", msg, { retryable: false }),
          false,
        );
      },
      ({ silentMs }) => {
        const mins = Math.round(silentMs / 60_000);
        this.options.logger?.warn(
          "acp.busy_stall",
          `Antigravity tool/subagent silent for ${mins}m; still waiting.`,
          { silentMs },
        );
        this.options.tasksWidget?.setWorkingMessage(
          `Antigravity tool running, no updates for ${mins}m (still waiting)...`,
        );
      },
    );
    this.watchdog.arm();
  }

  private disposeWatchdog(): void {
    this.watchdog?.dispose();
    this.watchdog = undefined;
    this.subagentHold = undefined;
  }
}
