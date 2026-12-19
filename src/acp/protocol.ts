import type { AgyExecutionMode } from "../types.js";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export interface AcpClientCapabilities {
  fs?: {
    readTextFile?: boolean;
    writeTextFile?: boolean;
  };
  terminal?: boolean;
}

export interface AcpInitializeParams {
  protocolVersion: 1;
  clientCapabilities: AcpClientCapabilities;
  clientInfo: {
    name: string;
    version: string;
  };
}

export interface AcpAuthMethod {
  id: string;
  name: string;
  description?: string;
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: {
    image?: boolean;
    audio?: boolean;
    embeddedContext?: boolean;
  };
  sessionCapabilities?: {
    resume?: Record<string, unknown>;
    close?: Record<string, unknown>;
    load?: Record<string, unknown>;
    list?: Record<string, unknown>;
    additionalDirectories?: Record<string, unknown>;
    fork?: Record<string, unknown>;
  };
  mcpCapabilities?: {
    http?: boolean;
    sse?: boolean;
  };
  auth?: {
    logout?: Record<string, unknown>;
  };
  _meta?: {
    antigravity?: {
      tier?: boolean;
      autoReview?: boolean;
      turnUsage?: boolean;
    };
  };
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities?: AcpAgentCapabilities;
  agentInfo?: {
    name: string;
    version?: string;
  };
  authMethods?: AcpAuthMethod[];
}

export interface AcpMcpServerHttp {
  type: "http";
  name: string;
  url: string;
  headers?: Array<{ name: string; value: string }>;
}

export interface AcpAvailableModel {
  modelId: string;
  name: string;
  description?: string;
}

export interface AcpModeInfo {
  id: AgyExecutionMode | string;
  name: string;
  description?: string;
}

export interface AcpConfigOptionValue {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type: "select" | string;
  currentValue: string;
  options: AcpConfigOptionValue[];
}

export interface AcpTierInfo {
  id?: string;
  name?: string;
  upgradeUri?: string;
}

export interface AcpSessionStateResult {
  sessionId: string;
  models?: {
    availableModels: AcpAvailableModel[];
    currentModelId?: string;
  };
  modes?: {
    currentModeId?: string;
    availableModes: AcpModeInfo[];
  };
  configOptions?: AcpConfigOption[];
  _meta?: {
    antigravity?: {
      tier?: AcpTierInfo;
    };
  };
}

/**
 * `_meta.antigravity.systemPrompt.append` is the official CLI's supported prompt
 * extension for host integrations. The Antigravity Additional Terms permit
 * "configuring it through supported customization and extension mechanisms (such as
 * custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt
 * extensions)". It adds guidance only: Antigravity keeps its own harness, its own
 * default components, and decides every tool call itself.
 */
export interface AcpSessionMeta {
  antigravity?: {
    systemPrompt?: { append?: string };
  };
}

export interface AcpSessionNewParams {
  cwd: string;
  mcpServers: AcpMcpServerHttp[];
  _meta?: AcpSessionMeta;
}

export interface AcpSessionResumeParams {
  sessionId: string;
  cwd: string;
  mcpServers: AcpMcpServerHttp[];
  _meta?: AcpSessionMeta;
}

export interface AcpSessionForkParams {
  sessionId: string;
  cwd: string;
  mcpServers: AcpMcpServerHttp[];
}

export interface AcpSessionCloseParams {
  sessionId: string;
}

export interface AcpSetConfigOptionParams {
  sessionId: string;
  configId: "model" | "thought_level" | "mode" | string;
  value: string;
}

export interface AcpSetConfigOptionResult {
  configOptions?: AcpConfigOption[];
}

export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string; uri?: string }
  | { type: "audio"; data: string; mimeType: string }
  | {
      type: "resource";
      resource: {
        uri: string;
        mimeType?: string;
        text?: string;
        blob?: string;
      };
    };

export interface AcpSessionPromptParams {
  sessionId: string;
  prompt: AcpContentBlock[];
}

export interface AcpTurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  totalTokens?: number;
}

export interface AcpSessionPromptResult {
  stopReason: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | string;
  usage?: AcpTurnUsage;
  _meta?: {
    antigravity?: {
      turnUsage?: AcpTurnUsage;
    };
    [key: string]: unknown;
  };
}

export interface AcpSessionCancelParams {
  sessionId: string;
}

export interface AcpToolLocation {
  path: string;
  line?: number;
}

export type AcpToolContentItem =
  | {
      type: "diff";
      path: string;
      oldText?: string | null;
      newText: string;
    }
  | {
      type: "content";
      content:
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
        | { type: string; [key: string]: unknown };
    }
  | {
      type: "terminal";
      terminalId: string;
    }
  | {
      type: string;
      [key: string]: unknown;
    };

export type AcpToolStatus = "pending" | "in_progress" | "completed" | "failed";

export interface AcpToolCallUpdatePayload {
  sessionUpdate: "tool_call" | "tool_call_update";
  toolCallId: string;
  title?: string;
  /** agy's own tool name, e.g. `invoke_subagent` or `send_message`. */
  name?: string;
  kind?: string;
  status?: AcpToolStatus | string;
  locations?: AcpToolLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: AcpToolContentItem[];
  _meta?: Record<string, unknown>;
}

export interface AcpPlanEntry {
  content: string;
  priority?: "high" | "medium" | "low" | string;
  status: "pending" | "in_progress" | "completed" | string;
}

export type AcpSessionUpdate =
  | {
      sessionUpdate: "agent_message_chunk";
      content: { type: "text"; text: string } | { type: string; [key: string]: unknown };
    }
  | {
      sessionUpdate: "agent_thought_chunk";
      content: { type: "text"; text: string } | { type: string; [key: string]: unknown };
    }
  | AcpToolCallUpdatePayload
  | {
      sessionUpdate: "plan";
      entries: AcpPlanEntry[];
    }
  | {
      sessionUpdate: "usage_update";
      used: number;
      size?: number;
      cost?: { amount: number; currency: string };
    }
  | {
      sessionUpdate: "config_option_update";
      configOptions: AcpConfigOption[];
    }
  | {
      sessionUpdate: "current_mode_update";
      currentModeId: string;
    }
  | {
      sessionUpdate: "available_commands_update";
      availableCommands: Array<{ name: string; description?: string }>;
    }
  | {
      sessionUpdate: "session_info_update";
      title?: string | null;
      updatedAt?: string | null;
    };

export interface AcpSessionNotification {
  sessionId: string;
  update: AcpSessionUpdate;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface AcpRequestPermissionParams {
  sessionId: string;
  toolCall: {
    toolCallId: string;
    title?: string;
    kind?: string;
    status?: string;
    locations?: AcpToolLocation[];
    rawInput?: unknown;
    content?: AcpToolContentItem[];
  };
  options: AcpPermissionOption[];
}

export interface AcpRequestPermissionResult {
  outcome:
    | { outcome: "selected"; optionId: string }
    | { outcome: "cancelled" };
}

export interface AcpElicitationSchema {
  type?: "object";
  properties?: Record<string, Record<string, unknown>>;
  required?: string[];
  [key: string]: unknown;
}

export interface AcpCreateElicitationParams {
  sessionId?: string;
  mode?: "form" | "url" | string;
  message: string;
  requestedSchema?: AcpElicitationSchema;
  url?: string;
}

export interface AcpCreateElicitationResult {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
}
