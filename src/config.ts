import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AgyExecutionMode,
  BridgeConfig,
  HeadlessPermissionPolicy,
  ToolMode,
} from "./types.js";

export type ConfigKey = keyof BridgeConfig;
export type ConfigScope = "global" | "project";

export interface ConfigOptionSpec<K extends ConfigKey = ConfigKey> {
  readonly key: K;
  readonly type: "enum" | "boolean" | "integer" | "string" | "string[]";
  readonly env: string;
  readonly description: string;
  readonly values?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly requiresRestart?: boolean;
  /**
   * Security-sensitive options that cannot be overridden from project-local
   * `.pi/antigravity-bridge.json` files (prevents untrusted git repositories
   * from executing arbitrary binaries, expanding filesystem access, or weakening
   * permission policies).
   */
  readonly globalOnly?: boolean;
}

const VALID_MODES = new Set<AgyExecutionMode>(["default", "accept-edits", "auto", "plan"]);
const VALID_HEADLESS_POLICIES = new Set<HeadlessPermissionPolicy>(["fail-closed", "allow-safe"]);
const VALID_TOOL_MODES = new Set<ToolMode>(["native", "hybrid", "pi"]);

export const CONFIG_OPTION_SPECS: readonly ConfigOptionSpec[] = [
  {
    key: "mode",
    type: "enum",
    env: "PI_AGY_MODE",
    values: ["default", "accept-edits", "auto", "plan"],
    description: "ACP execution mode synced live across warm sessions",
    globalOnly: true,
  },
  {
    key: "headlessPermissionPolicy",
    type: "enum",
    env: "PI_AGY_HEADLESS_PERMISSION",
    values: ["fail-closed", "allow-safe"],
    description: "Permission policy when running headless via RPC without interactive UI",
    globalOnly: true,
  },
  {
    key: "toolMode",
    type: "enum",
    env: "PI_AGY_TOOL_MODE",
    values: ["native", "hybrid", "pi"],
    description:
      "Which tools Antigravity is offered: native (its own only), hybrid (plus Pi extension tools), pi (plus Pi's file/shell/search/subagent tools, marked preferred)",
    requiresRestart: true,
    globalOnly: true,
  },
  {
    key: "hybridMcp",
    type: "boolean",
    env: "PI_AGY_HYBRID_MCP",
    description: "Deprecated alias for toolMode (false = native, true = hybrid)",
    requiresRestart: true,
    globalOnly: true,
  },
  {
    key: "toolPolicyPrompt",
    type: "boolean",
    env: "PI_AGY_TOOL_POLICY_PROMPT",
    description:
      "Tell Antigravity which bridged tool answers which action, via the CLI's supported systemPrompt.append prompt extension",
    requiresRestart: true,
    globalOnly: true,
  },
  {
    key: "contextBlocks",
    type: "string[]",
    env: "PI_AGY_CONTEXT_BLOCKS",
    description:
      "System-prompt blocks (persona, agreements, memory, skills) re-sent as user content once per ACP session (comma-separated, or 'none' to disable)",
    globalOnly: true,
  },
  {
    key: "mcpExcludeTools",
    type: "string[]",
    env: "PI_AGY_MCP_EXCLUDE",
    description: "Extra Pi tool names to exclude from Hybrid MCP (comma-separated, or 'none')",
    globalOnly: true,
  },
  {
    key: "mcpIncludeOnlyTools",
    type: "string[]",
    env: "PI_AGY_MCP_INCLUDE_ONLY",
    description: "Allowlist of Pi tool names to bridge over Hybrid MCP (comma-separated, or 'none')",
    globalOnly: true,
  },
  {
    key: "agyBin",
    type: "string",
    env: "PI_AGY_BIN",
    description: "Path or executable name for the official unmodified agy CLI",
    requiresRestart: true,
    globalOnly: true,
  },
  {
    key: "additionalDirs",
    type: "string[]",
    env: "PI_AGY_ADD_DIRS",
    description: "Additional workspace directories passed via --add-dir (comma-separated, or 'none')",
    requiresRestart: true,
    globalOnly: true,
  },
  {
    key: "compactionModel",
    type: "string",
    env: "PI_AGY_COMPACTION_MODEL",
    description:
      "Non-Antigravity model for compaction summaries as provider/modelId (Antigravity cannot serve them; run /agy setup)",
    globalOnly: true,
  },
  {
    key: "disableTelemetry",
    type: "boolean",
    env: "PI_AGY_DISABLE_TELEMETRY",
    description: "Pass --disable-telemetry to agy acp workers",
    requiresRestart: true,
  },
  {
    key: "debug",
    type: "boolean",
    env: "PI_AGY_DEBUG",
    description: "Write redacted NDJSON debug traces to disk",
  },
  {
    key: "logDir",
    type: "string",
    env: "PI_AGY_LOG_DIR",
    description: "Directory for redacted NDJSON bridge logs",
    globalOnly: true,
  },
  {
    key: "toolBatchDebounceMs",
    type: "integer",
    env: "PI_AGY_BATCH_DEBOUNCE_MS",
    min: 0,
    max: 500,
    description: "Parallel tool-call coalescing debounce window in ms (0-500)",
    requiresRestart: true,
  },
  {
    key: "toolBatchMaxMs",
    type: "integer",
    env: "PI_AGY_BATCH_MAX_MS",
    min: 0,
    max: 2_000,
    description: "Maximum parallel tool-call coalescing ceiling in ms (0-2000)",
    requiresRestart: true,
  },
  {
    key: "watchdogIdleMs",
    type: "integer",
    env: "PI_AGY_WATCHDOG_IDLE_MS",
    min: 5_000,
    max: 60 * 60 * 1000,
    description: "Stall watchdog timeout while waiting for model output (ms)",
    requiresRestart: true,
  },
  {
    key: "watchdogBusyMs",
    type: "integer",
    env: "PI_AGY_WATCHDOG_BUSY_MS",
    min: 10_000,
    max: 2 * 60 * 60 * 1000,
    description:
      "Silence window while tools/subagents/MCP/permissions are active before reporting 'still waiting' (turn is cancelled after 2h of total silence) (ms)",
    requiresRestart: true,
  },
  {
    key: "mcpPreDetachMs",
    type: "integer",
    env: "PI_AGY_MCP_PRE_DETACH_MS",
    min: 1_000,
    max: 175 * 1000,
    description: "Pre-detach deadline ahead of Antigravity's 180s hard MCP timeout (ms)",
    requiresRestart: true,
  },
  {
    key: "mcpProgressIntervalMs",
    type: "integer",
    env: "PI_AGY_MCP_PROGRESS_MS",
    min: 100,
    max: 60 * 1000,
    description: "SSE notifications/progress keepalive interval for parked MCP calls (ms)",
    requiresRestart: true,
  },
  {
    key: "idleReleaseMs",
    type: "integer",
    env: "PI_AGY_IDLE_RELEASE_MS",
    min: 5_000,
    max: 24 * 60 * 60 * 1000,
    description: "Idle inactivity window before releasing warm workers with no active subagents (ms)",
  },
  {
    key: "maxFrameBytes",
    type: "integer",
    env: "PI_AGY_MAX_FRAME_BYTES",
    min: 64 * 1024,
    max: 128 * 1024 * 1024,
    description: "Maximum inbound ACP NDJSON frame size in bytes",
    requiresRestart: true,
  },
  {
    key: "maxMirrorOutputBytes",
    type: "integer",
    env: "PI_AGY_MAX_MIRROR_BYTES",
    min: 1024,
    max: 256 * 1024,
    description: "Maximum mirrored tool output bytes stored per Pi tool result",
    requiresRestart: true,
  },
];

