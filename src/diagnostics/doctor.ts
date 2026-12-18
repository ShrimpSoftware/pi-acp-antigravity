import { spawn } from "node:child_process";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { probeAgyBinary } from "../acp/binary.js";
import { formatDetailedQuotaReport } from "../catalog/quota.js";
import {
  CONFIG_OPTION_SPECS,
  defaultConfig,
  findConfigOptionSpec,
  formatConfigValue,
  getIgnoredProjectConfigKeys,
  isProjectScopedKeyAllowed,
  parseConfigOptionValue,
  resetConfigOption,
  saveConfigOption,
  type ConfigOptionSpec,
  type ConfigScope,
} from "../config.js";
import { HybridMcpServer } from "../mcp/server.js";
import {
  checkCompactionModel,
  listCompactionCandidates,
  pickCompactionModel,
} from "../session/compaction.js";
import type { BridgeSessionManager } from "../session/manager.js";
import type { TasksWidgetController } from "../tools/tasks-widget.js";
import type { AgyExecutionMode, BridgeConfig } from "../types.js";

const VALID_MODES: readonly AgyExecutionMode[] = ["default", "accept-edits", "auto", "plan"];

const SUBCOMMANDS: readonly { value: string; description: string }[] = [
  { value: "status", description: "Show active mode, tier, warm sessions, and MCP stats" },
  { value: "config", description: "View or interactively edit all bridge options" },
  { value: "set", description: "Set any bridge option: /agy set <key> <value> [--project]" },
  { value: "get", description: "Inspect a single bridge option: /agy get <key>" },
  { value: "reset", description: "Reset one option or all: /agy reset <key|all> [--project]" },
  { value: "mode", description: "Switch execution mode live (default, accept-edits, auto, plan)" },
  { value: "restart", description: "Restart warm ACP workers to apply spawn-time options" },
  { value: "usage", description: "Show 5-hour and weekly Antigravity quota bars" },
  { value: "doctor", description: "Run binary, ACP, loopback MCP, quota, and compaction health checks" },
  { value: "setup", description: "Check everything and guide first-time setup (compaction model)" },
  { value: "compaction", description: "Pick the compaction summary model from the full list: /agy compaction [provider/modelId]" },
  { value: "login", description: "Launch official `agy login` authentication" },
];

export interface CommandConfigOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export function getAgyCommandCompletions(argumentPrefix: string): AutocompleteItem[] | null {
  const hasTrailingSpace = /\s$/.test(argumentPrefix);
  const tokens = argumentPrefix.trim().split(/\s+/).filter(Boolean);

  // Completing top-level subcommand
  if (tokens.length === 0 || (tokens.length === 1 && !hasTrailingSpace)) {
    const prefix = (tokens[0] ?? "").toLowerCase();
    const matches = SUBCOMMANDS.filter((s) => s.value.startsWith(prefix)).map((s) => ({
      value: s.value,
      label: s.value,
      description: s.description,
    }));
    return matches.length > 0 ? matches : null;
  }

  const sub = tokens[0]!.toLowerCase();

  // `/agy mode <mode>`
  if (sub === "mode") {
    const valPrefix = hasTrailingSpace ? "" : (tokens[1] ?? "").toLowerCase();
    if (tokens.length <= 2) {
      return VALID_MODES.filter((m) => m.startsWith(valPrefix)).map((m) => ({
        value: `mode ${m}`,
        label: m,
        description: "ACP execution mode",
      }));
    }
    return null;
  }

  // `/agy config <list|get|set|reset>`
  if (sub === "config" && (tokens.length === 1 || (tokens.length === 2 && !hasTrailingSpace))) {
    const prefix = hasTrailingSpace ? "" : (tokens[1] ?? "").toLowerCase();
    const actions = [
      { value: "list", desc: "List all options and current values" },
      { value: "get", desc: "Inspect one option" },
      { value: "set", desc: "Set and persist an option" },
      { value: "reset", desc: "Reset one option or all to defaults" },
    ];
    return actions
      .filter((a) => a.value.startsWith(prefix))
      .map((a) => ({
        value: `config ${a.value}`,
        label: a.value,
        description: a.desc,
      }));
  }

