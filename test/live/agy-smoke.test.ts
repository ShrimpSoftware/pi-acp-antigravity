import { describe, expect, test } from "bun:test";
import { probeAgyBinary } from "../../src/acp/binary.js";
import { getActiveAgyProcessCount, terminateAllAgyProcesses } from "../../src/acp/process.js";
import { defaultConfig } from "../../src/config.js";
import { runDoctorReport } from "../../src/diagnostics/doctor.js";
import { BridgeLogger } from "../../src/diagnostics/logger.js";
import { BridgeSessionManager } from "../../src/session/manager.js";
import { TasksWidgetController } from "../../src/tools/tasks-widget.js";

const LIVE_ENABLED = process.env.PI_AGY_LIVE_TEST === "1";

describe.skipIf(!LIVE_ENABLED)("Live agy 1.5.32 smoke verification", () => {
  test(
    "probes agy binary, discovers real catalog & quota, passes doctor, runs live turn, and leaves 0 orphan processes",
    async () => {
      const config = defaultConfig();
      const logger = new BridgeLogger({ debug: false });
      const tasksWidget = new TasksWidgetController();
      const manager = new BridgeSessionManager({
        config,
        logger,
        tasksWidget,
        getWorkingDirectory: () => process.cwd(),
      });

      try {
        // 1. Binary probe
        const probe = await probeAgyBinary(config.agyBin);
        expect(probe.resolvedPath.length).toBeGreaterThan(0);
        expect(probe.version.length).toBeGreaterThan(0);

        // 2. Dynamic ACP catalog discovery (clean base models + thinkingLevelMap)
        const models = await manager.refreshCatalog();
        expect(models.length).toBeGreaterThanOrEqual(3);
        expect(models.some((m) => m.id.startsWith("gemini-"))).toBe(true);

        // 3. Quota probe (zero turns spent)
        const quota = await manager.quota.get({ force: true });
        expect(quota.groups.length).toBeGreaterThanOrEqual(1);

        // 4. Doctor diagnostics (binary + ACP + MCP loopback + quota)
        const doctorReport = await runDoctorReport(manager, tasksWidget);
        expect(doctorReport).toContain("[OK] agy binary:");
        expect(doctorReport).toContain("[OK] ACP handshake:");
        expect(doctorReport).toContain("[OK] Hybrid loopback MCP self-test:");

        // 5. Real lightweight live turn (low thinking to stay fast & light)
        const model = models.find((m) => m.id === "gemini-4-carbon") ?? models[0]!;
        const stream = manager.stream(
          model,
          {
            messages: [
              {
                role: "user",
                content: "Reply with exactly the word PONG and nothing else.",
                timestamp: Date.now(),
              },
            ],
          },
          { sessionId: "live-smoke-session", reasoning: "low" },
        );
        const result = await stream.result();
        expect(result.stopReason).toBe("stop");
        const replyText = result.content
          .filter((b) => b.type === "text")
          .map((b) => (b.type === "text" ? b.text : ""))
          .join("")
          .trim();
        expect(replyText.toUpperCase()).toContain("PONG");
        expect(result.responseId).toMatch(/^agy:.+\/1\.1$/);
      } finally {
        await manager.shutdown();
        await terminateAllAgyProcesses();
      }

      expect(getActiveAgyProcessCount()).toBe(0);
    },
    60_000,
  );
});