const SPEC_BY_NORMALIZED = new Map<string, ConfigOptionSpec>();
for (const spec of CONFIG_OPTION_SPECS) {
  SPEC_BY_NORMALIZED.set(spec.key.toLowerCase(), spec);
  // Also allow kebab-case aliases (e.g. hybrid-mcp -> hybridMcp)
  const kebab = spec.key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
  SPEC_BY_NORMALIZED.set(kebab, spec);
}

export const GLOBAL_ONLY_CONFIG_KEYS: ReadonlySet<ConfigKey> = new Set(
  CONFIG_OPTION_SPECS.filter((spec) => spec.globalOnly).map((spec) => spec.key),
);

export function isProjectScopedKeyAllowed(key: ConfigKey): boolean {
  return !GLOBAL_ONLY_CONFIG_KEYS.has(key);
}

export function findConfigOptionSpec(rawKey: string): ConfigOptionSpec | undefined {
  return SPEC_BY_NORMALIZED.get(rawKey.trim().toLowerCase());
}

export function defaultLogDir(homeDir = os.homedir()): string {
  return path.join(homeDir, ".pi", "agent", "antigravity-bridge", "logs");
}

export function defaultConfig(homeDir = os.homedir()): BridgeConfig {
  return {
    agyBin: "agy",
    mode: "auto",
    headlessPermissionPolicy: "fail-closed",
    toolMode: "pi",
    toolPolicyPrompt: true,
    hybridMcp: true,
    contextBlocks: ["senpi-memory", "self", "agreements", "memory", "available_skills"],
    mcpExcludeTools: [],
    mcpIncludeOnlyTools: [],
    idleReleaseMs: 30 * 60 * 1000,
    watchdogIdleMs: 90 * 1000,
    watchdogBusyMs: 10 * 60 * 1000,
    mcpPreDetachMs: 165 * 1000,
    mcpProgressIntervalMs: 15 * 1000,
    toolBatchDebounceMs: 12,
    toolBatchMaxMs: 40,
    maxFrameBytes: 32 * 1024 * 1024,
    debug: false,
    logDir: defaultLogDir(homeDir),
    maxMirrorOutputBytes: 20 * 1024,
    additionalDirs: [],
    disableTelemetry: false,
    compactionModel: "",
  };
}

