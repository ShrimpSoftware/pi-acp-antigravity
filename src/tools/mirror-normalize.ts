import { generateDiffString } from "@earendil-works/pi-coding-agent";
import type {
  AcpToolCallUpdatePayload,
  AcpToolContentItem,
  AcpToolLocation,
} from "../acp/protocol.js";
import { sanitizeOneLine, sanitizeText, truncateUtf8 } from "../diagnostics/redact.js";
import { MCP_BRIDGE_SERVER_NAME, MCP_TOOL_PREFIX } from "../types.js";

export type MirrorToolName =
  | "agy_read"
  | "agy_edit"
  | "agy_write"
  | "agy_bash"
  | "agy_search"
  | "agy_subagent"
  | "agy_mcp"
  | "agy_tool"
  | "agy_permission"
  | "agy_question";

export const ALL_MIRROR_TOOL_NAMES: readonly MirrorToolName[] = [
  "agy_read",
  "agy_edit",
  "agy_write",
  "agy_bash",
  "agy_search",
  "agy_subagent",
  "agy_mcp",
  "agy_tool",
  "agy_permission",
  "agy_question",
];

export const MIRROR_TOOL_NAME_SET = new Set<string>(ALL_MIRROR_TOOL_NAMES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function firstNumber(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return val;
    }
  }
  return undefined;
}

/**
 * Detects ACP tool calls that belong to our own loopback `pi-bridge` MCP server
 * (including Antigravity's internal schema-discovery reads of `.../mcp/pi-bridge/*.json`).
 * These are suppressed from the mirror tool pipeline so Pi's own native tool card
 * remains the single clean source of truth.
 */
export function isInternalBridgeToolCall(payload: AcpToolCallUpdatePayload): boolean {
  const title = (payload.title ?? "").toLowerCase();
  const raw = isRecord(payload.rawInput) ? payload.rawInput : undefined;

  if (raw) {
    const serverName = firstString(raw, ["ServerName", "serverName", "server", "mcpServer"]);
    if (serverName?.toLowerCase() === MCP_BRIDGE_SERVER_NAME) return true;

    const toolName = firstString(raw, ["ToolName", "toolName", "tool", "name"]);
    if (toolName?.startsWith(MCP_TOOL_PREFIX)) return true;

    const absPath = firstString(raw, ["AbsolutePath", "path", "file_path", "filePath"]);
    if (absPath && /[/\\]mcp[/\\]pi-bridge(?:[/\\]|$)/i.test(absPath)) return true;
  }

  if (payload.locations?.some((loc) => /[/\\]mcp[/\\]pi-bridge(?:[/\\]|$)/i.test(loc.path))) {
    return true;
  }

  if (
    title.includes(`mcp_${MCP_BRIDGE_SERVER_NAME}_`) ||
    title.includes(`${MCP_BRIDGE_SERVER_NAME}/`) ||
    title.includes(`${MCP_BRIDGE_SERVER_NAME}:`) ||
    title.includes(`(${MCP_BRIDGE_SERVER_NAME})`)
  ) {
    return true;
  }

  return false;
}

