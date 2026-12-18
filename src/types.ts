export const PROVIDER_ID = "antigravity";
export const PROVIDER_NAME = "Antigravity (ACP)";
export const API_ID = "antigravity-acp" as const;
export const ANCHOR_ENTRY_TYPE = "antigravity-bridge:anchor";

/**
 * Anchor/fingerprint schema version. Version 1 anchors (written by <=0.1.3)
 * fingerprinted raw, hook-transformed messages and are NOT comparable to the
 * normalized v2 fingerprint, so they are treated leniently once and upgraded
 * on the next committed slice.
 */
export const CURRENT_ANCHOR_VERSION = 2;
export const MCP_BRIDGE_SERVER_NAME = "pi-bridge";
export const MCP_TOOL_PREFIX = "pi_";

export type AgyExecutionMode = "default" | "accept-edits" | "auto" | "plan";

export type HeadlessPermissionPolicy = "fail-closed" | "allow-safe";

/**
 * Which toolset answers a turn's tool calls. Antigravity always runs its own agent
 * loop and decides every call; this only changes which tools it is offered.
 * - `native`: no MCP bridge; Antigravity's built-in tools only.
 * - `hybrid`: bridge Pi's extension tools, leave file/shell tools native.
 * - `pi`: also bridge Pi's own read/write/edit/bash/grep/find/ls and subagent tools,
 *   with descriptions that mark them preferred. Native tools stay registered as a
 *   fallback, so Antigravity can still choose them.
 */
export type ToolMode = "native" | "hybrid" | "pi";

export type BridgeErrorCode =
  | "binary_not_found"
  | "auth_required"
  | "quota_exhausted"
  | "auxiliary_not_supported"
  | "session_diverged"
  | "protocol_error"
  | "frame_too_large"
  | "watchdog_timeout"
  | "worker_exited"
  | "aborted"
  | "invalid_config"
  | "mcp_error";

export class BridgeError extends Error {
  readonly code: BridgeErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: BridgeErrorCode,
    message: string,
    options?: {
      retryable?: boolean;
      cause?: unknown;
      details?: Record<string, unknown>;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "BridgeError";
    this.code = code;
    this.retryable = options?.retryable ?? false;
    this.details = options?.details;
  }
}

export interface BridgeConfig {
  /** Path or command name for the official unmodified `agy` binary. */
  agyBin: string;
  /** Execution mode synced via ACP `session/set_config_option` (`mode`). */
  mode: AgyExecutionMode;
  /** Policy when `session/request_permission` arrives without interactive UI (`!ctx.hasUI`). */
  headlessPermissionPolicy: HeadlessPermissionPolicy;
  /** Which toolset Antigravity is offered (`native` | `hybrid` | `pi`). */
  toolMode: ToolMode;
  /**
   * Send the bridged-tool policy via `_meta.antigravity.systemPrompt.append`, the official
   * CLI's supported prompt extension. Guidance only; the harness and its own tools are untouched.
   */
  toolPolicyPrompt: boolean;
  /**
   * Names of delimited blocks to lift out of Pi's system prompt (persona, agreements,
   * memory, skills) and re-send as user content once per ACP session. Empty disables it.
   * Pi's base prompt and tool documentation are never sent.
   */
  contextBlocks: readonly string[];
  /** @deprecated Legacy alias kept for existing configs: `false` means `toolMode: "native"`, `true` means `toolMode: "hybrid"`. */
  hybridMcp: boolean;
  /** Extra Pi tool names to exclude from Hybrid MCP bridging (in addition to built-in coding + mirror tools). */
  mcpExcludeTools: readonly string[];
  /** Optional allowlist override; if non-empty, only matching non-mirror tools are bridged. */
  mcpIncludeOnlyTools: readonly string[];
  /** Idle inactivity timeout (ms) before releasing a warm worker with no active background tasks. */
  idleReleaseMs: number;
  /** Watchdog timeout (ms) when waiting for model output with no active tool/permission/MCP call. */
  watchdogIdleMs: number;
  /** Watchdog timeout (ms) while an active tool, permission, or MCP call is in flight. */
  watchdogBusyMs: number;
  /** Pre-detach timeout (ms) for parked Pi MCP calls ahead of Antigravity's 180s hard MCP deadline. */
  mcpPreDetachMs: number;
  /** Keepalive `notifications/progress` interval (ms) for parked Pi MCP calls. */
  mcpProgressIntervalMs: number;
  /** Debounce window (ms) for coalescing parallel tool calls into a single Pi slice. */
  toolBatchDebounceMs: number;
  /** Hard ceiling (ms) for coalescing parallel tool calls before flushing the slice. */
  toolBatchMaxMs: number;
  /** Max ACP NDJSON frame size in bytes (default 32 MiB). */
  maxFrameBytes: number;
  /** Enable debug JSON-RPC & lifecycle trace logging. */
  debug: boolean;
  /** Custom log directory (defaults to ~/.pi/agent/antigravity-bridge/logs). */
  logDir: string;
  /** Maximum mirrored tool output bytes stored in Pi transcript. */
  maxMirrorOutputBytes: number;
  /** Additional workspace directories to pass via `--add-dir`. */
  additionalDirs: readonly string[];
  /** Disable Antigravity CLI telemetry (`--disable-telemetry`). */
  disableTelemetry: boolean;
  /**
   * Non-Antigravity model (`provider/modelId`) that writes compaction summaries.
   * Antigravity cannot serve stateless summary requests, so empty means "not set up yet".
   */
  compactionModel: string;
}

export interface SessionAnchor {
  version: 1 | 2;
  acpSessionId: string;
  /** Previous ACP session ID when this anchor was just created by native `session/fork`. */
  forkedFromSessionId?: string;
  cwd: string;
  modelId: string;
  thoughtLevel?: string;
  mode: AgyExecutionMode;
  turnCount: number;
  /** Exact `AssistantMessage.responseId` (`agy:<session>/<turn>.<slice>`) of the last committed slice. */
  lastResponseId?: string;
  lastMessageFingerprint: string;
  mcpFingerprint: string;
  /** Standing context blocks already delivered to this ACP session, so a resume does not repeat them. */
  contextFingerprint?: string;
  /** Pi session that owns this ACP session; a fork or copied transcript must not resume it. */
  piSessionId?: string;
  /** Directives (e.g. `<ultrawork-mode>`) this ACP session has already received. */
  directiveFingerprints?: string[];
  updatedAt: number;
}

export interface BackgroundTaskInfo {
  id: string;
  title: string;
  kind: "subagent" | "background" | "plan" | "tool";
  status: "pending" | "in_progress" | "completed" | "failed";
  detail?: string;
  startedAt: number;
  updatedAt: number;
}
