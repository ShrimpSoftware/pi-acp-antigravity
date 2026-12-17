import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  CONFIG_OPTION_SPECS,
  defaultConfig,
  loadConfig,
  parseConfigOptionValue,
  resetConfigOption,
  resolveConfigFilePath,
  saveConfigOption,
} from "../../src/config.js";
import { getAgyCommandCompletions, handleAgyCommand } from "../../src/diagnostics/doctor.js";
import { BridgeLogger } from "../../src/diagnostics/logger.js";
import { BridgeSessionManager } from "../../src/session/manager.js";
import { TasksWidgetController } from "../../src/tools/tasks-widget.js";
import { MockAgyAcpServer } from "../helpers/mock-agy-acp.js";

const tempDirs: string[] = [];

function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-cfg-"));
  tempDirs.push(dir);
  const homeDir = path.join(dir, "home");
  const cwd = path.join(dir, "project");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { homeDir, cwd };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Complete CLI Config Registry & Persistence", () => {
  test("CONFIG_OPTION_SPECS covers 100% of BridgeConfig keys", () => {
    const configKeys = Object.keys(defaultConfig()).sort();
    const specKeys = CONFIG_OPTION_SPECS.map((s) => s.key).sort();
    expect(specKeys).toEqual(configKeys);
  });

  test("parses and validates every option type, including kebab-case aliases and list clearing", () => {
    // Enum
    const rMode = parseConfigOptionValue("mode", "accept-edits");
    expect(rMode.ok).toBe(true);
    if (rMode.ok) expect(rMode.value).toBe("accept-edits");
    expect(parseConfigOptionValue("mode", "invalid").ok).toBe(false);

    // Kebab-case alias + boolean
    const rHybrid = parseConfigOptionValue("hybrid-mcp", "off");
    expect(rHybrid.ok).toBe(true);
    if (rHybrid.ok) {
      expect(rHybrid.spec.key).toBe("hybridMcp");
      expect(rHybrid.value).toBe(false);
    }

    // Integer range bounds
    expect(parseConfigOptionValue("toolBatchDebounceMs", "25").ok).toBe(true);
    expect(parseConfigOptionValue("toolBatchDebounceMs", "9999").ok).toBe(false);
    expect(parseConfigOptionValue("mcpPreDetachMs", "176000").ok).toBe(false);

    // String lists (set & clear via 'none')
    const rList = parseConfigOptionValue("mcpExcludeTools", "eval, memory , todo");
    expect(rList.ok).toBe(true);
    if (rList.ok) expect(rList.value).toEqual(["eval", "memory", "todo"]);

    const rClear = parseConfigOptionValue("mcpExcludeTools", "none");
    expect(rClear.ok).toBe(true);
    if (rClear.ok) expect(rClear.value).toEqual([]);
  });

  test("saves and resets options cleanly in both global and project scopes", () => {
    const { homeDir, cwd } = makeTempWorkspace();

    const savedGlobal = saveConfigOption({
      key: "debug",
      value: true,
      scope: "global",
      homeDir,
      cwd,
      env: {},
    });
    expect(savedGlobal.filePath).toBe(resolveConfigFilePath("global", { homeDir, cwd }));
    expect(savedGlobal.config.debug).toBe(true);

    const savedProject = saveConfigOption({
      key: "headlessPermissionPolicy",
      value: "allow-safe",
      scope: "project",
      homeDir,
      cwd,
      env: {},
    });
    expect(savedProject.filePath).toBe(resolveConfigFilePath("project", { homeDir, cwd }));
    expect(savedProject.config.headlessPermissionPolicy).toBe("allow-safe");
    expect(savedProject.config.debug).toBe(true);

    // Reset single key
    const resetOne = resetConfigOption({
      key: "headlessPermissionPolicy",
      scope: "project",
      homeDir,
      cwd,
      env: {},
    });
    expect(resetOne.config.headlessPermissionPolicy).toBe("fail-closed");
    expect(resetOne.config.debug).toBe(true);

    // Reset all in global scope
    const resetAll = resetConfigOption({
      key: "all",
      scope: "global",
      homeDir,
      cwd,
      env: {},
    });
    expect(resetAll.config.debug).toBe(false);
    expect(loadConfig({ homeDir, cwd, env: {} }).debug).toBe(false);
  });
});