  // Normalize `/agy config set ...` -> action = "set", keyIdx = 2; `/agy set ...` -> action = "set", keyIdx = 1
  const isNested = sub === "config";
  const action = isNested ? (tokens[1] ?? "").toLowerCase() : sub;
  const keyIdx = isNested ? 2 : 1;
  const basePrefix = isNested ? `config ${action}` : action;

  if (action === "get" || action === "set" || action === "reset") {
    // Completing key name
    if (tokens.length === keyIdx || (tokens.length === keyIdx + 1 && !hasTrailingSpace)) {
      const prefix = hasTrailingSpace ? "" : (tokens[keyIdx] ?? "").toLowerCase();
      const items: AutocompleteItem[] = [];
      if (action === "reset" && "all".startsWith(prefix)) {
        items.push({
          value: `${basePrefix} all`,
          label: "all",
          description: "Reset every option in scope back to defaults",
        });
      }
      for (const spec of CONFIG_OPTION_SPECS) {
        if (spec.key.toLowerCase().startsWith(prefix)) {
          items.push({
            value: `${basePrefix} ${spec.key}`,
            label: spec.key,
            description: spec.description,
          });
        }
      }
      return items.length > 0 ? items : null;
    }

    // Completing value for `set <key> <value>`
    if (
      action === "set" &&
      (tokens.length === keyIdx + 1 || (tokens.length === keyIdx + 2 && !hasTrailingSpace))
    ) {
      const spec = findConfigOptionSpec(tokens[keyIdx] ?? "");
      if (!spec) return null;
      const valPrefix = hasTrailingSpace ? "" : (tokens[keyIdx + 1] ?? "").toLowerCase();
      const candidates =
        spec.type === "enum"
          ? [...(spec.values ?? [])]
          : spec.type === "boolean"
            ? ["true", "false"]
            : spec.type === "string[]"
              ? ["none"]
              : [];
      const matches = candidates
        .filter((v) => v.startsWith(valPrefix))
        .map((v) => ({
          value: `${basePrefix} ${spec.key} ${v}`,
          label: v,
          description: spec.description,
        }));
      return matches.length > 0 ? matches : null;
    }
  }

  return null;
}

export function formatConfigList(config: BridgeConfig, env: NodeJS.ProcessEnv = process.env): string {
  const defaults = defaultConfig();
  const lines: string[] = [
    "Antigravity Bridge Configuration (/agy set <key> <value> [--project]):",
    "=".repeat(64),
  ];
  for (const spec of CONFIG_OPTION_SPECS) {
    const current = formatConfigValue(config[spec.key]);
    const def = formatConfigValue(defaults[spec.key]);
    const envSet = env[spec.env] !== undefined && env[spec.env] !== "";
    const markers: string[] = [];
    if (current !== def) markers.push("modified");
    if (envSet) markers.push(`env:${spec.env}`);
    if (spec.globalOnly) markers.push("global-only");
    if (spec.requiresRestart) markers.push("restart");
    const suffix = markers.length > 0 ? ` [${markers.join(", ")}]` : "";
    lines.push(`  ${spec.key} = ${current}${suffix}`);
  }
  lines.push("");
  lines.push("Tips: /agy get <key> | /agy set <key> <value> [--project] | /agy reset <key|all> | /agy restart");
  return lines.join("\n");
}

export function formatSingleConfigOption(
  spec: ConfigOptionSpec,
  config: BridgeConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const defaults = defaultConfig();
  const constraint =
    spec.type === "enum"
      ? `enum (${spec.values?.join(" | ")})`
      : spec.type === "integer"
        ? `integer (${spec.min}..${spec.max})`
        : spec.type;
  const envVal = env[spec.env];
  const lines = [
    `${spec.key} = ${formatConfigValue(config[spec.key])}`,
    `  Default:     ${formatConfigValue(defaults[spec.key])}`,
    `  Type:        ${constraint}`,
    `  Scope:       ${spec.globalOnly ? "global-only (ignored in .pi/antigravity-bridge.json for security)" : "global or project"}`,
    `  Env var:     ${spec.env}${envVal ? ` (active override: ${envVal})` : ""}`,
    `  Description: ${spec.description}`,
  ];
  if (spec.requiresRestart) {
    lines.push("  Note:        Applies to new workers immediately; run `/agy restart` for warm sessions.");
  }
  return lines.join("\n");
}

