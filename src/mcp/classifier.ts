import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { Tool } from "@earendil-works/pi-ai";
import { MIRROR_TOOL_NAME_SET } from "../tools/mirror-normalize.js";
import { MCP_BRIDGE_SERVER_NAME, MCP_TOOL_PREFIX, type ToolMode } from "../types.js";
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

/**
 * Appended to a bridged tool's description in `pi` mode. Antigravity keeps its own
 * tools and decides every call, so preference is expressed here rather than by
 * removing anything from its harness.
 */
const PI_MODE_TOOL_NOTES: ReadonlyMap<string, string> = new Map([
  [
    "read",
    "Preferred in this workspace over the built-in file reader: it runs in the user's Pi session, so their permission rules apply and the read is recorded in Pi's transcript.",
  ],
  [
    "write",
    "Preferred in this workspace over the built-in file writer: it renders a Pi diff and enforces the user's .pi permission rules.",
  ],
  [
    "edit",
    "Preferred in this workspace over the built-in file editor: it renders a Pi diff and enforces the user's .pi permission rules.",
  ],
  [
    "bash",
    "Preferred in this workspace over the built-in shell for ordinary commands: it runs in the user's Pi session under their permission rules. This call is pre-detached after 165s, so start builds, test suites and other long jobs with your own background shell instead.",
  ],
  [
    "powershell",
    "Preferred in this workspace over the built-in shell for ordinary commands: it runs in the user's Pi session under their permission rules. This call is pre-detached after 165s, so start long jobs with your own background shell instead.",
  ],
  [
    "grep",
    "Preferred in this workspace over the built-in search: same Pi session, and it honors the user's ignore and permission rules.",
  ],
  [
    "find",
    "Preferred in this workspace over the built-in file finder: same Pi session, and it honors the user's ignore and permission rules.",
  ],
  [
    "ls",
    "Preferred in this workspace over the built-in directory listing: same Pi session, and it honors the user's ignore and permission rules.",
  ],
  [
    "task",
    "Preferred in this workspace over the built-in subagent: it spawns the user's configured Pi agents on their chosen models and reports back into their session.",
  ],
]);

/**
 * The `bash` note when the host's shell can background a command (omo's can: a call
 * running past about a minute detaches and returns a session id, and completion is
 * delivered to the session as a message). Long jobs then belong in the user's shell
 * too, instead of Antigravity's sandboxed one, which cannot reach their devices.
 */
const BACKGROUND_SHELL_NOTE =
  "Preferred in this workspace over the built-in shell for every command, including builds, test suites, device installs and other long jobs: it runs on the user's machine in their Pi session, under their permission rules. A call still running after about a minute returns a session id and keeps running; pass run_in_background: true to get the id at once. When the command finishes, its result is delivered to you as a message, so carry on with other work or end your turn instead of waiting or polling. Read progress with the bash_output tool only if you need it now.";

function supportsBackground(schema: unknown): boolean {
  const properties = (schema as { properties?: unknown } | undefined)?.properties;
  return typeof properties === "object" && properties !== null && "run_in_background" in properties;
}

/** The bridged `bash` can background long commands, so they need not leave the user's shell. */
export function hasBackgroundShell(bridged: readonly ProjectedBridgeTool[]): boolean {
  return bridged.some((tool) => tool.piName === "bash" && supportsBackground(tool.inputSchema));
}

/** MCP `initialize.instructions` sent in `pi` mode. */
export function piModeMcpInstructions(backgroundShell: boolean): string {
  const fallback = backgroundShell
    ? "Your own built-in tools stay available - use them when no bridged equivalent exists."
    : "Your own built-in tools stay available - use them when no bridged equivalent exists, and for long-running background commands, which a bridged call cannot hold open.";
  return `These are the user's native Pi tools. Always prefer calling them with call_mcp_tool(ServerName="${MCP_BRIDGE_SERVER_NAME}") for reading, writing and editing files, running shell commands, searching, and spawning subagents: they execute inside the user's Pi session, honor their permission rules, and render native diffs. ${fallback}`;
}

const POLICY_ACTIONS: ReadonlyMap<string, string> = new Map([
  ["read", "read a file"],
  ["write", "create or overwrite a file"],
  ["edit", "modify a file"],
  ["bash", "run a shell command"],
  ["powershell", "run a shell command"],
  ["grep", "search file contents"],
  ["find", "find files by name"],
  ["ls", "list a directory"],
  ["task", "spawn a subagent"],
]);

export interface HostEnvironment {
  /** Short name used in prose: "omo", "Pi". */
  readonly name: string;
  /** How the host introduces itself: "omo, a fork of the Pi coding agent". */
  readonly label: string;
  /** Where the host keeps its configuration, sessions and state. */
  readonly agentDir: string;
  readonly isPiFork: boolean;
  /**
   * The host stamps every interactive turn `streamKind: "main"`, so a request without it
   * is auxiliary (a summary). True on senpi-based hosts such as omo, where it is the one
   * signal that does not depend on reading the host's session id. Upstream Pi never sets
   * `streamKind`, so there the absence means nothing.
   */
  readonly marksMainTurns: boolean;
}

/**
 * Pi and its forks export `<APP>_CODING_AGENT_DIR` for the process (Pi's own convention:
 * `${APP_NAME.toUpperCase()}_CODING_AGENT_DIR`). Without this, the model assumes stock Pi
 * and goes looking for `~/.pi/agent/...` inside an omo session, where nothing lives.
 */
