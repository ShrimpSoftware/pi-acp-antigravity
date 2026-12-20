import type {
  Api,
  Model,
  Provider,
  RefreshModelsContext,
} from "@earendil-works/pi-ai";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { findExecutableInPath } from "./acp/binary.js";
import { terminateAllAgyProcesses } from "./acp/process.js";
import { formatCompactQuotaStatus } from "./catalog/quota.js";
import { loadConfig, saveConfigOption } from "./config.js";
import { getAgyCommandCompletions, handleAgyCommand } from "./diagnostics/doctor.js";
import type { AcpCreateElicitationResult, AcpRequestPermissionResult } from "./acp/protocol.js";
import { BridgeLogger } from "./diagnostics/logger.js";
import { detectHostEnvironment } from "./mcp/classifier.js";
import { findLatestAnchorFromEntries } from "./session/anchor.js";
import {
  checkCompactionModel,
  endedForCompaction,
  handleBeforeCompact,
} from "./session/compaction.js";
import { BridgeSessionManager } from "./session/manager.js";
import type { MirrorToolDetails } from "./tools/mirror-registry.js";
import { registerMirrorTools, syncMirrorToolActivation } from "./tools/mirror-tools.js";
import {
  loadProjectPermissionRules,
  resolveElicitationRequest,
  resolvePermissionRequest,
} from "./tools/permissions.js";
import { TasksWidgetController } from "./tools/tasks-widget.js";
import {
  ANCHOR_ENTRY_TYPE,
  PROVIDER_ID,
  PROVIDER_NAME,
  type SessionAnchor,
} from "./types.js";

function isAntigravityModel(model: { provider?: string } | undefined): boolean {
  return model?.provider === PROVIDER_ID;
}