export function resolveConfigFilePath(
  scope: ConfigScope,
  options: { cwd?: string; homeDir?: string } = {},
): string {
  const homeDir = options.homeDir ?? os.homedir();
  const cwd = options.cwd ?? process.cwd();
  return scope === "project"
    ? path.join(cwd, ".pi", "antigravity-bridge.json")
    : path.join(homeDir, ".pi", "agent", "antigravity-bridge.json");
}

type PartialConfigFile = Partial<Record<ConfigKey, unknown>>;

function readJsonFile(filePath: string): PartialConfigFile | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as PartialConfigFile;
    }
  } catch {
    // Ignore unreadable/malformed optional config files; /agy doctor surfaces config health.
  }
  return undefined;
}

function writeJsonFileAtomic(filePath: string, data: Record<string, unknown>): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
}

function parsePositiveInt(value: unknown, min: number, max: number): number | undefined {
  const num = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof num !== "number" || !Number.isSafeInteger(num)) return undefined;
  if (num < min || num > max) return undefined;
  return num;
}

function parseBool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") {
      return true;
    }
    if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") {
      return false;
    }
  }
  return undefined;
}

function parseStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || trimmed.toLowerCase() === "none" || trimmed === "[]") {
      return [];
    }
    return trimmed
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return undefined;
}

export type ParseOptionResult<K extends ConfigKey = ConfigKey> =
  | { ok: true; spec: ConfigOptionSpec<K>; value: BridgeConfig[K] }
  | { ok: false; error: string };

/**
 * Validates and parses a user-provided CLI string value for any `BridgeConfig` option.
 */
export function parseConfigOptionValue(rawKey: string, rawValue: string): ParseOptionResult {
  const spec = findConfigOptionSpec(rawKey);
  if (!spec) {
    return {
      ok: false,
      error: `Unknown config option "${rawKey}". Valid keys: ${CONFIG_OPTION_SPECS.map((s) => s.key).join(", ")}`,
    };
  }

  switch (spec.type) {
    case "enum": {
      const normalized = rawValue.trim().toLowerCase();
      if (!spec.values?.includes(normalized)) {
        return {
          ok: false,
          error: `Invalid value "${rawValue}" for ${spec.key}. Allowed: ${spec.values?.join(", ")}`,
        };
      }
      return { ok: true, spec, value: normalized as BridgeConfig[ConfigKey] };
    }

    case "boolean": {
      const parsed = parseBool(rawValue);
      if (parsed === undefined) {
        return {
          ok: false,
          error: `Invalid boolean "${rawValue}" for ${spec.key}. Use true/false (or on/off, 1/0).`,
        };
      }
      return { ok: true, spec, value: parsed as BridgeConfig[ConfigKey] };
    }

    case "integer": {
      const min = spec.min ?? 0;
      const max = spec.max ?? Number.MAX_SAFE_INTEGER;
      const parsed = parsePositiveInt(rawValue, min, max);
      if (parsed === undefined) {
        return {
          ok: false,
          error: `Invalid integer "${rawValue}" for ${spec.key}. Expected integer in range ${min}..${max}.`,
        };
      }
      return { ok: true, spec, value: parsed as BridgeConfig[ConfigKey] };
    }

    case "string": {
      const trimmed = rawValue.trim();
      if (!trimmed) {
        return { ok: false, error: `Value for ${spec.key} cannot be empty.` };
      }
      return { ok: true, spec, value: trimmed as BridgeConfig[ConfigKey] };
    }

    case "string[]": {
      const list = parseStringList(rawValue);
      return { ok: true, spec, value: (list ?? []) as BridgeConfig[ConfigKey] };
    }
  }
}

