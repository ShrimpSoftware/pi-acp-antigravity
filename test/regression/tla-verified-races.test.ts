import { describe, expect, test } from "bun:test";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { PromptWatchdog, type WatchdogTimers } from "../../src/acp/watchdog.js";
import { QuotaCache } from "../../src/catalog/quota.js";
import { defaultConfig } from "../../src/config.js";
import { BridgeLogger } from "../../src/diagnostics/logger.js";
import { TurnCoordinator } from "../../src/session/coordinator.js";
import { BridgeSessionManager, type AcpTransportFactory } from "../../src/session/manager.js";
import { PiEventWriter } from "../../src/stream/writer.js";
import { MirrorRegistry } from "../../src/tools/mirror-registry.js";
import { MockAgyAcpServer } from "../helpers/mock-agy-acp.js";

const TEST_MODEL: Model<Api> = {
  id: "gemini-4-neon",
  name: "Gemini 4 Neon",
  api: "antigravity-acp" as Api,
  provider: "antigravity",
  baseUrl: "",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 65_536,
};

function makeWriter(): PiEventWriter {
  return new PiEventWriter({ model: TEST_MODEL });
}

describe("TLA-ts verified race and state-machine regressions", () => {
  test("1. TurnCoordinator.finishTurnWithError drops queued MCP tool_call so continueSlice never executes it", async () => {
    let rejectPrompt!: (err: Error) => void;
    const client = {
      prompt: () => new Promise<never>((_res, rej) => { rejectPrompt = rej; }),
      cancel: () => undefined,
    } as unknown as Parameters<typeof TurnCoordinator>[0]["client"];

    const coordinator = new TurnCoordinator({
      acpSessionId: "s1",
      client,
      mirrorRegistry: new MirrorRegistry(),
      toolBatchDebounceMs: 0,
      toolBatchMaxMs: 0,
      watchdogIdleMs: 60_000,
      watchdogBusyMs: 60_000,
    });

    const w1 = makeWriter();
    coordinator.startTurn(w1, [{ type: "text", text: "hi" }]);

    coordinator.handleSessionUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "native-1",
        title: "Read file",
        kind: "read",
        status: "in_progress",
      },
    });
    const m1 = await w1.stream.result();
    expect(m1.stopReason).toBe("toolUse");

    const mcpAc = new AbortController();
    const mcpResultPromise = coordinator.handleMcpToolCall({
      callId: "mcp-1",
      mcpName: "pi_write",
      piName: "write",
      arguments: { path: "foo.txt" },
      epoch: 1,
      signal: mcpAc.signal,
    });

    rejectPrompt(new Error("boom"));
    const mcpRes = await mcpResultPromise;
    expect(mcpRes.isError).toBe(true);

    const w2 = makeWriter();
    coordinator.continueSlice(w2, [], []);
    const m2 = await w2.stream.result();
    expect(m2.stopReason).toBe("error");
    expect(m2.content.some((c) => c.type === "toolCall")).toBe(false);
    coordinator.dispose();
  });

  test("2. TurnCoordinator.dispose while a message is queued never starts a zombie follow-up prompt", async () => {
    let promptCalls = 0;
    let cancelCalls = 0;
    let resolveFirstPrompt!: (v: { stopReason: "end_turn" }) => void;
    const client = {
      prompt: () => {
        promptCalls += 1;
        return new Promise<{ stopReason: "end_turn" }>((res) => {
          resolveFirstPrompt = res;
        });
      },
      cancel: () => {
        cancelCalls += 1;
      },
    } as unknown as Parameters<typeof TurnCoordinator>[0]["client"];

    const coordinator = new TurnCoordinator({
      acpSessionId: "s1",
      client,
      mirrorRegistry: new MirrorRegistry(),
      toolBatchDebounceMs: 0,
      toolBatchMaxMs: 0,
      watchdogIdleMs: 60_000,
      watchdogBusyMs: 60_000,
    });

    const w1 = makeWriter();
    coordinator.startTurn(w1, [{ type: "text", text: "first" }]);
    coordinator.handleSessionUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "native-1",
        title: "Read",
        kind: "read",
        status: "in_progress",
      },
    });
    await w1.stream.result();

    // The message is queued, not steered: nothing is cancelled yet.
    const w2 = makeWriter();
    coordinator.continueSlice(w2, [], [{ type: "text", text: "steer" }]);
    expect(cancelCalls).toBe(0);

    coordinator.dispose();
    // The original prompt now ends normally; a disposed coordinator must not send
    // the queued message as a follow-up prompt.
    resolveFirstPrompt({ stopReason: "end_turn" });

    const m2 = await w2.stream.result();
    expect(m2.stopReason).toBe("aborted");
    expect(coordinator.isTurnActive).toBe(false);
    expect(promptCalls).toBe(1);
  });
  test("3. BridgeSessionManager.ensureBinding coalesces concurrent spawns for the same sessionKey", async () => {
    let transportSpawns = 0;
    let disposedCount = 0;

    const transportFactory: AcpTransportFactory = ({ handlers }) => {
      transportSpawns += 1;
      const server = new MockAgyAcpServer({
        onPrompt: async ({ sendUpdate }) => {
          sendUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ok" },
          });
          return { stopReason: "end_turn" };
        },
      });
      const client = server.createClient(handlers);
      return {
        client,
        dispose: async () => {
          disposedCount += 1;
          client.close();
        },
      };
    };

    const manager = new BridgeSessionManager({
      config: { ...defaultConfig(), toolMode: "native", toolPolicyPrompt: false },
      logger: new BridgeLogger({ debug: false }),
      transportFactory,
    });

    const ctx: Context = {
      messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
    };

    const s1 = manager.stream(TEST_MODEL, ctx, { sessionId: "same-key" });
    const s2 = manager.stream(TEST_MODEL, ctx, { sessionId: "same-key" });
    await Promise.allSettled([s1.result(), s2.result()]);

    expect(transportSpawns).toBe(1);
    await manager.shutdown();
    expect(disposedCount).toBe(transportSpawns);
  });

  test("4. BridgeSessionManager delivers standing context on Turn 2 even if Turn 1 failed before its microtask ran", async () => {
    const receivedPrompts: string[] = [];
    const transportFactory: AcpTransportFactory = ({ handlers }) => {
      const server = new MockAgyAcpServer({
        onPrompt: async ({ params, sendUpdate }) => {
          const text = params.prompt
            .map((b) => (b.type === "text" ? b.text : ""))
            .join("\n");
          receivedPrompts.push(text);
          sendUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "done" },
          });
          return { stopReason: "end_turn" };
        },
      });
      const client = server.createClient(handlers);
      return {
        client,
        dispose: async () => client.close(),
      };
    };

    const manager = new BridgeSessionManager({
      config: {
        ...defaultConfig(),
        toolMode: "native",
        toolPolicyPrompt: false,
        contextBlocks: ["self"],
      },
      logger: new BridgeLogger({ debug: false }),
      transportFactory,
    });

    const ctx: Context = {
      systemPrompt: "<self>Standing persona block</self>",
      messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
    };

    const warm = manager.stream(
      TEST_MODEL,
      { messages: [{ role: "user", content: "warmup", timestamp: Date.now() }] },
      { sessionId: "ctx-key" },
    );
    await warm.result();

    const ac1 = new AbortController();
    ac1.abort();
    const s1 = manager.stream(TEST_MODEL, ctx, { sessionId: "ctx-key", signal: ac1.signal });
    const s2 = manager.stream(TEST_MODEL, ctx, { sessionId: "ctx-key" });

    const [m1, m2] = await Promise.all([s1.result(), s2.result()]);
    expect(m1.stopReason).toBe("aborted");
    expect(m2.stopReason).toBe("stop");
    expect(receivedPrompts.some((p) => p.includes("Standing persona block"))).toBe(true);

    await manager.shutdown();
  });

  test("5. QuotaCache.get does not abort Caller B when Caller A aborts its signal", async () => {
    let resolveFetch!: (val: unknown) => void;
    const cache = new QuotaCache(
      "agy",
      60_000,
      (_bin, signal) =>
        new Promise((resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
          resolveFetch = resolve;
        }),
    );

    const acA = new AbortController();
    const acB = new AbortController();

    const pA = cache.get({ signal: acA.signal });
    const pB = cache.get({ signal: acB.signal });

    acA.abort();
    await expect(pA).rejects.toThrow();

    resolveFetch({
      command: {
        data: {
          groups: [
            {
              name: "Gemini",
              buckets: [{ id: "g1", name: "5h", window: "5h", remaining_fraction: 0.9 }],
            },
          ],
        },
      },
    });

    const snapB = await pB;
    expect(snapB.groups.length).toBe(1);
    expect(snapB.groups[0]!.buckets[0]!.remainingPercent).toBe(90);
  });

  test("6. MirrorRegistry terminal status never regresses on late non-terminal updates", () => {
    const registry = new MirrorRegistry();
    registry.upsertFromAcp(
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "Edit",
        kind: "edit",
        status: "completed",
      },
      () => "pi-1",
    );
    expect(registry.activeCount).toBe(0);

    const { record } = registry.upsertFromAcp(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "in_progress",
      },
      () => "pi-1",
    );
    expect(record.status).toBe("completed");
    expect(registry.activeCount).toBe(0);
  });

  test("7. PromptWatchdog never leaks a duplicate timer when onBusyStall calls noteActivity", () => {
    const live = new Map<number, () => void>();
    let nextId = 1;
    const timers: WatchdogTimers = {
      setTimeout: (fn) => {
        const id = nextId++;
        live.set(id, fn);
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (id) => {
        live.delete(id as unknown as number);
      },
    };

    let watchdog!: PromptWatchdog;
    watchdog = new PromptWatchdog(
      1_000,
      5_000,
      () => undefined,
      () => {
        watchdog.noteActivity();
      },
      timers,
    );

    watchdog.hold();
    expect(live.size).toBe(1);

    const [[firstId, firstFn]] = [...live.entries()];
    live.delete(firstId);
    firstFn();

    expect(live.size).toBe(1);
    watchdog.dispose();
    expect(live.size).toBe(0);
  });
});
