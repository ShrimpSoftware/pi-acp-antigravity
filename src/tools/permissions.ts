import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
  AcpCreateElicitationParams,
  AcpCreateElicitationResult,
  AcpPermissionOption,
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
} from "../acp/protocol.js";
import { sanitizeOneLine } from "../diagnostics/redact.js";
import type { HeadlessPermissionPolicy } from "../types.js";

const SAFE_PERMISSION_KINDS = new Set(["read", "search", "fetch", "think"]);

function pickOption(
  options: readonly AcpPermissionOption[],
  preferredKinds: readonly string[],
): AcpPermissionOption | undefined {
  for (const kind of preferredKinds) {
    const found = options.find((opt) => opt.kind === kind);
    if (found) return found;
  }
  return undefined;
}

export function summarizePermissionTarget(params: AcpRequestPermissionParams): string {
  const tc = params.toolCall;
  const raw = tc.rawInput && typeof tc.rawInput === "object" ? (tc.rawInput as Record<string, unknown>) : undefined;
  const cmd = raw && typeof raw.CommandLine === "string" ? raw.CommandLine : raw && typeof raw.command === "string" ? raw.command : undefined;
  const file =
    (raw && typeof raw.TargetFile === "string" ? raw.TargetFile : undefined) ??
    (raw && typeof raw.AbsolutePath === "string" ? raw.AbsolutePath : undefined) ??
    (raw && typeof raw.path === "string" ? raw.path : undefined) ??
    tc.locations?.[0]?.path;
  const label = tc.title || tc.kind || "tool action";
  const detail = cmd || file;
  return sanitizeOneLine(detail ? `${label}: ${detail}` : label, 200);
}

/**
 * Resolves ACP `session/request_permission` cleanly in both interactive TUI (`ctx.hasUI`)
 * and headless RPC/T3 Code (`!ctx.hasUI`) with strict fail-closed defaults.
 */
export async function resolvePermissionRequest(
  params: AcpRequestPermissionParams,
  ctx: ExtensionContext | undefined,
  policy: HeadlessPermissionPolicy,
  signal?: AbortSignal,
): Promise<AcpRequestPermissionResult> {
  if (signal?.aborted) {
    return { outcome: { outcome: "cancelled" } };
  }

  const options = params.options ?? [];
  if (options.length === 0) {
    return { outcome: { outcome: "cancelled" } };
  }

  // Headless RPC / non-interactive path
  if (!ctx?.hasUI) {
    if (
      policy === "allow-safe" &&
      SAFE_PERMISSION_KINDS.has((params.toolCall.kind ?? "").toLowerCase())
    ) {
      const allow = pickOption(options, ["allow_once", "allow_always"]);
      if (allow) return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }
    return { outcome: { outcome: "cancelled" } };
  }

  // Interactive Pi TUI path
  const summary = summarizePermissionTarget(params);
  const labels = options.map((opt) => `${opt.name} (${opt.kind})`);
  const selectedLabel = await ctx.ui.select(`Antigravity permission: ${summary}`, labels, {
    signal,
  });

  if (!selectedLabel || signal?.aborted) {
    return { outcome: { outcome: "cancelled" } };
  }

  const chosenIndex = labels.indexOf(selectedLabel);
  const chosen = chosenIndex >= 0 ? options[chosenIndex] : undefined;
  if (!chosen) {
    return { outcome: { outcome: "cancelled" } };
  }
  return { outcome: { outcome: "selected", optionId: chosen.optionId } };
}

/**
 * Resolves ACP `elicitation/create` structured form requests cleanly.
 * Fails closed (`cancel`) when headless or when the user dismisses the prompt.
 */
export async function resolveElicitationRequest(
  params: AcpCreateElicitationParams,
  ctx: ExtensionContext | undefined,
  signal?: AbortSignal,
): Promise<AcpCreateElicitationResult> {
  if (signal?.aborted || !ctx?.hasUI) {
    return { action: "cancel" };
  }
  if (params.mode && params.mode !== "form") {
    return { action: "cancel" };
  }
  const properties = params.requestedSchema?.properties;
  if (!properties || typeof properties !== "object") {
    const ok = await ctx.ui.confirm(
      "Antigravity question",
      sanitizeOneLine(params.message || "Continue?", 400),
      { signal },
    );
    return ok ? { action: "accept", content: {} } : { action: "decline" };
  }

  const content: Record<string, unknown> = {};
  const required = new Set(params.requestedSchema?.required ?? []);

  for (const [fieldName, rawField] of Object.entries(properties)) {
    if (signal?.aborted) return { action: "cancel" };
    const field = rawField && typeof rawField === "object" ? rawField : {};
    const title = sanitizeOneLine(
      typeof field.title === "string" ? field.title : fieldName,
      120,
    );
    const promptTitle = `${sanitizeOneLine(params.message, 160)} - ${title}`;

    if (Array.isArray(field.enum) && field.enum.length > 0) {
      const enumStrings = field.enum.map((v) => String(v));
      const choice = await ctx.ui.select(promptTitle, enumStrings, { signal });
      if (choice === undefined) {
        if (required.has(fieldName)) return { action: "cancel" };
        continue;
      }
      const idx = enumStrings.indexOf(choice);
      content[fieldName] = idx >= 0 ? field.enum[idx] : choice;
      continue;
    }

    if (field.type === "boolean") {
      const confirmed = await ctx.ui.confirm(promptTitle, String(field.description ?? title), {
        signal,
      });
      content[fieldName] = confirmed;
      continue;
    }

    const answer = await ctx.ui.input(
      promptTitle,
      typeof field.description === "string" ? sanitizeOneLine(field.description, 120) : undefined,
      { signal },
    );
    if (answer === undefined) {
      if (required.has(fieldName)) return { action: "cancel" };
      continue;
    }
    if (field.type === "number" || field.type === "integer") {
      const num = Number(answer);
      if (Number.isFinite(num)) content[fieldName] = num;
      else if (required.has(fieldName)) return { action: "cancel" };
    } else {
      content[fieldName] = answer;
    }
  }

  return { action: "accept", content };
}