function extractScopeAndArgs(tokens: readonly string[]): { scope: ConfigScope; args: string[] } {
  let scope: ConfigScope = "global";
  const args: string[] = [];
  for (const token of tokens) {
    if (token === "--project" || token === "-p") {
      scope = "project";
    } else if (token === "--global" || token === "-g") {
      scope = "global";
    } else {
      args.push(token);
    }
  }
  return { scope, args };
}

function compactionDoctorLine(ctx: ExtensionCommandContext, manager: BridgeSessionManager): string {
  const check = checkCompactionModel(ctx.modelRegistry, manager.config.compactionModel);
  return check.ok
    ? `[OK] Compaction model: ${manager.config.compactionModel}`
    : `[WARN] Compaction model: ${check.reason} Run /agy setup.`;
}

export async function runDoctorReport(
  manager: BridgeSessionManager,
  tasksWidget: TasksWidgetController,
  cwd = process.cwd(),
): Promise<string> {
  const lines: string[] = ["Antigravity Bridge Doctor", "=".repeat(32)];

  // 1. Binary check
  try {
    const bin = await probeAgyBinary(manager.config.agyBin);
    lines.push(`[OK] agy binary: ${bin.resolvedPath} (v${bin.version})`);
  } catch (err) {
    lines.push(`[FAIL] agy binary: ${err instanceof Error ? err.message : String(err)}`);
    return lines.join("\n");
  }

  // 2. Live ACP handshake + catalog check
  try {
    const models = await manager.refreshCatalog();
    const tier = manager.tier?.name ?? "unknown";
    const info = manager.initializeInfo?.agentInfo;
    lines.push(
      `[OK] ACP handshake: ${info?.name ?? "Antigravity"} ${info?.version ?? ""} (tier: ${tier}, ${models.length} base models)`,
    );
    const caps = manager.initializeInfo?.agentCapabilities;
    lines.push(
      `[OK] Capabilities: http-mcp=${Boolean(caps?.mcpCapabilities?.http)}, resume=${Boolean(caps?.sessionCapabilities?.resume)}, fork=${Boolean(caps?.sessionCapabilities?.fork)}, image=${Boolean(caps?.promptCapabilities?.image)}`,
    );
  } catch (err) {
    lines.push(`[FAIL] ACP handshake: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3. Loopback HTTP MCP self-test
  if (manager.config.toolMode !== "native") {
    const testServer = new HybridMcpServer({
      preDetachMs: 5_000,
      progressIntervalMs: 1_000,
      onToolCall: async () => ({ content: [{ type: "text", text: "ok" }] }),
    });
    try {
      await testServer.start();
      const cfg = testServer.toAcpServerConfig();
      const auth = cfg.headers?.[0]?.value ?? "";
      const resp = await fetch(cfg.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: auth },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: {} }),
      });
      if (resp.ok) {
        lines.push(`[OK] Hybrid loopback MCP self-test: ${cfg.url} (bearer auth verified)`);
      } else {
        lines.push(`[FAIL] Hybrid loopback MCP self-test: HTTP ${resp.status}`);
      }
    } catch (err) {
      lines.push(
        `[FAIL] Hybrid loopback MCP self-test: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      await testServer.close();
    }
  } else {
    lines.push("[INFO] Hybrid loopback MCP: disabled via config");
  }

  // 3b. What Antigravity is actually offered. A `pi` mode session with nothing bridged
  // is the signature of Pi's toolset not reaching the bridge, which looks from the
  // outside like the tool policy and omo's directives being ignored.
  const catalog = manager.getActiveBinding()?.lastCatalog;
  const policy = manager.config.toolPolicyPrompt ? "on" : "off";
  if (!catalog) {
    lines.push(
      `[INFO] Tools: mode=${manager.config.toolMode}, policy=${policy} (no active session yet; counts appear after the first turn)`,
    );
  } else if (manager.config.toolMode !== "native" && catalog.bridged.length === 0) {
    lines.push(
      `[WARN] Tools: mode=${manager.config.toolMode}, policy=${policy}, but 0 Pi tools were bridged. Antigravity is running on its own tools only, and no tool policy was sent.`,
    );
  } else {
    lines.push(
      `[OK] Tools: mode=${manager.config.toolMode}, policy=${policy}, bridged=${catalog.bridged.length}, left native=${catalog.excludedNative.length}`,
    );
  }
  // Fork detection compares anchors against the host's session id; without it a forked
  // session can resume the Antigravity session it forked away from.
  lines.push(
    manager.hostSessionId
      ? `[OK] Host session id readable (fork detection active)`
      : `[WARN] Host session id not readable - fork detection is inactive; summaries are still routed by streamKind`,
  );
  lines.push(
    `[INFO] Standing context blocks: ${
      manager.config.contextBlocks.length > 0 ? manager.config.contextBlocks.join(", ") : "(disabled)"
    }`,
  );

  // 4. Quota check
  try {
    const snap = await manager.quota.get({ force: true });
    lines.push(`[OK] Quota check: ${snap.groups.length} quota groups loaded`);
  } catch (err) {
    lines.push(`[WARN] Quota check: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 5. Runtime state & active bindings
  const bindings = manager.listBindings();
  const activeBinding = manager.getActiveBinding();
  lines.push(
    `[INFO] Mode: ${manager.mode} | Headless permission: ${manager.config.headlessPermissionPolicy} | Warm sessions: ${bindings.length} | Active background tasks: ${tasksWidget.hasActiveBackgroundWork() ? "yes" : "no"}`,
  );
  if (activeBinding?.lastCatalog) {
    const c = activeBinding.lastCatalog;
    lines.push(
      `[INFO] Hybrid MCP tools: ${c.bridged.length} bridged, ${c.excludedNative.length} native-excluded, ${c.omissions.length} schema-omitted`,
    );
  }
  const logStats = manager.logger.stats;
  lines.push(
    `[INFO] Logger: debug=${manager.logger.isDebug}, errors=${logStats.errors}, warnings=${logStats.warnings}, path=${logStats.currentFile}`,
  );
  const ignoredProjectKeys = getIgnoredProjectConfigKeys({ cwd });
  if (ignoredProjectKeys.length > 0) {
    lines.push(
      `[WARN] Project config (.pi/antigravity-bridge.json) contains global-only key(s) ignored for security: ${ignoredProjectKeys.join(", ")}`,
    );
  }

  return lines.join("\n");
}

async function applySetOption(
  rawKey: string,
  rawValue: string,
  scope: ConfigScope,
  ctx: ExtensionCommandContext,
  manager: BridgeSessionManager,
  notify: (msg: string, level?: "info" | "warning" | "error") => void,
  configOptions?: CommandConfigOptions,
): Promise<void> {
  const parsed = parseConfigOptionValue(rawKey, rawValue);
  if (!parsed.ok) {
    notify(parsed.error, "error");
    return;
  }

  if (scope === "project" && !isProjectScopedKeyAllowed(parsed.spec.key)) {
    notify(
      `Option "${parsed.spec.key}" is global-only for security and cannot be saved to project config (.pi/antigravity-bridge.json). Set it globally with \`/agy set ${parsed.spec.key} ${rawValue}\` or via ${parsed.spec.env}.`,
      "error",
    );
    return;
  }

  const saved = saveConfigOption({
    key: parsed.spec.key,
    value: parsed.value,
    scope,
    cwd: ctx.cwd,
    homeDir: configOptions?.homeDir,
    env: configOptions?.env,
  });

  manager.updateConfig(saved.config);
  if (parsed.spec.key === "mode") {
    await manager.setMode(saved.config.mode);
  }

  const notes: string[] = [
    `Set ${parsed.spec.key} = ${formatConfigValue(parsed.value)} (saved to ${saved.filePath})`,
  ];
  if (saved.envOverride) {
    notes.push(
      `Warning: ${saved.envOverride} is set in the environment and currently overrides the saved file value.`,
    );
  }
  if (parsed.spec.requiresRestart && manager.listBindings().length > 0) {
    notes.push("Run `/agy restart` to apply this change to currently warm ACP sessions.");
  }
  notify(notes.join("\n"), saved.envOverride ? "warning" : "info");
}

