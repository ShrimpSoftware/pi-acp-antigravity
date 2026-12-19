import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import type { AcpToolCallUpdatePayload } from "../acp/protocol.js";
import {
  classifyMirrorToolName,
  extractMirrorArgs,
  extractMirrorContent,
  type MirrorToolName,
  type NormalizedMirrorArgs,
} from "./mirror-normalize.js";

export interface MirrorToolDetails {
  acpToolCallId: string;
  toolName: MirrorToolName;
  status: "pending" | "in_progress" | "completed" | "failed";
  title?: string;
  path?: string;
  command?: string;
  query?: string;
  url?: string;
  diff?: string;
  firstChangedLine?: number;
  truncated?: boolean;
  originalBytes?: number;
  durationMs: number;
  isError: boolean;
}

export interface MirrorRecord {
  readonly acpToolCallId: string;
  readonly piToolCallId: string;
  readonly toolName: MirrorToolName;
  readonly startedAt: number;
  args: NormalizedMirrorArgs;
  status: "pending" | "in_progress" | "completed" | "failed";
  text: string;
  diff?: string;
  firstChangedLine?: number;
  truncated: boolean;
  originalBytes: number;
  finishedAt?: number;
  isError: boolean;
  onUpdate?: AgentToolUpdateCallback<MirrorToolDetails>;
  waiters: Array<{
    resolve: (result: AgentToolResult<MirrorToolDetails>) => void;
    reject: (error: Error) => void;
  }>;
}

function normalizeStatus(status: unknown): MirrorRecord["status"] {
  switch ((typeof status === "string" ? status : "").toLowerCase()) {
    case "completed":
    case "done":
      return "completed";
    case "failed":
    case "error":
    case "cancelled":
    case "canceled":
      return "failed";
    case "in_progress":
    case "running":
      return "in_progress";
    default:
      return "pending";
  }
}

function isTerminal(status: MirrorRecord["status"]): boolean {
  return status === "completed" || status === "failed";
}

/**
 * Coordinates live in-flight native Antigravity tools with Pi's mirror `execute()` lifecycle.
 * Handles both live streaming updates (`onUpdate`) and the early-finish race where
 * Antigravity completes a fast tool before Pi invokes `execute()`.
 */
export class MirrorRegistry {
  private readonly byAcpId = new Map<string, MirrorRecord>();
  private readonly byPiId = new Map<string, MirrorRecord>();
  private readonly maxOutputBytes: number;

  constructor(maxOutputBytes = 20 * 1024) {
    this.maxOutputBytes = maxOutputBytes;
  }

  get activeCount(): number {
    let count = 0;
    for (const rec of this.byAcpId.values()) {
      if (!isTerminal(rec.status)) count += 1;
    }
    return count;
  }

  /**
   * Registers or updates a native ACP tool call. Returns `{ isNew, record }` so the
   * TurnCoordinator knows whether to emit a new Pi `ToolCall` into the Outbox.
   */
  upsertFromAcp(
    payload: AcpToolCallUpdatePayload,
    allocatePiCallId: () => string,
  ): { isNew: boolean; record: MirrorRecord } {
    const existing = this.byAcpId.get(payload.toolCallId);
    const extracted = extractMirrorContent(payload, this.maxOutputBytes);
    const nextStatus = normalizeStatus(payload.status);

    if (!existing) {
      const toolName = classifyMirrorToolName(payload);
      const args = extractMirrorArgs(toolName, payload);
      const piToolCallId = allocatePiCallId();
      const now = Date.now();
      const record: MirrorRecord = {
        acpToolCallId: payload.toolCallId,
        piToolCallId,
        toolName,
        startedAt: now,
        args,
        status: nextStatus,
        text: extracted.text,
        ...(extracted.diff !== undefined ? { diff: extracted.diff } : {}),
        ...(extracted.firstChangedLine !== undefined ? { firstChangedLine: extracted.firstChangedLine } : {}),
        truncated: extracted.truncated,
        originalBytes: extracted.originalBytes,
        ...(isTerminal(nextStatus) ? { finishedAt: now } : {}),
        isError: nextStatus === "failed",
        waiters: [],
      };
      this.byAcpId.set(record.acpToolCallId, record);
      this.byPiId.set(record.piToolCallId, record);
      return { isNew: true, record };
    }

    // Merge richer fields from `tool_call_update`
    const updatedArgs = extractMirrorArgs(existing.toolName, payload);
    existing.args = {
      ...existing.args,
      ...Object.fromEntries(Object.entries(updatedArgs).filter(([, v]) => v !== undefined)),
      acpToolCallId: existing.acpToolCallId,
    };
    if (payload.status !== undefined && !isTerminal(existing.status)) {
      existing.status = nextStatus;
    }
    if (extracted.text.length > 0) {
      existing.text = extracted.text;
      existing.truncated = extracted.truncated;
      existing.originalBytes = extracted.originalBytes;
    }
    if (extracted.diff !== undefined) {
      existing.diff = extracted.diff;
      existing.firstChangedLine = extracted.firstChangedLine;
      if (extracted.diffPath && !existing.args.path) {
        existing.args.path = extracted.diffPath;
      }
    }
    if (isTerminal(existing.status)) {
      existing.finishedAt = Date.now();
      existing.isError = existing.status === "failed";
      const finalResult = this.buildResult(existing);
      const waiters = existing.waiters.splice(0, existing.waiters.length);
      for (const w of waiters) {
        w.resolve(finalResult);
      }
    } else if (existing.onUpdate) {
      existing.onUpdate(this.buildResult(existing));
    }

    return { isNew: false, record: existing };
  }