export function classifyMirrorToolName(payload: AcpToolCallUpdatePayload): MirrorToolName {
  const kind = (typeof payload.kind === "string" ? payload.kind : "").toLowerCase();
  const title = (typeof payload.title === "string" ? payload.title : "").toLowerCase();
  const raw = isRecord(payload.rawInput) ? payload.rawInput : undefined;

  // Check explicit rawInput clues first for highest accuracy
  if (raw) {
    if (firstString(raw, ["CommandLine", "command", "cmd"])) return "agy_bash";
    if (firstString(raw, ["ServerName", "serverName", "mcpServer"]) && firstString(raw, ["ToolName", "toolName"])) {
      return "agy_mcp";
    }
    if ("CodeContent" in raw || "Overwrite" in raw) return "agy_write";
    if ("ReplacementContent" in raw || "ReplacementChunks" in raw || "TargetContent" in raw) {
      return "agy_edit";
    }
    if ("Subagents" in raw || ("Prompt" in raw && "TypeName" in raw)) {
      return "agy_subagent";
    }
  }

  // Classify by ACP standard `kind`
  switch (kind) {
    case "execute":
    case "terminal":
    case "shell":
      return "agy_bash";
    case "read":
      return "agy_read";
    case "edit":
    case "delete":
    case "move":
      if (/\bwrite\b|\bcreate\b/i.test(title) && !/\breplace\b|\bedit\b/i.test(title)) {
        return "agy_write";
      }
      return "agy_edit";
    case "search":
    case "fetch":
      return "agy_search";
    case "think":
    case "agent":
    case "subagent":
      return "agy_subagent";
    default:
      break;
  }

  // Fallback heuristics on title
  if (/\b(run_command|command|bash|shell|terminal)\b/i.test(title)) return "agy_bash";
  if (/\b(write_to_file|create file|write file)\b/i.test(title)) return "agy_write";
  if (/\b(replace_file|edit|patch|diff)\b/i.test(title)) return "agy_edit";
  if (/\b(view_file|read_file|view code|read )\b/i.test(title)) return "agy_read";
  if (/\b(grep|search|find_by_name|list_dir|web search|read url|fetch)\b/i.test(title)) return "agy_search";
  if (/\b(subagent|invoke_subagent|manage_subagents|browser_subagent)\b/i.test(title)) return "agy_subagent";
  if (/\bmcp\b/i.test(title)) return "agy_mcp";

  return "agy_tool";
}

export interface NormalizedMirrorArgs {
  acpToolCallId: string;
  title?: string;
  kind?: string;
  path?: string;
  startLine?: number;
  endLine?: number;
  command?: string;
  cwd?: string;
  query?: string;
  url?: string;
  server?: string;
  tool?: string;
  role?: string;
  summary?: string;
  locations?: AcpToolLocation[];
}

export function extractMirrorArgs(
  toolName: MirrorToolName,
  payload: AcpToolCallUpdatePayload,
): NormalizedMirrorArgs {
  const raw = isRecord(payload.rawInput) ? payload.rawInput : undefined;
  const firstLoc = payload.locations?.[0];
  const args: NormalizedMirrorArgs = {
    acpToolCallId: payload.toolCallId,
  };

  if (payload.title) {
    args.title = sanitizeOneLine(payload.title, 180);
  }
  if (payload.kind) {
    args.kind = sanitizeOneLine(payload.kind, 40);
  }
  if (payload.locations && payload.locations.length > 0) {
    args.locations = payload.locations.slice(0, 8).map((loc) => ({
      path: sanitizeOneLine(loc.path, 300),
      ...(typeof loc.line === "number" ? { line: loc.line } : {}),
    }));
  }

  const filePath =
    (raw &&
      firstString(raw, [
        "TargetFile",
        "AbsolutePath",
        "path",
        "Path",
        "file_path",
        "filePath",
        "SearchPath",
        "SearchDirectory",
        "DirectoryPath",
      ])) ||
    firstLoc?.path;

  if (filePath) args.path = sanitizeOneLine(filePath, 300);

  if (raw) {
    const startLine = firstNumber(raw, ["StartLine", "startLine", "offset", "line"]) ?? firstLoc?.line;
    const endLine = firstNumber(raw, ["EndLine", "endLine"]);
    if (startLine !== undefined) args.startLine = startLine;
    if (endLine !== undefined) args.endLine = endLine;

    const command = firstString(raw, ["CommandLine", "command", "cmd", "Input"]);
    if (command) args.command = sanitizeOneLine(command, 240);

    const cwd = firstString(raw, ["Cwd", "cwd"]);
    if (cwd) args.cwd = sanitizeOneLine(cwd, 200);

    const query = firstString(raw, ["Query", "query", "Pattern", "pattern", "SearchTerm"]);
    if (query) args.query = sanitizeOneLine(query, 200);

    const url = firstString(raw, ["Url", "url"]);
    if (url) args.url = sanitizeOneLine(url, 300);

    const server = firstString(raw, ["ServerName", "serverName", "server"]);
    if (server) args.server = sanitizeOneLine(server, 80);

    const mcpTool = firstString(raw, ["ToolName", "toolName"]);
    if (mcpTool) args.tool = sanitizeOneLine(mcpTool, 80);

    const role = firstString(raw, ["Role", "role", "TypeName", "Action", "action"]);
    if (role) args.role = sanitizeOneLine(role, 80);

    const summary = firstString(raw, ["Description", "description", "Instruction", "toolSummary", "toolAction"]);
    if (summary) args.summary = sanitizeOneLine(summary, 200);
  }

  // Ensure every call has a clear distinguishing summary even if rawInput is sparse
  if (!args.summary && toolName === "agy_tool" && typeof payload.rawInput === "string") {
    args.summary = sanitizeOneLine(payload.rawInput, 180);
  }

  return args;
}

