import path from "node:path";
import {
  getLanguageFromPath,
  highlightCode,
  renderDiff,
  type AgentToolResult,
  type Theme,
  type ToolRenderResultOptions,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import { formatReadLineRange } from "./pi-compat.js";
import type { MirrorToolName, NormalizedMirrorArgs } from "./mirror-normalize.js";
import type { MirrorToolDetails } from "./mirror-registry.js";

type MirrorRenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];

const COLLAPSED_PREVIEW_LINES = 10;

function formatRelPath(filePath: string | undefined, cwd: string): string {
  if (!filePath) return "";
  if (path.isAbsolute(filePath) && cwd) {
    const rel = path.relative(cwd, filePath);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel;
    }
  }
  return filePath;
}

function makeTextComponent(content: string, lastComponent: Component | undefined): Text {
  if (lastComponent instanceof Text) {
    lastComponent.setText(content);
    return lastComponent;
  }
  return new Text(content, 0, 0);
}

function extractResultText(result: AgentToolResult<MirrorToolDetails>): string {
  return result.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function renderCallLine(
  toolName: MirrorToolName,
  args: NormalizedMirrorArgs | undefined,
  theme: Theme,
  cwd: string,
): string {
  const a = args ?? ({} as NormalizedMirrorArgs);
  const relPath = formatRelPath(a.path, cwd);

  switch (toolName) {
    case "agy_read": {
      const range =
        a.startLine !== undefined
          ? formatReadLineRange(
              a.startLine,
              a.endLine !== undefined ? Math.max(1, a.endLine - a.startLine + 1) : undefined,
            )
          : "";
      const target = relPath || a.title || "file";
      return `${theme.fg("toolTitle", theme.bold("read"))} ${theme.fg("accent", target)}${range ? theme.fg("warning", range) : ""}`;
    }

    case "agy_edit": {
      const target = relPath || a.title || "file";
      return `${theme.fg("toolTitle", theme.bold("edit"))} ${theme.fg("accent", target)}`;
    }

    case "agy_write": {
      const target = relPath || a.title || "file";
      return `${theme.fg("toolTitle", theme.bold("write"))} ${theme.fg("accent", target)}`;
    }

    case "agy_bash": {
      const cmd = a.command || a.title || "command";
      return `${theme.fg("toolTitle", theme.bold("$"))} ${theme.fg("accent", cmd)}`;
    }

    case "agy_search": {
      const label = a.url ? "fetch" : "search";
      const subject = a.query || a.url || a.title || "";
      const scope = relPath ? theme.fg("muted", ` in ${relPath}`) : "";
      return `${theme.fg("toolTitle", theme.bold(label))} ${theme.fg("accent", subject)}${scope}`;
    }

    case "agy_subagent": {
      const role = a.role || a.title || "subagent";
      const desc = a.summary ? theme.fg("muted", ` - ${a.summary}`) : "";
      return `${theme.fg("toolTitle", theme.bold("subagent"))} ${theme.fg("accent", role)}${desc}`;
    }

    case "agy_mcp": {
      const target = a.server && a.tool ? `${a.server}/${a.tool}` : a.title || "mcp";
      return `${theme.fg("toolTitle", theme.bold("mcp"))} ${theme.fg("accent", target)}`;
    }

    case "agy_permission": {
      const desc = a.command || relPath || a.title || "action";
      return `${theme.fg("warning", theme.bold("permission"))} ${theme.fg("accent", desc)}`;
    }

    case "agy_question": {
      return `${theme.fg("accent", theme.bold("question"))} ${theme.fg("muted", a.summary || a.title || "input requested")}`;
    }

    default: {
      const title = a.title || "tool";
      const detail = a.summary || relPath || a.command || "";
      return `${theme.fg("toolTitle", theme.bold(title))}${detail ? ` ${theme.fg("muted", detail)}` : ""}`;
    }
  }
}

function renderResultBody(
  toolName: MirrorToolName,
  result: AgentToolResult<MirrorToolDetails>,
  options: ToolRenderResultOptions,
  theme: Theme,
  args: NormalizedMirrorArgs | undefined,
): string {
  const details = result.details;
  const text = extractResultText(result);

  if (options.isPartial) {
    if (details?.diff) {
      return renderDiff(details.diff, { filePath: details.path ?? args?.path });
    }
    if (text) {
      const lines = text.split("\n");
      const tail = lines.slice(-COLLAPSED_PREVIEW_LINES).join("\n");
      return theme.fg("toolOutput", tail);
    }
    return theme.fg("muted", "Running...");
  }

  // Real native diff rendering for edits / overwrites!
  if (details?.diff) {
    const rendered = renderDiff(details.diff, { filePath: details.path ?? args?.path });
    if (!options.expanded) {
      const lines = rendered.split("\n");
      if (lines.length > 24) {
        return `${lines.slice(0, 24).join("\n")}\n${theme.fg("muted", `... (${lines.length - 24} more diff lines)`)}`;
      }
    }
    return rendered;
  }

  if (!text.trim()) {
    return details?.isError ? theme.fg("error", "Failed") : theme.fg("muted", "Done");
  }

  // Syntax-highlighted code preview for read / write
  if ((toolName === "agy_read" || toolName === "agy_write") && (details?.path || args?.path)) {
    const filePath = details?.path ?? args?.path ?? "";
    const lang = getLanguageFromPath(filePath);
    const lines = text.split("\n");
    const visibleLines = options.expanded ? lines : lines.slice(0, COLLAPSED_PREVIEW_LINES);
    const code = visibleLines.join("\n");
    const highlighted = lang ? highlightCode(code, lang).join("\n") : theme.fg("toolOutput", code);
    const remaining = lines.length - visibleLines.length;
    return remaining > 0
      ? `${highlighted}\n${theme.fg("muted", `... (${remaining} more lines)`)}`
      : highlighted;
  }

  // Standard output (bash, search, subagent, mcp, tool)
  const lines = text.split("\n");
  if (!options.expanded && lines.length > COLLAPSED_PREVIEW_LINES) {
    const shown =
      toolName === "agy_bash"
        ? lines.slice(-COLLAPSED_PREVIEW_LINES)
        : lines.slice(0, COLLAPSED_PREVIEW_LINES);
    const hidden = lines.length - shown.length;
    const prefix = toolName === "agy_bash" ? `${theme.fg("muted", `... (${hidden} earlier lines)`)}\n` : "";
    const suffix = toolName === "agy_bash" ? "" : `\n${theme.fg("muted", `... (${hidden} more lines)`)}`;
    const color = details?.isError ? "error" : "toolOutput";
    return `${prefix}${theme.fg(color, shown.join("\n"))}${suffix}`;
  }

  return theme.fg(details?.isError ? "error" : "toolOutput", text);
}

export function createMirrorToolRenderers(toolName: MirrorToolName): ToolRenderers {
  return {
    renderCall(args: unknown, theme: Theme, context: MirrorRenderContext): Component {
      const line = renderCallLine(toolName, args as NormalizedMirrorArgs | undefined, theme, context.cwd);
      return makeTextComponent(line, context.lastComponent);
    },
    renderResult(
      result: AgentToolResult<unknown>,
      options: ToolRenderResultOptions,
      theme: Theme,
      context: MirrorRenderContext,
    ): Component {
      const body = renderResultBody(
        toolName,
        result as AgentToolResult<MirrorToolDetails>,
        options,
        theme,
        context.args as NormalizedMirrorArgs | undefined,
      );
      return makeTextComponent(body, context.lastComponent);
    },
  };
}