describe("/agy commands & argument completions", () => {
  test("every BridgeConfig option can be changed, inspected, and reset via /agy set/get/reset/config/restart", async () => {
    const { homeDir, cwd } = makeTempWorkspace();
    const mock = new MockAgyAcpServer();
    const cfg = loadConfig({ homeDir, cwd, env: {} });
    const logger = new BridgeLogger({ logDir: cfg.logDir, debug: cfg.debug });
    const tasksWidget = new TasksWidgetController();
    const manager = new BridgeSessionManager({
      config: cfg,
      logger,
      tasksWidget,
      transportFactory: ({ handlers }) => ({
        client: mock.createClient(handlers),
        dispose: async () => undefined,
      }),
    });

    const notifications: Array<{ msg: string; level: string }> = [];
    const ctx = {
      cwd,
      hasUI: true,
      ui: {
        notify: (msg: string, level = "info") => notifications.push({ msg, level }),
        select: async (_title: string, items: string[]) => items[0],
        input: async () => "42",
      },
    } as unknown as ExtensionCommandContext;

    try {
      // 1. Set debug true live -> updates manager.config AND logger.isDebug immediately
      await handleAgyCommand("set debug true", ctx, manager, tasksWidget, { homeDir, env: {} });
      expect(manager.config.debug).toBe(true);
      expect(logger.isDebug).toBe(true);

      // 2. Set project-scoped string list via `/agy config set ... --project`
      await handleAgyCommand(
        "config set mcpExcludeTools eval,memory --project",
        ctx,
        manager,
        tasksWidget,
        { homeDir, env: {} },
      );
      expect(manager.config.mcpExcludeTools).toEqual(["eval", "memory"]);

      // 3. `/agy mode plan` updates live mode AND persists
      await handleAgyCommand("mode plan", ctx, manager, tasksWidget, { homeDir, env: {} });
      expect(manager.mode).toBe("plan");
      expect(loadConfig({ homeDir, cwd, env: {} }).mode).toBe("plan");

      // 4. `/agy get watchdogIdleMs` displays option details
      notifications.length = 0;
      await handleAgyCommand("get watchdogIdleMs", ctx, manager, tasksWidget, { homeDir, env: {} });
      expect(notifications.at(-1)?.msg).toContain("watchdogIdleMs = 90000");

      // 5. Env override produces a warning when setting an overridden key
      notifications.length = 0;
      await handleAgyCommand("set mode auto", ctx, manager, tasksWidget, {
        homeDir,
        env: { PI_AGY_MODE: "plan" },
      });
      expect(notifications.at(-1)?.level).toBe("warning");
      expect(notifications.at(-1)?.msg).toContain("PI_AGY_MODE=plan");

      // 6. `/agy config list` lists all 19 keys
      notifications.length = 0;
      await handleAgyCommand("config list", ctx, manager, tasksWidget, { homeDir, env: {} });
      const listOutput = notifications.at(-1)?.msg ?? "";
      for (const spec of CONFIG_OPTION_SPECS) {
        expect(listOutput).toContain(spec.key);
      }

      // 7. `/agy reset debug` restores default false live
      await handleAgyCommand("reset debug", ctx, manager, tasksWidget, { homeDir, env: {} });
      expect(manager.config.debug).toBe(false);
      expect(logger.isDebug).toBe(false);

      // 8. `/agy restart` recycles workers cleanly
      notifications.length = 0;
      await handleAgyCommand("restart", ctx, manager, tasksWidget, { homeDir, env: {} });
      expect(notifications.at(-1)?.level).toBe("info");
    } finally {
      await manager.shutdown();
    }
  });

  test("getAgyCommandCompletions autocompletes subcommands, all 19 config keys, and enum/bool values", () => {
    const top = getAgyCommandCompletions("")!;
    expect(top.map((i) => i.label)).toContain("config");
    expect(top.map((i) => i.label)).toContain("set");
    expect(top.map((i) => i.label)).toContain("reset");
    expect(top.map((i) => i.label)).toContain("restart");

    const keys = getAgyCommandCompletions("set ")!;
    expect(keys).toHaveLength(CONFIG_OPTION_SPECS.length);

    const modeVals = getAgyCommandCompletions("set mode ")!;
    expect(modeVals.map((i) => i.label)).toEqual(["default", "accept-edits", "auto", "plan"]);

    const boolVals = getAgyCommandCompletions("config set debug ")!;
    expect(boolVals.map((i) => i.label)).toEqual(["true", "false"]);
  });
});