  /**
   * Called by Pi's mirror `ToolDefinition.execute()`.
   * Resolves immediately if already finished (early-finish race), otherwise streams live
   * updates through `onUpdate` until ACP marks the tool `completed`/`failed` or aborts.
   */
  awaitExecution(
    piToolCallId: string,
    acpToolCallId: string | undefined,
    signal: AbortSignal | undefined,
    onUpdate?: AgentToolUpdateCallback<MirrorToolDetails>,
  ): Promise<AgentToolResult<MirrorToolDetails>> {
    const record =
      this.byPiId.get(piToolCallId) ??
      (acpToolCallId ? this.byAcpId.get(acpToolCallId) : undefined);

    if (!record) {
      return Promise.resolve({
        content: [{ type: "text", text: "Native Antigravity tool already completed." }],
        details: {
          acpToolCallId: acpToolCallId ?? piToolCallId,
          toolName: "agy_tool",
          status: "completed",
          durationMs: 0,
          isError: false,
        },
      });
    }

    record.onUpdate = onUpdate;

    // Early-finish race: tool completed before Pi invoked execute()
    if (isTerminal(record.status)) {
      return Promise.resolve(this.buildResult(record));
    }

    if (signal?.aborted) {
      return Promise.resolve(this.buildAbortedResult(record));
    }

    // Push immediate current state so TUI/RPC shows live details right away
    if (onUpdate && (record.text.length > 0 || record.diff)) {
      onUpdate(this.buildResult(record));
    }

    return new Promise<AgentToolResult<MirrorToolDetails>>((resolve, reject) => {
      const waiter = { resolve, reject };
      record.waiters.push(waiter);

      if (signal) {
        const onAbort = () => {
          const idx = record.waiters.indexOf(waiter);
          if (idx !== -1) record.waiters.splice(idx, 1);
          resolve(this.buildAbortedResult(record));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  /**
   * Ensures every open mirror tool resolves cleanly when a turn ends, aborts, or errors.
   */
  settleAllOpen(outcome: "completed" | "failed", fallbackText?: string): void {
    const now = Date.now();
    for (const record of this.byAcpId.values()) {
      if (isTerminal(record.status)) continue;
      record.status = outcome;
      record.isError = outcome === "failed";
      record.finishedAt = now;
      if (!record.text && fallbackText) {
        record.text = fallbackText;
      }
      const result = this.buildResult(record);
      const waiters = record.waiters.splice(0, record.waiters.length);
      for (const w of waiters) {
        w.resolve(result);
      }
    }
  }

  clear(): void {
    this.settleAllOpen("failed", "Session closed.");
    this.byAcpId.clear();
    this.byPiId.clear();
  }

  private buildAbortedResult(record: MirrorRecord): AgentToolResult<MirrorToolDetails> {
    return {
      content: [{ type: "text", text: record.text || "Aborted." }],
      details: {
        acpToolCallId: record.acpToolCallId,
        toolName: record.toolName,
        status: "failed",
        title: record.args.title,
        path: record.args.path,
        command: record.args.command,
        query: record.args.query,
        url: record.args.url,
        diff: record.diff,
        firstChangedLine: record.firstChangedLine,
        truncated: record.truncated,
        originalBytes: record.originalBytes,
        durationMs: Date.now() - record.startedAt,
        isError: true,
      },
    };
  }

  private buildResult(record: MirrorRecord): AgentToolResult<MirrorToolDetails> {
    const fallbackText =
      record.text ||
      (record.diff
        ? `Edited ${record.args.path ?? "file"}`
        : record.isError
          ? `${record.args.title ?? record.toolName} failed`
          : `${record.args.title ?? record.toolName} (${record.status})`);

    return {
      content: [{ type: "text", text: fallbackText }],
      details: {
        acpToolCallId: record.acpToolCallId,
        toolName: record.toolName,
        status: record.status,
        title: record.args.title,
        path: record.args.path,
        command: record.args.command,
        query: record.args.query,
        url: record.args.url,
        diff: record.diff,
        firstChangedLine: record.firstChangedLine,
        truncated: record.truncated,
        originalBytes: record.originalBytes,
        durationMs: (record.finishedAt ?? Date.now()) - record.startedAt,
        isError: record.isError,
      },
    };
  }
}