async function interactiveConfigEditor(
  scope: ConfigScope,
  ctx: ExtensionCommandContext,
  manager: BridgeSessionManager,
  notify: (msg: string, level?: "info" | "warning" | "error") => void,
  configOptions?: CommandConfigOptions,
): Promise<void> {
  const specs =
    scope === "project"
      ? CONFIG_OPTION_SPECS.filter((s) => isProjectScopedKeyAllowed(s.key))
      : CONFIG_OPTION_SPECS;
  const labels = specs.map(
    (s) => `${s.key} = ${formatConfigValue(manager.config[s.key])}  (${s.description})`,
  );
  const picked = await ctx.ui.select(
    `Antigravity Bridge Config (${scope} scope) - select option to edit`,
    labels,
  );
  if (!picked) return;
  const idx = labels.indexOf(picked);
  const spec = idx >= 0 ? specs[idx] : undefined;
  if (!spec) return;

  let nextRaw: string | undefined;
  if (spec.type === "enum" && spec.values) {
    nextRaw = await ctx.ui.select(
      `${spec.key} (current: ${formatConfigValue(manager.config[spec.key])})`,
      [...spec.values],
    );
  } else if (spec.type === "boolean") {
    nextRaw = await ctx.ui.select(
      `${spec.key} (current: ${String(manager.config[spec.key])})`,
      ["true", "false"],
    );
  } else {
    const current = formatConfigValue(manager.config[spec.key]);
    const hint =
      spec.type === "integer"
        ? `Integer ${spec.min}..${spec.max} (current: ${current})`
        : spec.type === "string[]"
          ? `Comma-separated list or 'none' (current: ${current})`
          : `Current: ${current}`;
    nextRaw = await ctx.ui.input(`Set ${spec.key}`, hint);
  }

  if (nextRaw === undefined) return;
  await applySetOption(spec.key, nextRaw, scope, ctx, manager, notify, configOptions);
}