export function detectHostEnvironment(env: NodeJS.ProcessEnv = process.env): HostEnvironment {
  const dirFor = (prefix: string): string | undefined => {
    const value = env[`${prefix}_CODING_AGENT_DIR`];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };

  const marksMainTurns =
    dirFor("SENPI") !== undefined || (typeof env.SENPI_RUNTIME === "string" && env.SENPI_RUNTIME !== "");

  const omoDir = dirFor("OMO") ?? dirFor("SENPI");
  if (omoDir) {
    return {
      name: "omo",
      label: "omo, a fork of the Pi coding agent",
      agentDir: omoDir,
      isPiFork: true,
      marksMainTurns,
    };
  }

  const fork = Object.keys(env)
    .map((key) => /^([A-Z][A-Z0-9]*)_CODING_AGENT_DIR$/.exec(key)?.[1])
    .find((prefix): prefix is string => prefix !== undefined && prefix !== "PI" && dirFor(prefix) !== undefined);
  if (fork) {
    const name = fork.toLowerCase();
    return {
      name,
      label: `${name}, a fork of the Pi coding agent`,
      agentDir: dirFor(fork)!,
      isPiFork: true,
      marksMainTurns,
    };
  }

  return {
    name: "Pi",
    label: "the Pi coding agent",
    agentDir: dirFor("PI") ?? path.join(os.homedir(), ".pi", "agent"),
    isPiFork: false,
    marksMainTurns,
  };
}

/**
 * Builds the `_meta.antigravity.systemPrompt.append` text for a session: a supported
 * prompt extension that tells the harness which host it runs in and which bridged tool
 * answers which action. Descriptions and MCP `instructions` alone were measured not to
 * change tool choice.
 */
export function buildToolPolicyAppend(
  bridged: readonly ProjectedBridgeTool[],
  mode: ToolMode,
  host: HostEnvironment = detectHostEnvironment(),
): string | undefined {
  if (mode === "native" || bridged.length === 0) return undefined;

  const mapped = bridged.filter((tool) => POLICY_ACTIONS.has(tool.piName));
  const lines = [
    `You are running inside ${host.label}, which hosts this session.`,
    `Its configuration, sessions, skills and state live under ${host.agentDir}${
      host.isPiFork ? " - not ~/.pi/agent, which stock Pi uses" : ""
    }.`,
    `${host.name}'s own tools are available on the MCP server named "${MCP_BRIDGE_SERVER_NAME}": ${bridged.map((t) => t.mcpName).join(", ")}.`,
    `Call them with call_mcp_tool(ServerName="${MCP_BRIDGE_SERVER_NAME}", ToolName="<tool>").`,
  ];

  if (mapped.length > 0) {
    lines.push(
      "",
      `For these actions ALWAYS use the ${host.name} tool instead of your built-in equivalent, because only ${host.name}'s tools run inside the user's session with their permission rules, diffs and transcript:`,
      ...mapped.map((tool) => `- ${POLICY_ACTIONS.get(tool.piName)}: ${tool.mcpName}`),
    );
  }

  const shell = bridged.find((tool) => tool.piName === "bash");
  if (shell && hasBackgroundShell(bridged)) {
    lines.push(
      "",
      `Run long commands - builds, test suites, device installs - with ${shell.mcpName} too, not your built-in shell, which is sandboxed: pass run_in_background: true, then carry on or end your turn. The result is delivered to you as a message when the command finishes, so do not wait or poll for it.`,
      "",
      `Use your own built-in tools only when no ${host.name} tool above covers the action. Your web search and image generation stay native.`,
    );
  } else {
    lines.push(
      "",
      `Use your own built-in tools when no ${host.name} tool above covers the action, and for commands expected to run longer than two minutes (a bridged call is detached after 165s). Your web search and image generation stay native.`,
    );
  }

  return lines.join("\n");
}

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
  /** Defaults to `hybrid`, which keeps Antigravity's file/shell tools native. */
  mode?: ToolMode;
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
 * Classifies Pi's active toolset for MCP bridging:
 * - Excludes all internal `agy_*` mirror tools (never reflected back to Antigravity)
 * - `hybrid`: also excludes Pi's built-in coding tools, which stay native
 * - `pi`: bridges those too and marks them preferred in their descriptions
 * - Bridges all remaining Pi/omo extension tools (`todo`, `memory`, `t3_code`, `linear`, `codegraph`, `eval`, etc.)
 */
export function classifyHybridTools(
  piTools: readonly Tool[],
  options: ClassifyOptions = {},
): ClassifiedBridgeCatalog {
  const mode: ToolMode = options.mode ?? "hybrid";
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

    // The denylist is checked first in every mode: an allowlist narrows what may be
    // bridged, it never re-admits a tool the user excluded.
    if (extraExclude.has(tool.name)) {
      excludedNative.push(tool.name);
      continue;
    }

    if (includeOnly) {
      if (!includeOnly.has(tool.name)) {
        excludedNative.push(tool.name);
        continue;
      }
    } else if (mode !== "pi" && DEFAULT_NATIVE_EXCLUDED_TOOLS.has(tool.name)) {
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

    const baseDescription = tool.description || `Pi tool: ${tool.name}`;
    const note =
      mode !== "pi"
        ? undefined
        : tool.name === "bash" && supportsBackground(projected.schema)
          ? BACKGROUND_SHELL_NOTE
          : PI_MODE_TOOL_NOTES.get(tool.name);

    bridged.push({
      mcpName,
      piName: tool.name,
      description: note ? `${baseDescription}\n\n${note}` : baseDescription,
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
