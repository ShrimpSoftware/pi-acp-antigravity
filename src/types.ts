export const PROVIDER_ID = "antigravity-bridge";
export const PROVIDER_NAME = "Antigravity (ACP)";
export const API_ID = "antigravity-acp" as const;
export const ANCHOR_ENTRY_TYPE = "antigravity-bridge:anchor";
export const MCP_BRIDGE_SERVER_NAME = "pi-bridge";
export const MCP_TOOL_PREFIX = "pi_";

export type AgyExecutionMode = "default" | "accept-edits" | "auto" | "plan";

export type HeadlessPermissionPolicy = "fail-closed" | "allow-safe";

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
  /** Enable Hybrid loopback MCP bridge for non-overlapping Pi/omo extension tools. */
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
}

export interface SessionAnchor {
  version: 1;
  acpSessionId: string;
  cwd: string;
  modelId: string;
  thoughtLevel?: string;
  mode: AgyExecutionMode;
  turnCount: number;
  lastMessageFingerprint: string;
  mcpFingerprint: string;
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
