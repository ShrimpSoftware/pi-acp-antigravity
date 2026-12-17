import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  ALL_MIRROR_TOOL_NAMES,
  MIRROR_TOOL_NAME_SET,
  type MirrorToolName,
  type NormalizedMirrorArgs,
} from "./mirror-normalize.js";
import type { MirrorRegistry, MirrorToolDetails } from "./mirror-registry.js";
import { createMirrorToolRenderers } from "./renderers.js";

const MIRROR_PARAM_SCHEMA = {
  type: "object",
  properties: {
    acpToolCallId: { type: "string" },
    title: { type: "string" },
    kind: { type: "string" },
    path: { type: "string" },
    startLine: { type: "number" },
    endLine: { type: "number" },
    command: { type: "string" },
    cwd: { type: "string" },
    query: { type: "string" },
    url: { type: "string" },
    server: { type: "string" },
    tool: { type: "string" },
    role: { type: "string" },
    summary: { type: "string" },
  },
  additionalProperties: true,
} as const;

const MIRROR_LABELS: Record<MirrorToolName, string> = {
  agy_read: "Read",
  agy_edit: "Edit",
  agy_write: "Write",
  agy_bash: "Bash",
  agy_search: "Search",
  agy_subagent: "Subagent",
  agy_mcp: "MCP",
  agy_tool: "Tool",
  agy_permission: "Permission",
  agy_question: "Question",
};

export interface MirrorToolHandlers {
  getMirrorRegistry: () => MirrorRegistry;
  executePermission: (
    toolCallId: string,
    params: NormalizedMirrorArgs,
    signal: AbortSignal | undefined,
    ctx: ExtensionContext,
  ) => Promise<AgentToolResult<MirrorToolDetails>>;
  executeQuestion: (
    toolCallId: string,
    params: NormalizedMirrorArgs,
    signal: AbortSignal | undefined,
    ctx: ExtensionContext,
  ) => Promise<AgentToolResult<MirrorToolDetails>>;
}

/**
 * Registers typed mirror tools with `defaultActive: false` and no `promptSnippet`.
 * They are activated strictly while Antigravity is the selected provider and deactivated
 * immediately when switching to any other provider so zero mirror tools ever leak.
 */
export function registerMirrorTools(pi: ExtensionAPI, handlers: MirrorToolHandlers): void {
  for (const name of ALL_MIRROR_TOOL_NAMES) {
    const renderers = createMirrorToolRenderers(name);
    const definition: ToolDefinition<any, MirrorToolDetails> = {
      name,
      label: MIRROR_LABELS[name],
      description: `Mirrors native Antigravity ${MIRROR_LABELS[name].toLowerCase()} execution.`,
      parameters: MIRROR_PARAM_SCHEMA as any,
      defaultActive: false,
      renderCall: renderers.renderCall,
      renderResult: renderers.renderResult,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const typedParams = (params ?? {}) as NormalizedMirrorArgs;
        if (name === "agy_permission") {
          return handlers.executePermission(toolCallId, typedParams, signal, ctx);
        }
        if (name === "agy_question") {
          return handlers.executeQuestion(toolCallId, typedParams, signal, ctx);
        }
        return handlers
          .getMirrorRegistry()
          .awaitExecution(toolCallId, typedParams.acpToolCallId, signal, onUpdate);
      },
    };
    pi.registerTool(definition);
  }
}

/**
 * Keeps mirror tools active ONLY while `isAntigravityProvider` is true, preserving
 * the user's exact set of non-mirror active tools.
 */
export function syncMirrorToolActivation(
  pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">,
  isAntigravityProvider: boolean,
): void {
  const current = pi.getActiveTools();
  const nonMirror = current.filter((name) => !MIRROR_TOOL_NAME_SET.has(name));

  if (isAntigravityProvider) {
    const desired = [...nonMirror, ...ALL_MIRROR_TOOL_NAMES];
    const unchanged =
      desired.length === current.length && desired.every((name, idx) => current[idx] === name);
    if (!unchanged) {
      pi.setActiveTools(desired);
    }
  } else if (nonMirror.length !== current.length) {
    pi.setActiveTools(nonMirror);
  }
}
