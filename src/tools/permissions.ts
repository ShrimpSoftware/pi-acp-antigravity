import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
  AcpCreateElicitationParams,
  AcpCreateElicitationResult,
  AcpPermissionOption,
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
} from "../acp/protocol.js";
import { sanitizeOneLine } from "../diagnostics/redact.js";
import type { AgyExecutionMode, HeadlessPermissionPolicy } from "../types.js";

const SAFE_PERMISSION_KINDS = new Set(["read", "search", "fetch", "think"]);
const READ_PERMISSION_KINDS = new Set(["read", "search"]);
const WRITE_PERMISSION_KINDS = new Set(["edit", "write", "delete", "move"]);
/** Matches the shell kinds `classifyMirrorToolName` recognises. */
const SHELL_PERMISSION_KINDS = new Set(["execute", "bash", "terminal", "shell"]);

export interface ProjectPermissionRules {
  readonly mode?: string;
  readonly denyRead: readonly string[];
  readonly denyWrite: readonly string[];
  /** The file exists but could not be parsed: deny everything it was meant to govern. */
  readonly unreadable?: boolean;
}

export const PERMISSION_RULES_FILE = ".pi/permission-mode.json";

/** Paths matched case-insensitively, because the filesystem is. */
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function globToRegExp(pattern: string, flags = ""): RegExp {
  const normalized = toPosix(pattern.trim()).replace(/^\.\//, "");
  let regex = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === "*" && normalized[i + 1] === "*") {
      if (normalized[i + 2] === "/") {
        regex += "(?:.*/)?";
        i += 3;
      } else {
        regex += ".*";
        i += 2;
      }
    } else if (ch === "*") {
      regex += "[^/]*";
      i += 1;
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  regex += "$";
  return new RegExp(regex, flags);
}

function expandHome(pattern: string): string {
  if (pattern === "~") return toPosix(os.homedir());
  if (pattern.startsWith("~/")) return toPosix(path.join(os.homedir(), pattern.slice(2)));
  return pattern;
}

export function loadProjectPermissionRules(cwd: string): ProjectPermissionRules | undefined {
  const filePath = path.join(cwd, ".pi", "permission-mode.json");
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return undefined;
    const toStringArray = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
    const denyRead = toStringArray(raw.denyRead);
    const denyWrite = toStringArray(raw.denyWrite);
    const mode = typeof raw.mode === "string" ? raw.mode : undefined;
    if (denyRead.length === 0 && denyWrite.length === 0 && !mode) return undefined;
    // The rules file governs itself: an agent that can rewrite it can lift every rule.
    return { mode, denyRead, denyWrite: [...denyWrite, PERMISSION_RULES_FILE] };
  } catch {
    // A file that exists but does not parse means the user intended restrictions we
    // cannot read. Failing open would silently grant everything they tried to deny.
    return { denyRead: [], denyWrite: [], unreadable: true };
  }
}