export interface ExtractedMirrorContent {
  text: string;
  diff?: string;
  firstChangedLine?: number;
  diffPath?: string;
  truncated: boolean;
  originalBytes: number;
}

function extractDiffsAndText(content: readonly AcpToolContentItem[] | undefined): {
  textParts: string[];
  diff?: string;
  firstChangedLine?: number;
  diffPath?: string;
} {
  const textParts: string[] = [];
  let combinedDiff: string | undefined;
  let firstChangedLine: number | undefined;
  let diffPath: string | undefined;

  if (!Array.isArray(content)) {
    return { textParts };
  }

  for (const item of content.slice(0, 16)) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "diff" && typeof item.newText === "string") {
      const oldText = typeof item.oldText === "string" ? item.oldText : "";
      const filePath = typeof item.path === "string" ? sanitizeOneLine(item.path, 300) : "file";
      const result = generateDiffString(oldText, item.newText);
      if (result.diff) {
        combinedDiff = combinedDiff ? `${combinedDiff}\n${result.diff}` : result.diff;
        if (firstChangedLine === undefined && result.firstChangedLine !== undefined) {
          firstChangedLine = result.firstChangedLine;
        }
        if (!diffPath) diffPath = filePath;
      }
      textParts.push(`Edited ${filePath}`);
      continue;
    }

    if (item.type === "content" && isRecord(item.content)) {
      const block = item.content;
      if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        textParts.push(block.text);
      }
    }
  }

  return {
    textParts,
    ...(combinedDiff !== undefined ? { diff: combinedDiff } : {}),
    ...(firstChangedLine !== undefined ? { firstChangedLine } : {}),
    ...(diffPath !== undefined ? { diffPath } : {}),
  };
}

function stringifyRawOutput(rawOutput: unknown): string {
  if (typeof rawOutput === "string") return rawOutput;
  if (rawOutput === undefined || rawOutput === null) return "";
  if (isRecord(rawOutput)) {
    if (typeof rawOutput.output === "string") return rawOutput.output;
    if (typeof rawOutput.stdout === "string" || typeof rawOutput.stderr === "string") {
      return [rawOutput.stdout, rawOutput.stderr].filter((s): s is string => typeof s === "string" && s.length > 0).join("\n");
    }
    if (typeof rawOutput.error === "string") return rawOutput.error;
  }
  try {
    return JSON.stringify(rawOutput, null, 2);
  } catch {
    return String(rawOutput);
  }
}

export function extractMirrorContent(
  payload: AcpToolCallUpdatePayload,
  maxOutputBytes: number,
): ExtractedMirrorContent {
  const fromContent = extractDiffsAndText(payload.content);
  const rawText = fromContent.textParts.length > 0
    ? fromContent.textParts.join("\n")
    : stringifyRawOutput(payload.rawOutput);
  const sanitized = sanitizeText(rawText);
  const bounded = truncateUtf8(sanitized, maxOutputBytes);

  return {
    text: bounded.text,
    ...(fromContent.diff !== undefined ? { diff: sanitizeText(fromContent.diff) } : {}),
    ...(fromContent.firstChangedLine !== undefined ? { firstChangedLine: fromContent.firstChangedLine } : {}),
    ...(fromContent.diffPath !== undefined ? { diffPath: fromContent.diffPath } : {}),
    truncated: bounded.truncated,
    originalBytes: bounded.originalBytes,
  };
}
