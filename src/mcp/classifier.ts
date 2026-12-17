import crypto from "node:crypto";
import type { Tool } from "@earendil-works/pi-ai";
import { MIRROR_TOOL_NAME_SET } from "../tools/mirror-normalize.js";
import { MCP_TOOL_PREFIX } from "../types.js";
import { projectToolSchema, type JsonSchemaObject } from "./schema.js";

/**
 * Native coding tools handled directly by Antigravity's own harness in Hybrid (`1A`) mode.
 * Keeping these native preserves Antigravity's 1x standard quota path and strict Google ToS compliance.
 */
export const DEFAULT_NATIVE_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "edit",
  "write",
  "bash",
  "powershell",
  "grep",
  "find",
  "ls",
]);

export interface ProjectedBridgeTool {
  readonly mcpName: string;
  readonly piName: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
  readonly originalSchema: unknown;
}

export interface ToolOmission {
  readonly name: string;
  readonly reason: string;
}

export interface ClassifiedBridgeCatalog {
  readonly bridged: readonly ProjectedBridgeTool[];
  readonly excludedNative: readonly string[];
  readonly omissions: readonly ToolOmission[];
  readonly fingerprint: string;
}

export interface ClassifyOptions {
  extraExclude?: readonly string[];
  includeOnly?: readonly string[];
}

function makeMcpToolName(piName: string, usedNames: Set<string>): string | undefined {
  const sanitized = `${MCP_TOOL_PREFIX}${piName}`.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (!sanitized) return undefined;
  let candidate = sanitized.slice(0, 64);
  if (!usedNames.has(candidate)) {
    usedNames.add(candidate);
    return candidate;
  }
  // Collision fallback with short deterministic hash suffix
  const suffix = `_${crypto.createHash("sha256").update(piName).digest("hex").slice(0, 6)}`;
  candidate = `${sanitized.slice(0, 64 - suffix.length)}${suffix}`;
  if (usedNames.has(candidate)) return undefined;
  usedNames.add(candidate);
  return candidate;
}

/**
 * Classifies Pi's active toolset for Hybrid (`1A`) MCP bridging:
 * - Excludes built-in coding tools (handled natively by Antigravity)
 * - Excludes all internal `agy_*` mirror tools (never reflected back to Antigravity)
 * - Bridges all remaining Pi/omo extension tools (`todo`, `memory`, `t3_code`, `linear`, `codegraph`, `eval`, etc.)
 */
export function classifyHybridTools(
  piTools: readonly Tool[],
  options: ClassifyOptions = {},
): ClassifiedBridgeCatalog {
  const extraExclude = new Set(options.extraExclude ?? []);
  const includeOnly =
    options.includeOnly && options.includeOnly.length > 0 ? new Set(options.includeOnly) : undefined;

  const bridged: ProjectedBridgeTool[] = [];
  const excludedNative: string[] = [];
  const omissions: ToolOmission[] = [];
  const usedNames = new Set<string>();

  for (const tool of piTools) {
    if (!tool?.name) continue;
    // Never reflect mirror tools back into Antigravity
    if (MIRROR_TOOL_NAME_SET.has(tool.name)) continue;

    if (includeOnly) {
      if (!includeOnly.has(tool.name)) {
        excludedNative.push(tool.name);
        continue;
      }
    } else if (DEFAULT_NATIVE_EXCLUDED_TOOLS.has(tool.name) || extraExclude.has(tool.name)) {
      excludedNative.push(tool.name);
      continue;
    }

    const mcpName = makeMcpToolName(tool.name, usedNames);
    if (!mcpName) {
      omissions.push({ name: tool.name, reason: "could not derive unique MCP tool name" });
      continue;
    }

    const projected = projectToolSchema(tool.parameters);
    if (!projected.ok) {
      omissions.push({ name: tool.name, reason: projected.reason });
      continue;
    }

    bridged.push({
      mcpName,
      piName: tool.name,
      description: tool.description || `Pi tool: ${tool.name}`,
      inputSchema: projected.schema,
      originalSchema: tool.parameters,
    });
  }

  const fingerprintInput = bridged
    .map((t) => `${t.mcpName}:${t.piName}:${JSON.stringify(t.inputSchema)}`)
    .sort()
    .join("|");
  const fingerprint = crypto.createHash("sha256").update(fingerprintInput).digest("hex").slice(0, 16);

  return { bridged, excludedNative, omissions, fingerprint };
}