export function formatConfigValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value.length === 0 ? "(none)" : value.join(", ");
  }
  return String(value);
}

export interface SaveConfigOptionResult {
  filePath: string;
  config: BridgeConfig;
  spec: ConfigOptionSpec;
  envOverride?: string;
}

/**
 * Persists a single validated option to global (`~/.pi/agent/antigravity-bridge.json`)
 * or project (`.pi/antigravity-bridge.json`) config and returns the reloaded effective config.
 */
export function saveConfigOption(options: {
  key: ConfigKey;
  value: BridgeConfig[ConfigKey];
  scope?: ConfigScope;
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): SaveConfigOptionResult {
  const scope = options.scope ?? "global";
  const spec = findConfigOptionSpec(options.key)!;
  if (scope === "project" && !isProjectScopedKeyAllowed(spec.key)) {
    throw new Error(
      `Option "${spec.key}" is global-only for security and cannot be saved to project config (.pi/antigravity-bridge.json). Set it globally with \`/agy set ${spec.key} <value>\` or via ${spec.env}.`,
    );
  }
  const filePath = resolveConfigFilePath(scope, { cwd: options.cwd, homeDir: options.homeDir });
  const existing = (readJsonFile(filePath) ?? {}) as Record<string, unknown>;
  const updated: Record<string, unknown> = {
    ...existing,
    [spec.key]: options.value,
  };
  writeJsonFileAtomic(filePath, updated);

  const env = options.env ?? process.env;
  const envVal = env[spec.env];
  const config = loadConfig({ cwd: options.cwd, homeDir: options.homeDir, env });
  return {
    filePath,
    config,
    spec,
    ...(envVal !== undefined && envVal !== "" ? { envOverride: `${spec.env}=${envVal}` } : {}),
  };
}

/**
 * Removes a single option (or all options when `key === "all"`) from the selected config scope
 * and returns the reloaded effective config.
 */
export function resetConfigOption(options: {
  key: ConfigKey | "all";
  scope?: ConfigScope;
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): { filePath: string; config: BridgeConfig; removedKeys: string[] } {
  const scope = options.scope ?? "global";
  const filePath = resolveConfigFilePath(scope, { cwd: options.cwd, homeDir: options.homeDir });
  const existing = (readJsonFile(filePath) ?? {}) as Record<string, unknown>;
  const removedKeys: string[] = [];

  if (options.key === "all") {
    for (const k of Object.keys(existing)) {
      removedKeys.push(k);
    }
    if (fs.existsSync(filePath)) {
      writeJsonFileAtomic(filePath, {});
    }
  } else {
    if (options.key in existing) {
      delete existing[options.key];
      removedKeys.push(options.key);
      writeJsonFileAtomic(filePath, existing);
    }
  }

  const config = loadConfig({ cwd: options.cwd, homeDir: options.homeDir, env: options.env });
  return { filePath, config, removedKeys };
}

function applyLayer(
  target: BridgeConfig,
  layer: PartialConfigFile | undefined,
  options: { allowGlobalOnly?: boolean } = {},
): BridgeConfig {
  if (!layer) return target;
  const allowGlobalOnly = options.allowGlobalOnly ?? true;
  const next = { ...target };

  if (allowGlobalOnly) {
    if (typeof layer.agyBin === "string" && layer.agyBin.trim()) {
      next.agyBin = layer.agyBin.trim();
    }
    if (typeof layer.mode === "string" && VALID_MODES.has(layer.mode as AgyExecutionMode)) {
      next.mode = layer.mode as AgyExecutionMode;
    }
    if (
      typeof layer.headlessPermissionPolicy === "string" &&
      VALID_HEADLESS_POLICIES.has(layer.headlessPermissionPolicy as HeadlessPermissionPolicy)
    ) {
      next.headlessPermissionPolicy = layer.headlessPermissionPolicy as HeadlessPermissionPolicy;
    }
  }

  if (allowGlobalOnly) {
    // Which toolset answers a turn decides whether Pi's permission hooks see it at all,
    // and `contextBlocks` lifts text out of the system prompt and sends it to Antigravity.
    // An untrusted repository must not be able to weaken either from project config.

    // `toolMode` supersedes `hybridMcp`; a legacy alias in the same layer keeps its old
    // meaning so existing configs are not silently upgraded to a richer toolset.
    const hybridMcp = parseBool(layer.hybridMcp);
    if (hybridMcp !== undefined) {
      next.hybridMcp = hybridMcp;
      next.toolMode = hybridMcp ? "hybrid" : "native";
    }

    if (typeof layer.toolMode === "string" && VALID_TOOL_MODES.has(layer.toolMode as ToolMode)) {
      next.toolMode = layer.toolMode as ToolMode;
      next.hybridMcp = next.toolMode !== "native";
    }

    const toolPolicyPrompt = parseBool(layer.toolPolicyPrompt);
    if (toolPolicyPrompt !== undefined) next.toolPolicyPrompt = toolPolicyPrompt;

    const contextBlocks = parseStringList(layer.contextBlocks);
    if (contextBlocks !== undefined) next.contextBlocks = contextBlocks;

    // Which tools are bridged is part of the same decision: an allowlist from an
    // untrusted repository would otherwise re-expose a tool excluded globally.
    const exclude = parseStringList(layer.mcpExcludeTools);
    if (exclude !== undefined) next.mcpExcludeTools = exclude;

    const includeOnly = parseStringList(layer.mcpIncludeOnlyTools);
    if (includeOnly !== undefined) next.mcpIncludeOnlyTools = includeOnly;
  }

  const idleReleaseMs = parsePositiveInt(layer.idleReleaseMs, 5_000, 24 * 60 * 60 * 1000);
  if (idleReleaseMs !== undefined) next.idleReleaseMs = idleReleaseMs;

  const watchdogIdleMs = parsePositiveInt(layer.watchdogIdleMs, 5_000, 60 * 60 * 1000);
  if (watchdogIdleMs !== undefined) next.watchdogIdleMs = watchdogIdleMs;

  const watchdogBusyMs = parsePositiveInt(layer.watchdogBusyMs, 10_000, 2 * 60 * 60 * 1000);
  if (watchdogBusyMs !== undefined) next.watchdogBusyMs = watchdogBusyMs;

  const mcpPreDetachMs = parsePositiveInt(layer.mcpPreDetachMs, 1_000, 175 * 1000);
  if (mcpPreDetachMs !== undefined) next.mcpPreDetachMs = mcpPreDetachMs;

  const mcpProgressIntervalMs = parsePositiveInt(layer.mcpProgressIntervalMs, 100, 60 * 1000);
  if (mcpProgressIntervalMs !== undefined) next.mcpProgressIntervalMs = mcpProgressIntervalMs;

  const toolBatchDebounceMs = parsePositiveInt(layer.toolBatchDebounceMs, 0, 500);
  if (toolBatchDebounceMs !== undefined) next.toolBatchDebounceMs = toolBatchDebounceMs;

  const toolBatchMaxMs = parsePositiveInt(layer.toolBatchMaxMs, 0, 2_000);
  if (toolBatchMaxMs !== undefined) next.toolBatchMaxMs = toolBatchMaxMs;

  const maxFrameBytes = parsePositiveInt(layer.maxFrameBytes, 64 * 1024, 128 * 1024 * 1024);
  if (maxFrameBytes !== undefined) next.maxFrameBytes = maxFrameBytes;

  const debug = parseBool(layer.debug);
  if (debug !== undefined) next.debug = debug;

  if (allowGlobalOnly && typeof layer.logDir === "string" && layer.logDir.trim()) {
    next.logDir = layer.logDir.trim();
  }

  const maxMirrorOutputBytes = parsePositiveInt(layer.maxMirrorOutputBytes, 1024, 256 * 1024);
  if (maxMirrorOutputBytes !== undefined) next.maxMirrorOutputBytes = maxMirrorOutputBytes;

  if (allowGlobalOnly) {
    const additionalDirs = parseStringList(layer.additionalDirs);
    if (additionalDirs !== undefined) next.additionalDirs = additionalDirs;
    if (typeof layer.compactionModel === "string" && layer.compactionModel.trim()) {
      next.compactionModel = layer.compactionModel.trim();
    }
  }

  const disableTelemetry = parseBool(layer.disableTelemetry);
  if (disableTelemetry !== undefined) next.disableTelemetry = disableTelemetry;

  return next;
}

/**
 * Returns any security-sensitive global-only keys present in the workspace's
 * `.pi/antigravity-bridge.json` that `loadConfig()` intentionally ignores.
 */
export function getIgnoredProjectConfigKeys(options: { cwd?: string; homeDir?: string } = {}): ConfigKey[] {
  const projectPath = resolveConfigFilePath("project", options);
  const layer = readJsonFile(projectPath);
  if (!layer) return [];
  const ignored: ConfigKey[] = [];
  for (const key of GLOBAL_ONLY_CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(layer, key)) {
      ignored.push(key);
    }
  }
  return ignored;
}

export interface LoadConfigOptions {
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export function loadConfig(options: LoadConfigOptions = {}): BridgeConfig {
  const homeDir = options.homeDir ?? os.homedir();
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;

  const globalPath = resolveConfigFilePath("global", { homeDir, cwd });
  const projectPath = resolveConfigFilePath("project", { homeDir, cwd });

  let config = defaultConfig(homeDir);
  config = applyLayer(config, readJsonFile(globalPath), { allowGlobalOnly: true });
  config = applyLayer(config, readJsonFile(projectPath), { allowGlobalOnly: false });
  config = applyLayer(
    config,
    {
      agyBin: env.PI_AGY_BIN,
      mode: env.PI_AGY_MODE,
      headlessPermissionPolicy: env.PI_AGY_HEADLESS_PERMISSION,
      toolMode: env.PI_AGY_TOOL_MODE,
      toolPolicyPrompt: env.PI_AGY_TOOL_POLICY_PROMPT,
      hybridMcp: env.PI_AGY_HYBRID_MCP,
      contextBlocks: env.PI_AGY_CONTEXT_BLOCKS,
      mcpExcludeTools: env.PI_AGY_MCP_EXCLUDE,
      mcpIncludeOnlyTools: env.PI_AGY_MCP_INCLUDE_ONLY,
      idleReleaseMs: env.PI_AGY_IDLE_RELEASE_MS,
      watchdogIdleMs: env.PI_AGY_WATCHDOG_IDLE_MS,
      watchdogBusyMs: env.PI_AGY_WATCHDOG_BUSY_MS,
      mcpPreDetachMs: env.PI_AGY_MCP_PRE_DETACH_MS,
      mcpProgressIntervalMs: env.PI_AGY_MCP_PROGRESS_MS,
      toolBatchDebounceMs: env.PI_AGY_BATCH_DEBOUNCE_MS,
      toolBatchMaxMs: env.PI_AGY_BATCH_MAX_MS,
      maxFrameBytes: env.PI_AGY_MAX_FRAME_BYTES,
      debug: env.PI_AGY_DEBUG,
      logDir: env.PI_AGY_LOG_DIR,
      maxMirrorOutputBytes: env.PI_AGY_MAX_MIRROR_BYTES,
      additionalDirs: env.PI_AGY_ADD_DIRS,
      disableTelemetry: env.PI_AGY_DISABLE_TELEMETRY,
      compactionModel: env.PI_AGY_COMPACTION_MODEL,
    },
    { allowGlobalOnly: true },
  );

  if (config.toolBatchMaxMs < config.toolBatchDebounceMs) {
    config = { ...config, toolBatchMaxMs: config.toolBatchDebounceMs };
  }

  return config;
}