export default function antigravityBridgeExtension(pi: ExtensionAPI): void {
  let latestCtx: ExtensionContext | undefined;
  let warnedAutoPermissionBypass = false;
  let warnedCompactionSetup = false;
  let config = loadConfig();
  const logger = new BridgeLogger({ logDir: config.logDir, debug: config.debug });
  const tasksWidget = new TasksWidgetController();

  const manager = new BridgeSessionManager({
    config,
    logger,
    tasksWidget,
    getWorkingDirectory: () => latestCtx?.cwd ?? process.cwd(),
    getModelRegistry: () => latestCtx?.modelRegistry,
    hostMarksMainTurns: detectHostEnvironment().marksMainTurns,
    resolveInteraction: {
      permission: (params): Promise<AcpRequestPermissionResult> =>
        resolvePermissionRequest(
          params,
          latestCtx,
          manager.config.headlessPermissionPolicy,
          undefined,
          latestCtx?.cwd,
          manager.mode,
        ),
      question: (params): Promise<AcpCreateElicitationResult> =>
        resolveElicitationRequest(params, latestCtx),
    },
    getHostSessionId: () => {
      try {
        const sm = latestCtx?.sessionManager as { getSessionId?: () => unknown } | undefined;
        const id = sm?.getSessionId?.();
        return typeof id === "string" && id.length > 0 ? id : undefined;
      } catch {
        return undefined;
      }
    },
    getPersistedAnchor: async () => {
      try {
        const sm = latestCtx?.sessionManager as { getBranch?: () => unknown } | undefined;
        const raw = sm?.getBranch?.();
        const entries = raw instanceof Promise ? await raw : raw;
        return Array.isArray(entries) ? findLatestAnchorFromEntries(entries) : undefined;
      } catch {
        return undefined;
      }
    },
    onAnchorUpdate: (anchor: SessionAnchor) => {
      try {
        pi.appendEntry(ANCHOR_ENTRY_TYPE, anchor);
      } catch {
        // Ignore if sessionManager is not attached yet.
      }
    },
  });

  // 1. Register native Pi `Provider` with dynamic `refreshModels(ctx)` and ambient CLI auth
  const provider: Provider<Api> = {
    id: PROVIDER_ID,
    name: PROVIDER_NAME,
    auth: {
      apiKey: {
        name: "Antigravity CLI (agy login)",
        resolve: async () => {
          const found = findExecutableInPath(manager.config.agyBin);
          return found ? { auth: { apiKey: "agy-cli-oauth" } } : undefined;
        },
      },
    },
    getModels: () => manager.getModels(),
    refreshModels: async (ctx: RefreshModelsContext) => {
      // Restore stored cache immediately when available
      if (ctx.stored?.models && ctx.stored.models.length > 0) {
        const storedChatModels = ctx.stored.models.filter(
          (m): m is Model<Api> => "contextWindow" in m && m.provider === PROVIDER_ID,
        );
        if (storedChatModels.length > 0) {
          manager.setCachedModels(storedChatModels);
        }
      }
      if (!ctx.allowNetwork) return;

      const discovered = await manager.refreshCatalog(ctx.signal);
      if (discovered.length > 0) {
        await ctx.publish({
          persist: {
            models: discovered,
            checkedAt: Date.now(),
          },
          update: () => {
            manager.setCachedModels(discovered);
          },
        });
      }
    },
    stream: (model, context, options) =>
      manager.stream(model, context, {
        signal: options?.signal,
        sessionId: options?.sessionId,
        streamKind: (options as { streamKind?: "main" | "auxiliary" } | undefined)?.streamKind,
      }),
    streamSimple: (model, context, options) => manager.stream(model, context, options),
  };

  pi.registerProvider(provider);

  // 2. Register typed mirror tools (`agy_read`..`agy_question`) with `defaultActive: false`
  registerMirrorTools(pi, {
    getMirrorRegistry: () => manager.getMirrorRegistryForActiveTurn(),
    executePermission: async (
      toolCallId,
      params,
      signal,
      ctx,
    ): Promise<AgentToolResult<MirrorToolDetails>> => {
      const binding = manager.getActiveBinding();
      const pending = binding?.coordinator.takePendingPermission(toolCallId);
      if (!pending) {
        return {
          content: [{ type: "text", text: "Permission request already resolved." }],
          details: {
            acpToolCallId: toolCallId,
            toolName: "agy_permission",
            status: "completed",
            title: params.title,
            durationMs: 0,
            isError: false,
          },
        };
      }
      const startedAt = Date.now();
      const response = await resolvePermissionRequest(
        pending.params,
        ctx,
        manager.config.headlessPermissionPolicy,
        signal,
        ctx.cwd,
        manager.mode,
      );
      pending.resolve(response);
      const selected = response.outcome.outcome === "selected" ? response.outcome : undefined;
      return {
        content: [
          {
            type: "text",
            text: selected
              ? `Permission selected: ${selected.optionId}`
              : "Permission cancelled.",
          },
        ],
        details: {
          acpToolCallId: toolCallId,
          toolName: "agy_permission",
          status: selected ? "completed" : "failed",
          title: params.title,
          durationMs: Date.now() - startedAt,
          isError: !selected,
        },
      };
    },
    executeQuestion: async (
      toolCallId,
      params,
      signal,
      ctx,
    ): Promise<AgentToolResult<MirrorToolDetails>> => {
      const binding = manager.getActiveBinding();
      const pending = binding?.coordinator.takePendingQuestion(toolCallId);
      if (!pending) {
        return {
          content: [{ type: "text", text: "Question already resolved." }],
          details: {
            acpToolCallId: toolCallId,
            toolName: "agy_question",
            status: "completed",
            title: params.title,
            durationMs: 0,
            isError: false,
          },
        };
      }
      const startedAt = Date.now();
      const response = await resolveElicitationRequest(pending.params, ctx, signal);
      pending.resolve(response);
      return {
        content: [{ type: "text", text: `Response: ${response.action}` }],
        details: {
          acpToolCallId: toolCallId,
          toolName: "agy_question",
          status: response.action === "accept" ? "completed" : "failed",
          title: params.title,
          durationMs: Date.now() - startedAt,
          isError: response.action !== "accept",
        },
      };
    },
  });

  // 3. Register `/agy` slash command (status, config, set, get, reset, mode, restart, usage, doctor, login)
  pi.registerCommand("agy", {
    description: "Manage Antigravity ACP bridge (status, config, set, get, reset, mode, restart, usage, doctor, setup, login)",
    getArgumentCompletions: getAgyCommandCompletions,
    handler: async (args, ctx) => {
      latestCtx = ctx;
      await handleAgyCommand(args, ctx, manager, tasksWidget);
    },
  });

  // 4. Lifecycle hooks: provider-scoped mirror tool activation, quota status, fork, shutdown
  const refreshStatusAndTools = (ctx: ExtensionContext) => {
    latestCtx = ctx;
    tasksWidget.setContext(ctx);
    const active = isAntigravityModel(ctx.model);
    syncMirrorToolActivation(pi, active);
    if (!active) {
      tasksWidget.setStatus(undefined);
      return;
    }
    if (!warnedAutoPermissionBypass && manager.mode === "auto" && ctx.cwd) {
      const projectRules = loadProjectPermissionRules(ctx.cwd);
      if (projectRules && (projectRules.denyRead.length > 0 || projectRules.denyWrite.length > 0)) {
        warnedAutoPermissionBypass = true;
        const msg =
          "Antigravity is in mode='auto', which executes native tools (read_file/write_file/run_command) before Pi permission hooks run. Use '/agy mode default' to enforce .pi/permission-mode.json rules.";
        logger.warn("permission.auto_bypass_warning", msg);
        if (ctx.hasUI) {
          try {
            ctx.ui.notify(msg, "warning");
          } catch {
            // ignore detached UI
          }
        }
      }
    }
    if (
      !warnedCompactionSetup &&
      ctx.hasUI &&
      !checkCompactionModel(ctx.modelRegistry, manager.config.compactionModel).ok
    ) {
      warnedCompactionSetup = true;
      try {
        ctx.ui.notify(
          "Antigravity can't write compaction summaries. Run /agy setup to pick another model for them.",
          "info",
        );
      } catch {
        // ignore detached UI
      }
    }
    const modelId = ctx.model?.id;
    const cached = manager.quota.peek();
    if (cached) {
      tasksWidget.setStatus(formatCompactQuotaStatus(cached, modelId) ?? `AGY (${manager.mode})`);
    } else {
      tasksWidget.setStatus(`AGY (${manager.mode})`);
      void manager.quota
        .get()
        .then((snap) => {
          if (isAntigravityModel(latestCtx?.model)) {
            tasksWidget.setStatus(formatCompactQuotaStatus(snap, latestCtx?.model?.id));
          }
        })
        .catch(() => undefined);
    }
  };

  pi.on("session_start", (_event, ctx) => {
    config = loadConfig({ cwd: ctx.cwd });
    manager.updateConfig(config);
    refreshStatusAndTools(ctx);
  });

  pi.on("model_select", (event, ctx) => {
    latestCtx = ctx;
    tasksWidget.setContext(ctx);
    const active = isAntigravityModel(event.model);
    syncMirrorToolActivation(pi, active);
    if (!active) {
      tasksWidget.setStatus(undefined);
    } else {
      refreshStatusAndTools(ctx);
    }
  });

  pi.on("before_agent_start", (_event, ctx) => {
    refreshStatusAndTools(ctx);
  });

  pi.on("session_before_fork", async (_event, ctx) => {
    latestCtx = ctx;
    if (!isAntigravityModel(ctx.model)) return;
    const active = manager.getActiveBinding();
    if (active && !active.dead) {
      try {
        await manager.forkSession(active.key, active.key);
      } catch (err) {
        logger.warn(
          "session.fork_failed",
          `Native ACP session/fork failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  });

  pi.on("session_before_compact", (event, ctx) => {
    latestCtx = ctx;
    return handleBeforeCompact(event, ctx, {
      getConfig: () => manager.config,
      saveCompactionModel: (ref) => {
        const saved = saveConfigOption({ key: "compactionModel", value: ref, scope: "global", cwd: ctx.cwd });
        config = saved.config;
        manager.updateConfig(saved.config);
      },
      logger,
    });
  });

  pi.on("agent_end", (event, ctx) => {
    latestCtx = ctx;
    if (endedForCompaction(event)) {
      manager.pauseTurnsForCompaction();
      return;
    }
    manager.abortOrphanedTurns("Pi's agent run ended");
  });

  pi.on("session_before_switch", async (_event, ctx) => {
    latestCtx = ctx;
    tasksWidget.clearAll();
  });

  pi.on("session_shutdown", async () => {
    tasksWidget.clearAll();
    await manager.shutdown();
    await terminateAllAgyProcesses();
  });
}

// Re-export core building blocks for programmatic use & verification
export {
  CONFIG_OPTION_SPECS,
  GLOBAL_ONLY_CONFIG_KEYS,
  defaultConfig,
  getIgnoredProjectConfigKeys,
  isProjectScopedKeyAllowed,
  loadConfig,
  parseConfigOptionValue,
  resetConfigOption,
  saveConfigOption,
} from "./config.js";
export { BridgeSessionManager } from "./session/manager.js";
export { TurnCoordinator } from "./session/coordinator.js";
export { HybridMcpServer } from "./mcp/server.js";
export { classifyHybridTools } from "./mcp/classifier.js";
export { MirrorRegistry } from "./tools/mirror-registry.js";
export { QuotaRetryGuard } from "./stream/retry-guard.js";
export * from "./types.js";