export async function handleAgyCommand(
  rawArgs: string,
  ctx: ExtensionCommandContext,
  manager: BridgeSessionManager,
  tasksWidget: TasksWidgetController,
  configOptions?: CommandConfigOptions,
): Promise<void> {
  const parts = rawArgs.trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] ?? "status").toLowerCase();

  const notify = (msg: string, level: "info" | "warning" | "error" = "info") => {
    if (ctx.hasUI) ctx.ui.notify(msg, level);
  };

  switch (sub) {
    case "doctor": {
      notify("Running Antigravity bridge doctor...", "info");
      const report = await runDoctorReport(manager, tasksWidget, ctx.cwd);
      notify(`${report}\n${compactionDoctorLine(ctx, manager)}`, "info");
      return;
    }

    case "compaction": {
      const current = manager.config.compactionModel;
      const requested = parts[1];
      if (requested) {
        const check = checkCompactionModel(ctx.modelRegistry, requested);
        if (!check.ok) {
          notify(check.reason, "error");
          return;
        }
        await applySetOption("compactionModel", requested, "global", ctx, manager, notify, configOptions);
        return;
      }
      const candidates = listCompactionCandidates(ctx);
      if (candidates.length === 0) {
        notify("No non-Antigravity models with credentials were found in Pi. Add a provider first.", "warning");
        return;
      }
      if (!ctx.hasUI) return;
      const picked = await pickCompactionModel(ctx, current);
      if (picked) {
        await applySetOption("compactionModel", picked, "global", ctx, manager, notify, configOptions);
      } else {
        notify(current ? `Compaction model unchanged: ${current}` : "No compaction model chosen.", "info");
      }
      return;
    }

    case "setup": {
      notify("Checking Antigravity bridge setup...", "info");
      const report = await runDoctorReport(manager, tasksWidget, ctx.cwd);
      const compaction = checkCompactionModel(ctx.modelRegistry, manager.config.compactionModel);
      notify(`${report}\n${compactionDoctorLine(ctx, manager)}`, compaction.ok ? "info" : "warning");
      if (compaction.ok) return;
      if (!ctx.hasUI) {
        notify("Set one with `/agy set compactionModel <provider/modelId>`.", "warning");
        return;
      }
      const picked = await pickCompactionModel(ctx, manager.config.compactionModel);
      if (picked) {
        await applySetOption("compactionModel", picked, "global", ctx, manager, notify, configOptions);
      } else {
        notify("No compaction model chosen; compaction is skipped until you run /agy setup.", "warning");
      }
      return;
    }

    case "usage":
    case "quota": {
      try {
        const snap = await manager.quota.get({ force: true });
        notify(formatDetailedQuotaReport(snap), "info");
      } catch (err) {
        notify(
          `Failed to read quota via \`agy usage --json\`: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
      return;
    }

    case "mode": {
      const { scope, args } = extractScopeAndArgs(parts.slice(1));
      const requested = args[0]?.toLowerCase() as AgyExecutionMode | undefined;
      if (!requested) {
        if (ctx.hasUI) {
          const picked = await ctx.ui.select(
            `Select Antigravity execution mode (current: ${manager.mode})`,
            [...VALID_MODES],
          );
          if (picked && VALID_MODES.includes(picked as AgyExecutionMode)) {
            await applySetOption("mode", picked, scope, ctx, manager, notify, configOptions);
          }
        } else {
          notify(
            `Current Antigravity mode: ${manager.mode} (valid: ${VALID_MODES.join(", ")})`,
            "info",
          );
        }
        return;
      }
      await applySetOption("mode", requested, scope, ctx, manager, notify, configOptions);
      return;
    }

    case "set": {
      const { scope, args } = extractScopeAndArgs(parts.slice(1));
      const key = args[0];
      const value = args.slice(1).join(" ");
      if (!key || !value) {
        notify(
          "Usage: /agy set <key> <value> [--project]\nRun `/agy config list` to see all options.",
          "error",
        );
        return;
      }
      await applySetOption(key, value, scope, ctx, manager, notify, configOptions);
      return;
    }

    case "get": {
      const key = parts[1];
      if (!key) {
        notify(formatConfigList(manager.config, configOptions?.env), "info");
        return;
      }
      const spec = findConfigOptionSpec(key);
      if (!spec) {
        notify(
          `Unknown option "${key}". Valid keys: ${CONFIG_OPTION_SPECS.map((s) => s.key).join(", ")}`,
          "error",
        );
        return;
      }
      notify(formatSingleConfigOption(spec, manager.config, configOptions?.env), "info");
      return;
    }

    case "reset": {
      const { scope, args } = extractScopeAndArgs(parts.slice(1));
      const target = args[0];
      if (!target) {
        notify("Usage: /agy reset <key|all> [--project]", "error");
        return;
      }
      if (target.toLowerCase() === "all") {
        const res = resetConfigOption({
          key: "all",
          scope,
          cwd: ctx.cwd,
          homeDir: configOptions?.homeDir,
          env: configOptions?.env,
        });
        manager.updateConfig(res.config);
        await manager.setMode(res.config.mode);
        notify(
          `Reset ${res.removedKeys.length} option(s) in ${res.filePath} back to defaults.`,
          "info",
        );
        return;
      }
      const spec = findConfigOptionSpec(target);
      if (!spec) {
        notify(
          `Unknown option "${target}". Valid keys: ${CONFIG_OPTION_SPECS.map((s) => s.key).join(", ")}`,
          "error",
        );
        return;
      }
      const res = resetConfigOption({
        key: spec.key,
        scope,
        cwd: ctx.cwd,
        homeDir: configOptions?.homeDir,
        env: configOptions?.env,
      });
      manager.updateConfig(res.config);
      if (spec.key === "mode") {
        await manager.setMode(res.config.mode);
      }
      notify(
        `Reset ${spec.key} to ${formatConfigValue(res.config[spec.key])} (updated ${res.filePath}).`,
        "info",
      );
      return;
    }

    case "config": {
      const { scope, args } = extractScopeAndArgs(parts.slice(1));
      const action = args[0]?.toLowerCase();
      if (!action) {
        if (ctx.hasUI) {
          await interactiveConfigEditor(scope, ctx, manager, notify, configOptions);
        } else {
          notify(formatConfigList(manager.config, configOptions?.env), "info");
        }
        return;
      }
      if (action === "list") {
        notify(formatConfigList(manager.config, configOptions?.env), "info");
        return;
      }
      if (action === "get") {
        const forwarded = args.slice(1).join(" ");
        await handleAgyCommand(`get ${forwarded}`, ctx, manager, tasksWidget, configOptions);
        return;
      }
      if (action === "set") {
        const flag = scope === "project" ? " --project" : "";
        const forwarded = args.slice(1).join(" ");
        await handleAgyCommand(`set ${forwarded}${flag}`, ctx, manager, tasksWidget, configOptions);
        return;
      }
      if (action === "reset") {
        const flag = scope === "project" ? " --project" : "";
        const forwarded = args.slice(1).join(" ");
        await handleAgyCommand(`reset ${forwarded}${flag}`, ctx, manager, tasksWidget, configOptions);
        return;
      }
      // Shorthand: `/agy config <key>` shows it; `/agy config <key> <value>` sets it!
      if (findConfigOptionSpec(action)) {
        if (args.length === 1) {
          await handleAgyCommand(`get ${action}`, ctx, manager, tasksWidget, configOptions);
        } else {
          const flag = scope === "project" ? " --project" : "";
          await handleAgyCommand(
            `set ${args.join(" ")}${flag}`,
            ctx,
            manager,
            tasksWidget,
            configOptions,
          );
        }
        return;
      }
      notify(
        "Usage: /agy config [list | get <key> | set <key> <value> [--project] | reset <key|all> [--project]]",
        "error",
      );
      return;
    }

    case "restart": {
      const count = await manager.restartWorkers();
      notify(
        count > 0
          ? `Restarted ${count} warm Antigravity worker(s). Next turn will spawn with updated settings.`
          : "No warm Antigravity workers running; next turn will spawn with current settings.",
        "info",
      );
      return;
    }

    case "status": {
      const binding = manager.getActiveBinding();
      const lines = [
        `Antigravity Bridge Status`,
        `  Mode: ${manager.mode} | Tools: ${manager.config.toolMode} | Headless policy: ${manager.config.headlessPermissionPolicy}`,
        `  Tier: ${manager.tier?.name ?? "unknown"} | Debug: ${manager.config.debug ? "on" : "off"}`,
        binding
          ? `  Active session: ${binding.acpSessionId} (model=${binding.modelId}, thought=${binding.thoughtLevel ?? "n/a"}, pid=${binding.transport.process?.pid ?? "mock"}, ctx=${binding.coordinator.lastContextUsed})`
          : `  Active session: none (spawns on first turn)`,
      ];
      notify(lines.join("\n"), "info");
      return;
    }

    case "login": {
      notify(`Launching official \`${manager.config.agyBin} login\`...`, "info");
      await new Promise<void>((resolve) => {
        const child = spawn(manager.config.agyBin, ["login"], { stdio: "inherit" });
        child.once("exit", () => resolve());
        child.once("error", (err) => {
          notify(`Failed to launch login: ${err.message}`, "error");
          resolve();
        });
      });
      return;
    }

    default: {
      notify(
        "Usage: /agy [status | config | set <key> <value> [--project] | get <key> | reset <key|all> | mode <mode> | restart | usage | doctor | setup | compaction | login]",
        "info",
      );
    }
  }
}