export function matchesPermissionPattern(targetPath: string, pattern: string, cwd: string): boolean {
  const cleanPattern = expandHome(toPosix(pattern.trim()).replace(/^\.\//, "")).replace(/\/+$/, "");
  if (!cleanPattern) return false;

  const absTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(cwd, targetPath);
  const relTarget = toPosix(path.relative(cwd, absTarget));
  const absPosix = toPosix(absTarget);
  const rawPosix = toPosix(targetPath).replace(/^\.\//, "");

  const candidates = [relTarget, absPosix, rawPosix];
  const eq = (a: string, b: string): boolean =>
    CASE_INSENSITIVE_FS ? a.toLowerCase() === b.toLowerCase() : a === b;

  // Directory prefix match when pattern has no glob wildcards
  if (!/[*?]/.test(cleanPattern)) {
    for (const candidate of candidates) {
      if (eq(candidate, cleanPattern) || candidate.startsWith(`${cleanPattern}/`)) {
        return true;
      }
    }
    if (eq(path.basename(absPosix), cleanPattern)) return true;
  }

  const re = globToRegExp(cleanPattern, CASE_INSENSITIVE_FS ? "i" : "");
  if (candidates.some((c) => re.test(c))) return true;

  // A pattern naming no directory (`.env*`, `*.pem`) is about the file itself wherever
  // it sits, so it is also tested against the basename.
  if (!cleanPattern.includes("/")) {
    return re.test(path.basename(absPosix));
  }
  return false;
}

function extractTargetPaths(params: AcpRequestPermissionParams): string[] {
  const paths: string[] = [];
  const raw =
    params.toolCall.rawInput && typeof params.toolCall.rawInput === "object"
      ? (params.toolCall.rawInput as Record<string, unknown>)
      : undefined;
  if (raw) {
    for (const key of [
      "TargetFile",
      "AbsolutePath",
      "path",
      "file",
      "filePath",
      "file_path",
      "DirectoryPath",
      "SearchPath",
      "SearchDirectory",
      "Uri",
      "url",
    ]) {
      const val = raw[key];
      if (typeof val === "string" && val.trim().length > 0) {
        paths.push(val.trim());
      }
    }
  }
  for (const loc of params.toolCall.locations ?? []) {
    if (typeof loc.path === "string" && loc.path.trim().length > 0) {
      paths.push(loc.path.trim());
    }
  }
  return paths;
}

export function evaluateProjectPermissionRules(
  params: AcpRequestPermissionParams,
  rules: ProjectPermissionRules | undefined,
  cwd: string,
): { allowed: true } | { allowed: false; reason: string } {
  if (!rules) return { allowed: true };
  if (rules.unreadable) {
    return {
      allowed: false,
      reason: `${PERMISSION_RULES_FILE} exists but could not be parsed, so its restrictions cannot be applied. Fix the file or remove it.`,
    };
  }
  const kind = (typeof params.toolCall.kind === "string" ? params.toolCall.kind : "").toLowerCase();
  const targetPaths = extractTargetPaths(params);

  if (READ_PERMISSION_KINDS.has(kind)) {
    for (const target of targetPaths) {
      for (const pat of rules.denyRead) {
        if (matchesPermissionPattern(target, pat, cwd)) {
          return { allowed: false, reason: `Blocked by .pi/permission-mode.json denyRead (${pat}): ${target}` };
        }
      }
    }
  }

  if (WRITE_PERMISSION_KINDS.has(kind)) {
    for (const target of targetPaths) {
      for (const pat of rules.denyWrite) {
        if (matchesPermissionPattern(target, pat, cwd)) {
          return { allowed: false, reason: `Blocked by .pi/permission-mode.json denyWrite (${pat}): ${target}` };
        }
      }
    }
  }

  // A kind we do not recognise (absent, "other", "fetch", a future one) must not skip
  // the rules: check its paths against both lists rather than neither.
  if (!READ_PERMISSION_KINDS.has(kind) && !WRITE_PERMISSION_KINDS.has(kind) && !SHELL_PERMISSION_KINDS.has(kind)) {
    for (const target of targetPaths) {
      for (const pat of [...rules.denyRead, ...rules.denyWrite]) {
        if (matchesPermissionPattern(target, pat, cwd)) {
          return {
            allowed: false,
            reason: `Blocked by ${PERMISSION_RULES_FILE} rule (${pat}): ${target}`,
          };
        }
      }
    }
  }

  if (SHELL_PERMISSION_KINDS.has(kind)) {
    const raw =
      params.toolCall.rawInput && typeof params.toolCall.rawInput === "object"
        ? (params.toolCall.rawInput as Record<string, unknown>)
        : undefined;
    const cmd =
      (raw && typeof raw.CommandLine === "string" ? raw.CommandLine : undefined) ??
      (raw && typeof raw.command === "string" ? raw.command : undefined);
    if (cmd) {
      // Split on shell punctuation too: `cat .env; echo ok`, `cat<.env` and `(cat .env)`
      // all hide the path from a whitespace-only split. A flag's value is kept
      // (`-f.env`, `--file=.env`); the flag name itself is not a path.
      const tokens = cmd
        .split(/[\s;|&<>()"'`]+/)
        .flatMap((t) => (t.includes("=") ? [t, t.slice(t.indexOf("=") + 1)] : [t]))
        .map((t) => (/^-[A-Za-z]/.test(t) ? t.replace(/^-+[A-Za-z]*/, "") : t))
        .map((t) => t.replace(/^['"]|['"]$/g, ""))
        .filter((t) => t.length > 0 && !t.startsWith("-"));
      for (const token of tokens) {
        for (const pat of [...rules.denyRead, ...rules.denyWrite]) {
          if (matchesPermissionPattern(token, pat, cwd)) {
            return {
              allowed: false,
              reason: `Blocked by .pi/permission-mode.json rule (${pat}) in command: ${token}`,
            };
          }
        }
      }
    }
  }

  return { allowed: true };
}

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
 * and headless RPC/T3 Code (`!ctx.hasUI`) with strict fail-closed defaults. In `auto` mode,
 * after the project deny rules, it approves with `allow_once` because auto means no prompts.
 */
export async function resolvePermissionRequest(
  params: AcpRequestPermissionParams,
  ctx: ExtensionContext | undefined,
  policy: HeadlessPermissionPolicy,
  signal?: AbortSignal,
  cwd?: string,
  mode?: AgyExecutionMode,
): Promise<AcpRequestPermissionResult> {
  if (signal?.aborted) {
    return { outcome: { outcome: "cancelled" } };
  }

  const options = params.options ?? [];
  if (options.length === 0) {
    return { outcome: { outcome: "cancelled" } };
  }

  // Enforce project `.pi/permission-mode.json` (denyRead / denyWrite) before auto-approving or prompting
  const effectiveCwd = cwd ?? ctx?.cwd;
  if (effectiveCwd) {
    const rules = loadProjectPermissionRules(effectiveCwd);
    const decision = evaluateProjectPermissionRules(params, rules, effectiveCwd);
    if (!decision.allowed) {
      if (ctx?.hasUI) {
        try {
          ctx.ui.notify(decision.reason, "warning");
        } catch {
          // ignore detached UI
        }
      }
      const reject = pickOption(options, ["reject_once", "reject_always"]);
      if (reject) return { outcome: { outcome: "selected", optionId: reject.optionId } };
      return { outcome: { outcome: "cancelled" } };
    }
  }

  if (mode === "auto") {
    const allow = pickOption(options, ["allow_once", "allow_always"]);
    if (allow) return { outcome: { outcome: "selected", optionId: allow.optionId } };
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
