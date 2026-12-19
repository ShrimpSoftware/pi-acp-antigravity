import http from "node:http";
import { describe, expect, test } from "bun:test";
import type {
  AssistantMessage,
  Context,
  Message,
  Tool,
  ToolCall,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import { defaultConfig } from "../../src/config.js";
import { BridgeLogger } from "../../src/diagnostics/logger.js";
import { HybridMcpServer } from "../../src/mcp/server.js";
import { BridgeSessionManager } from "../../src/session/manager.js";
import { TasksWidgetController } from "../../src/tools/tasks-widget.js";
import { PROVIDER_ID, type BridgeConfig, type SessionAnchor } from "../../src/types.js";
import { MockAgyAcpServer, type MockPromptHandler } from "../helpers/mock-agy-acp.js";

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePiTools(): Tool[] {
  return [
    {
      name: "read",
      description: "Read file",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as any,
    },
    {
      name: "bash",
      description: "Run bash",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } as any,
    },
    {
      name: "todo",
      description: "Manage todo list",
      parameters: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["init", "done", "view"] },
          task: { type: "string" },
        },
        required: ["op"],
      } as any,
    },
    {
      name: "memory",
      description: "Read or write memory",
      parameters: {
        type: "object",
        properties: {
          key: { type: "string" },
        },
        required: ["key"],
      } as any,
    },
  ];
}

interface DrivenTurnResult {
  slices: AssistantMessage[];
  executedToolNames: string[];
  mirrorDetails: Array<{ toolName: string; diff?: string; status: string }>;
  finalMessage: AssistantMessage;
}

async function drivePiTurn(options: {
  manager: BridgeSessionManager;
  sessionId: string;
  messages: Message[];
  tools?: Tool[];
  modelId?: string;
  reasoning?: "low" | "medium" | "high" | "xhigh";
  signal?: AbortSignal;
  onPiToolExecute?: (tc: ToolCall) => Promise<{ text: string; isError?: boolean }>;
  onSlice?: (slice: AssistantMessage, sliceIndex: number) => void;
}): Promise<DrivenTurnResult> {
  const model =
    options.manager.getModels().find((m) => m.id === options.modelId) ??
    options.manager.getModels()[0]!;
  const slices: AssistantMessage[] = [];
  const executedToolNames: string[] = [];
  const mirrorDetails: Array<{ toolName: string; diff?: string; status: string }> = [];

  let sliceIdx = 0;
  while (true) {
    sliceIdx += 1;
    const ctx: Context = {
      systemPrompt: "PI_SYSTEM_PROMPT_MUST_NEVER_BE_REPLAYED",
      messages: [...options.messages],
      ...(options.tools ? { tools: options.tools } : {}),
    };
    const stream = options.manager.stream(model, ctx, {
      sessionId: options.sessionId,
      reasoning: options.reasoning,
      signal: options.signal,
    });
    const msg = await stream.result();
    slices.push(msg);
    options.messages.push(msg);
    options.onSlice?.(msg, sliceIdx);

    if (msg.stopReason !== "toolUse") {
      return { slices, executedToolNames, mirrorDetails, finalMessage: msg };
    }

    const toolCalls = msg.content.filter((b): b is ToolCall => b.type === "toolCall");
    const registry = options.manager.getMirrorRegistryForActiveTurn();
    const binding = options.manager.getActiveBinding(options.sessionId);

    const results = await Promise.all(
      toolCalls.map(async (tc): Promise<ToolResultMessage> => {
        executedToolNames.push(tc.name);

        if (tc.name === "agy_permission") {
          const perm = binding?.coordinator.takePendingPermission(tc.id);
          perm?.resolve({ outcome: { outcome: "selected", optionId: "allow_once" } });
          return {
            role: "toolResult",
            toolCallId: tc.id,
            toolName: tc.name,
            content: [{ type: "text", text: "Permission granted" }],
            isError: false,
            timestamp: Date.now(),
          };
        }

        if (tc.name.startsWith("agy_")) {
          const acpId = String((tc.arguments as Record<string, unknown>).acpToolCallId ?? "");
          const mirrorRes = await registry.awaitExecution(tc.id, acpId, options.signal);
          mirrorDetails.push({
            toolName: mirrorRes.details.toolName,
            diff: mirrorRes.details.diff,
            status: mirrorRes.details.status,
          });
          return {
            role: "toolResult",
            toolCallId: tc.id,
            toolName: tc.name,
            content: mirrorRes.content,
            isError: mirrorRes.details.isError,
            timestamp: Date.now(),
          };
        }

        const custom = options.onPiToolExecute
          ? await options.onPiToolExecute(tc)
          : { text: `Executed ${tc.name}: ${JSON.stringify(tc.arguments)}` };
        return {
          role: "toolResult",
          toolCallId: tc.id,
          toolName: tc.name,
          content: [{ type: "text", text: custom.text }],
          isError: Boolean(custom.isError),
          timestamp: Date.now(),
        };
      }),
    );

    options.messages.push(...results);
  }
}

function createHarness(
  onPrompt: MockPromptHandler,
  configOverrides: Partial<BridgeConfig> = {},
  extraManagerOptions: {
    tasksWidget?: TasksWidgetController;
    onAnchorUpdate?: (a: SessionAnchor) => void;
    getPersistedAnchor?: () => SessionAnchor | undefined;
    getModelRegistry?: () => never;
    getHostSessionId?: () => string | undefined;
  } = {},
) {
  const mock = new MockAgyAcpServer({ onPrompt });
  const config: BridgeConfig = {
    ...defaultConfig(),
    toolBatchDebounceMs: 10,
    toolBatchMaxMs: 40,
    ...configOverrides,
  };
  const manager = new BridgeSessionManager({
    config,
    logger: new BridgeLogger({ debug: false }),
    tasksWidget: extraManagerOptions.tasksWidget,
    onAnchorUpdate: extraManagerOptions.onAnchorUpdate,
    getPersistedAnchor: extraManagerOptions.getPersistedAnchor,
    getModelRegistry: extraManagerOptions.getModelRegistry,
    getHostSessionId: extraManagerOptions.getHostSessionId,
    transportFactory: ({ handlers }) => ({
      client: mock.createClient(handlers),
      dispose: async () => undefined,
    }),
  });
  return { mock, manager };
}

describe("Bridge end-to-end integration flows", () => {
  test("1. Multi-turn + multimodal image block + zero history or system prompt replay", async () => {
    const receivedPrompts: unknown[] = [];
    const { manager, mock } = createHarness(async ({ params, sendUpdate }) => {
      receivedPrompts.push(params.prompt);
      sendUpdate({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: `Thinking about turn ${receivedPrompts.length}` },
      });
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Reply ${receivedPrompts.length}` },
      });
      return {
        stopReason: "end_turn",
        _meta: {
          antigravity: {
            turnUsage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
          },
        },
      };
    });

    try {
      const messages: Message[] = [
        {
          role: "user",
          content: [
            { type: "text", text: "Inspect this screenshot" },
            { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
          ],
          timestamp: 1,
        },
      ];

      const t1 = await drivePiTurn({ manager, sessionId: "s-multi", messages });
      expect(t1.finalMessage.stopReason).toBe("stop");
      expect(t1.finalMessage.usage.input).toBe(100);
      expect(t1.finalMessage.usage.output).toBe(25);
      expect(t1.finalMessage.responseId).toMatch(/^agy:mock-session-1\/1\.1$/);

      // Turn 2 sends ONLY the new user message — zero replay of Turn 1 or Pi system prompt!
      messages.push({ role: "user", content: "Now summarize", timestamp: 2 });
      const t2 = await drivePiTurn({ manager, sessionId: "s-multi", messages });
      expect(t2.finalMessage.stopReason).toBe("stop");
      expect(t2.finalMessage.responseId).toMatch(/^agy:mock-session-1\/2\.1$/);

      expect(receivedPrompts).toHaveLength(2);
      expect(receivedPrompts[0]).toEqual([
        { type: "text", text: "Inspect this screenshot" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ]);
      expect(receivedPrompts[1]).toEqual([{ type: "text", text: "Now summarize" }]);

      // Pi's own system prompt and agent-stripping options are never sent over ACP.
      // (A bridged-tool policy may ride on `_meta.antigravity.systemPrompt.append`; with no
      // Pi tools in this turn there is nothing to bridge, so nothing is appended either.)
      const serialized = JSON.stringify(mock.receivedMethods);
      expect(serialized).not.toContain("PI_SYSTEM_PROMPT_MUST_NEVER_BE_REPLAYED");
      expect(serialized).not.toContain("excludeDefaultComponents");
      expect(serialized).not.toContain("systemPrompt");
    } finally {
      await manager.shutdown();
    }
  });

  test("2 & 3. Native mirror tools (agy_edit with real diff + 5 parallel native tools)", async () => {
    const { manager } = createHarness(async ({ sendUpdate }) => {
      // Emit 5 parallel native tool calls including an edit with structured diff
      for (let i = 1; i <= 4; i++) {
        sendUpdate({
          sessionUpdate: "tool_call",
          toolCallId: `par-read-${i}`,
          kind: "read",
          title: `Read file ${i}`,
          status: "in_progress",
          rawInput: { AbsolutePath: `/repo/f${i}.ts` },
        });
      }
      sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "par-edit-5",
        kind: "edit",
        title: "Edit src/main.ts",
        status: "in_progress",
        rawInput: { TargetFile: "/repo/src/main.ts", ReplacementContent: "export const v = 2;" },
      });

      // Complete all 5
      for (let i = 1; i <= 4; i++) {
        sendUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: `par-read-${i}`,
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: `body ${i}` } }],
        });
      }
      sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "par-edit-5",
        status: "completed",
        content: [
          {
            type: "diff",
            path: "/repo/src/main.ts",
            oldText: "export const v = 1;\n",
            newText: "export const v = 2;\n",
          },
        ],
      });

      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Updated all files." },
      });
      return { stopReason: "end_turn" };
    });

    try {
      const messages: Message[] = [{ role: "user", content: "Read and edit", timestamp: 1 }];
      const res = await drivePiTurn({ manager, sessionId: "s-par-native", messages });

      expect(res.executedToolNames.filter((n) => n === "agy_read")).toHaveLength(4);
      expect(res.executedToolNames.filter((n) => n === "agy_edit")).toHaveLength(1);
      const editDetail = res.mirrorDetails.find((d) => d.toolName === "agy_edit")!;
      expect(editDetail.diff).toBeDefined();
      expect(editDetail.diff).toContain("export const v = 2;");
      expect(res.finalMessage.stopReason).toBe("stop");
    } finally {
      await manager.shutdown();
    }
  });

  test("4 & 5 & 6. Parallel Hybrid Pi MCP tools (incl. late arrivals after slice close), mixed native+MCP turn, and internal pi-bridge suppression", async () => {
    const firstSliceClosed = deferred<void>();
    const mcpResults: unknown[] = [];

    const { manager } = createHarness(
      async ({ sendUpdate, callMcpTool, listMcpTools }) => {
        // Confirm Hybrid 1A classifier exposed ONLY non-coding Pi tools (`pi_todo`, `pi_memory`)
        const listed = (await listMcpTools()) as { tools: Array<{ name: string }> };
        expect(listed.tools.map((t) => t.name).sort()).toEqual(["pi_memory", "pi_todo"]);

        // Internal pi-bridge ACP tool_call MUST be suppressed from mirror cards
        sendUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "acp-internal-mcp-1",
          title: "Call MCP tool pi_todo",
          rawInput: { ServerName: "pi-bridge", ToolName: "pi_todo" },
          status: "in_progress",
        });

        // Native tool + 2 MCP tools fire concurrently in Wave 1
        sendUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "native-cmd-1",
          kind: "execute",
          title: "Run tests",
          rawInput: { CommandLine: "bun test" },
          status: "in_progress",
        });

        const p1 = callMcpTool("pi_todo", { op: "done", task: "Task 1" });
        const p2 = callMcpTool("pi_memory", { key: "k1" });

        // Wait until Pi has ALREADY closed Slice 1 (proving Outbox handles late parallel arrivals!)
        await firstSliceClosed.promise;

        // Wave 2 arrives WHILE Pi is mid-execution of Slice 1!
        const p3 = callMcpTool("pi_todo", { op: "done", task: "Task 2" });
        const p4 = callMcpTool("pi_memory", { key: "k2" });

        sendUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "native-cmd-1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "tests passed" } }],
        });

        const all = await Promise.all([p1, p2, p3, p4]);
        mcpResults.push(...all);

        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "All 4 MCP calls + native bash succeeded!" },
        });
        return { stopReason: "end_turn" };
      },
      { toolMode: "hybrid", toolBatchDebounceMs: 5, toolBatchMaxMs: 15 },
    );

    try {
      const messages: Message[] = [{ role: "user", content: "Run mixed parallel tools", timestamp: 1 }];
      const res = await drivePiTurn({
        manager,
        sessionId: "s-mixed",
        messages,
        tools: makePiTools(),
        onSlice: (_slice, idx) => {
          if (idx === 1) firstSliceClosed.resolve();
        },
        onPiToolExecute: async (tc) => {
          return { text: `OK:${tc.name}:${JSON.stringify(tc.arguments)}` };
        },
      });

      // Zero internal pi-bridge duplicates!
      expect(res.executedToolNames).not.toContain("agy_mcp");
      expect(res.executedToolNames.filter((n) => n === "agy_bash")).toHaveLength(1);
      expect(res.executedToolNames.filter((n) => n === "todo")).toHaveLength(2);
      expect(res.executedToolNames.filter((n) => n === "memory")).toHaveLength(2);

      // Every single one of the 4 MCP promises resolved cleanly with zero errors!
      expect(mcpResults).toHaveLength(4);
      for (const r of mcpResults as Array<{ isError?: boolean; content: Array<{ text: string }> }>) {
        expect(r.isError).toBe(false);
        expect(r.content[0]!.text).toContain("OK:");
      }
      expect(res.finalMessage.stopReason).toBe("stop");
    } finally {
      await manager.shutdown();
    }
  });

  test("7 & 8 & 9. Boundary schema self-healing, SSE progress keepalive, and pre-detach guard", async () => {
    let piToolInvocations = 0;
    const mcpResponses: Array<{ isError?: boolean; text: string }> = [];

    const releaseSlowTool = deferred<void>();
    const { manager } = createHarness(
      async ({ callMcpTool, sendUpdate }) => {
        // A) Invalid schema args rejected at MCP boundary WITHOUT waking Pi!
        const invalidRes = (await callMcpTool("pi_todo", { op: "bogus_op" })) as {
          isError?: boolean;
          content: Array<{ text: string }>;
        };
        mcpResponses.push({ isError: invalidRes.isError, text: invalidRes.content[0]!.text });

        // B) Valid call with progressToken uses SSE notifications/progress and succeeds
        const validRes = (await callMcpTool(
          "pi_memory",
          { key: "fast" },
          { progressToken: "prog-1" },
        )) as { isError?: boolean; content: Array<{ text: string }> };
        mcpResponses.push({ isError: validRes.isError, text: validRes.content[0]!.text });

        // C) Long-running Pi tool hits pre-detach guard cleanly without killing ACP turn!
        const slowRes = (await callMcpTool("pi_memory", { key: "slow-hang" })) as {
          isError?: boolean;
          content: Array<{ text: string }>;
        };
        mcpResponses.push({ isError: slowRes.isError, text: slowRes.content[0]!.text });
        // Now allow the detached Pi-side tool execution to finish so Pi advances to the final slice
        releaseSlowTool.resolve();

        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Recovered cleanly from pre-detach." },
        });
        return { stopReason: "end_turn" };
      },
      {
        mcpPreDetachMs: 80,
        mcpProgressIntervalMs: 25,
        toolBatchDebounceMs: 0,
      },
    );

    try {
      const messages: Message[] = [{ role: "user", content: "Test MCP boundaries", timestamp: 1 }];
      const res = await drivePiTurn({
        manager,
        sessionId: "s-mcp-edge",
        messages,
        tools: makePiTools(),
        onPiToolExecute: async (tc) => {
          piToolInvocations += 1;
          const key = (tc.arguments as Record<string, unknown>).key;
          if (key === "slow-hang") {
            await releaseSlowTool.promise;
            return { text: "finally done" };
          }
          return { text: `fetched:${String(key)}` };
        },
      });

      // Only the 2 valid calls woke Pi (invalid schema call was rejected at MCP boundary!)
      expect(piToolInvocations).toBe(2);
      expect(mcpResponses[0]!.isError).toBe(true);
      expect(mcpResponses[0]!.text).toContain("Invalid arguments for pi_todo");
      expect(mcpResponses[1]!.isError).toBe(false);
      expect(mcpResponses[1]!.text).toBe("fetched:fast");
      expect(mcpResponses[2]!.isError).toBe(true);
      expect(mcpResponses[2]!.text).toContain("has been detached");
      // Nobody can receive its result any more, so it must not run later either.
      expect(mcpResponses[2]!.text).toContain("will not run");
      expect(res.finalMessage.stopReason).toBe("stop");
    } finally {
      releaseSlowTool.resolve();
      await manager.shutdown();
    }
  });

  test("10. Loopback MCP server rejects missing/wrong auth (401) and non-loopback Host (403)", async () => {
    const server = new HybridMcpServer({
      preDetachMs: 5_000,
      progressIntervalMs: 1_000,
      onToolCall: async () => ({ content: [{ type: "text", text: "ok" }] }),
    });
    await server.start();
    try {
      const cfg = server.toAcpServerConfig();
      const url = new URL(cfg.url);

      // Missing auth -> 401
      const noAuth = await fetch(cfg.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(noAuth.status).toBe(401);

      // Non-loopback Host header (DNS rebinding attempt) -> 403
      const badHostStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: Number(url.port),
            path: "/mcp",
            method: "POST",
            headers: {
              host: "evil.example.com",
              authorization: cfg.headers![0]!.value,
              "content-type": "application/json",
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
      });
      expect(badHostStatus).toBe(403);
    } finally {
      await server.close();
    }
  });

  test("11. 429 inline retry-spam kill switch cancels ACP immediately and emits quota_exhausted", async () => {
    const cancelSeen = deferred<void>();
    const { manager, mock } = createHarness(async ({ sendUpdate, signal }) => {
      signal.addEventListener("abort", () => cancelSeen.resolve(), { once: true });
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "API error (attempt 1): RESOURCE_EXHAUSTED (code 429)\n" },
      });
      await cancelSeen.promise;
      return { stopReason: "cancelled" };
    });

    try {
      const messages: Message[] = [{ role: "user", content: "Trigger quota", timestamp: 1 }];
      const res = await drivePiTurn({ manager, sessionId: "s-429", messages });
      await cancelSeen.promise;

      expect(res.finalMessage.stopReason).toBe("error");
      expect(res.finalMessage.errorMessage).toContain("quota");
      expect(res.finalMessage.diagnostics?.[0]?.type).toBe("quota_exhausted");
      expect(res.finalMessage.diagnostics?.[0]?.details?.retryable).toBe(false);
      // Verify session/cancel was sent
      expect(mock.receivedMethods.some((m) => m.method === "session/cancel")).toBe(true);
    } finally {
      await manager.shutdown();
    }
  });

  test("12. Native session/fork immediately re-syncs model, thought_level, and mode (fixing agy 1.5.32 fork reset quirk)", async () => {
    const { manager, mock } = createHarness(async ({ sendUpdate }) => {
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Turn 1 done." },
      });
      return { stopReason: "end_turn" };
    });

    try {
      await manager.setMode("accept-edits");
      const messages: Message[] = [{ role: "user", content: "Start on Claude", timestamp: 1 }];
      await drivePiTurn({
        manager,
        sessionId: "s-fork",
        modelId: "claude-opus-5-5",
        reasoning: "medium",
        messages,
      });

      const forkedAnchor = await manager.forkSession("s-fork", "s-fork");
      expect(forkedAnchor).toBeDefined();
      expect(forkedAnchor!.acpSessionId).toBe("mock-session-2");

      // Even though MockAgyAcpServer (like real agy 1.5.32) reset forked session to
      // gemini-4-neon/high/default, our bridge MUST have re-synced all 3 options!
      const forkedServerRecord = mock.sessions.get("mock-session-2")!;
      expect(forkedServerRecord.model).toBe("claude-opus-5-5");
      expect(forkedServerRecord.thoughtLevel).toBe("medium");
      expect(forkedServerRecord.mode).toBe("accept-edits");
    } finally {
      await manager.shutdown();
    }
  });

  test("13. session/resume restores warm ACP session, and history rewind refuses replay with session_diverged", async () => {
    let savedAnchor: SessionAnchor | undefined;
    const { manager } = createHarness(
      async ({ sendUpdate }) => {
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Ack." },
        });
        return { stopReason: "end_turn" };
      },
      {},
      {
        onAnchorUpdate: (a) => {
          savedAnchor = a;
        },
        getPersistedAnchor: () => savedAnchor,
      },
    );

    try {
      const messages: Message[] = [{ role: "user", content: "Turn 1", timestamp: 1 }];
      await drivePiTurn({ manager, sessionId: "s-div", messages });
      expect(savedAnchor).toBeDefined();

      // Turn 2 normally succeeds
      messages.push({ role: "user", content: "Turn 2", timestamp: 2 });
      const t2 = await drivePiTurn({ manager, sessionId: "s-div", messages });
      expect(t2.finalMessage.stopReason).toBe("stop");

      // Now simulate user rewinding Pi branch back to Turn 1 + typing a new prompt!
      const rewoundMessages: Message[] = [
        messages[0]!,
        messages[1]!,
        { role: "user", content: "Alternate timeline", timestamp: 3 },
      ];
      const divRes = await drivePiTurn({ manager, sessionId: "s-div", messages: rewoundMessages });
      expect(divRes.finalMessage.stopReason).toBe("error");
      expect(divRes.finalMessage.diagnostics?.[0]?.type).toBe("session_diverged");
      expect(divRes.finalMessage.diagnostics?.[0]?.details?.retryable).toBe(false);
    } finally {
      await manager.shutdown();
    }
  });

  test("14. Abort matrix + mid-turn live steering", async () => {
    // 14a: Abort during streaming sends session/cancel and settles cleanly
    const promptStarted = deferred<void>();
    const cancelReceived = deferred<void>();
    const { manager: abortMgr } = createHarness(async ({ signal }) => {
      promptStarted.resolve();
      await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
      cancelReceived.resolve();
      return { stopReason: "cancelled" };
    });

    try {
      const ac = new AbortController();
      const model = abortMgr.getModels()[0]!;
      const stream = abortMgr.stream(
        model,
        { messages: [{ role: "user", content: "Slow request", timestamp: 1 }] },
        { sessionId: "s-abort", signal: ac.signal },
      );
      await promptStarted.promise;
      ac.abort();
      const result = await stream.result();
      await cancelReceived.promise;
      expect(result.stopReason).toBe("aborted");
    } finally {
      await abortMgr.shutdown();
    }

    // 14b: A message typed mid-turn never cancels the turn. ACP cannot add to a running
    // turn, so it waits; when the turn ends first, it goes out as a follow-up prompt
    // in the same Pi run.
    let promptCalls = 0;
    let cancelled = false;
    const toolDispatched = deferred<void>();
    const releaseFirst = deferred<void>();
    const { manager: steerMgr } = createHarness(
      async ({ params, sendUpdate, signal }) => {
        promptCalls += 1;
        if (promptCalls === 1) {
          signal.addEventListener("abort", () => {
            cancelled = true;
          });
          sendUpdate({
            sessionUpdate: "tool_call",
            toolCallId: "steer-tc-1",
            kind: "execute",
            title: "Long command",
            status: "in_progress",
          });
          toolDispatched.resolve();
          await releaseFirst.promise;
          sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first done. " } });
          return { stopReason: "end_turn" };
        }
        const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Steered reply for: ${text}` },
        });
        return { stopReason: "end_turn" };
      },
      { toolBatchDebounceMs: 0 },
    );

    try {
      const model = steerMgr.getModels()[0]!;
      const messages: Message[] = [{ role: "user", content: "Initial task", timestamp: 1 }];
      const s1 = steerMgr.stream(model, { messages: [...messages] }, { sessionId: "s-steer" });
      await toolDispatched.promise;
      const slice1 = await s1.result();
      expect(slice1.stopReason).toBe("toolUse");
      messages.push(slice1);

      messages.push({ role: "user", content: "Stop that and do X instead", timestamp: 2 });
      const s2 = steerMgr.stream(model, { messages: [...messages] }, { sessionId: "s-steer" });
      releaseFirst.resolve();
      const finalSteered = await s2.result();

      expect(cancelled).toBe(false);
      expect(promptCalls).toBe(2);
      expect(finalSteered.stopReason).toBe("stop");
      const finalText = finalSteered.content
        .filter((b) => b.type === "text")
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
      expect(finalText).toBe("first done. Steered reply for: Stop that and do X instead");
    } finally {
      await steerMgr.shutdown();
    }
  });

  test("15. Idle worker release skips sessions with active background work and releases once idle", async () => {
    const widget = new TasksWidgetController();
    const { manager } = createHarness(
      async ({ sendUpdate }) => {
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Started background task." },
        });
        return { stopReason: "end_turn" };
      },
      { idleReleaseMs: 1_000 },
      { tasksWidget: widget },
    );

    try {
      const messages: Message[] = [{ role: "user", content: "Hello", timestamp: 1 }];
      await drivePiTurn({ manager, sessionId: "s-idle", messages });
      expect(manager.listBindings()).toHaveLength(1);

      // Register an in-progress subagent -> idle reaper MUST skip release
      widget.upsertTask({
        id: "sub-1",
        title: "Research subagent",
        kind: "subagent",
        status: "in_progress",
      });
      const future = Date.now() + 60_000;
      expect(await manager.releaseIdleBindings(future)).toBe(0);
      expect(manager.listBindings()).toHaveLength(1);

      // Once background task finishes -> idle reaper releases cleanly
      widget.upsertTask({
        id: "sub-1",
        title: "Research subagent",
        kind: "subagent",
        status: "completed",
      });
      expect(await manager.releaseIdleBindings(future)).toBe(1);
      expect(manager.listBindings()).toHaveLength(0);
    } finally {
      await manager.shutdown();
    }
  });

  test("16. Ephemeral context-hook wrappers & a queued loop-guard reminder do not trigger false session_diverged", async () => {
    let savedAnchor: SessionAnchor | undefined;
    let promptNum = 0;
    let loopGuardCancelledTurn = false;
    let followUpPrompt = "";
    const loopGuardQueued = deferred<void>();
    const { manager } = createHarness(
      async ({ params, sendUpdate, signal }) => {
        promptNum += 1;
        if (promptNum === 1) {
          sendUpdate({
            sessionUpdate: "tool_call",
            toolCallId: "loop-tc-1",
            title: "Read file",
            kind: "read",
            status: "in_progress",
            rawInput: { path: "src/index.ts" },
          });
          sendUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: "loop-tc-1",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "ok" } }],
          });
          // Hold the turn open until the loop guard has been queued, then finish:
          // the queued guard goes out as the follow-up prompt, without a cancel.
          signal.addEventListener("abort", () => {
            loopGuardCancelledTurn = true;
          });
          await loopGuardQueued.promise;
          return { stopReason: "end_turn" };
        }
        const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
        if (promptNum === 2) followUpPrompt = text;
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Reply #${promptNum}: ${text.slice(0, 30)}` },
        });
        return { stopReason: "end_turn" };
      },
      {},
      {
        onAnchorUpdate: (a) => {
          savedAnchor = a;
        },
        getPersistedAnchor: () => savedAnchor,
      },
    );

    try {
      // Turn 1: omo-senpi wraps the first user message with ephemeral XML blocks
      const messages: Message[] = [
        {
          role: "user",
          content:
            "<omo-senpi-task>Task instructions</omo-senpi-task>" +
            "<environment_context><cwd>/repo</cwd></environment_context>" +
            "are interrupt and steer implemented?" +
            "<system-reminder>This is the first request of the session.</system-reminder>",
          timestamp: 1,
        },
      ];

      // During Turn 1's tool slice, omo-senpi injects a LOOP GUARD steer reminder
      let injectedLoopGuard = false;
      // manager.stream queues mid-turn content synchronously, so the turn may finish
      // as soon as the continuation that carries the loop guard has been issued.
      const issueStream = manager.stream.bind(manager);
      manager.stream = ((...args: Parameters<typeof manager.stream>) => {
        const issued = issueStream(...args);
        if (injectedLoopGuard) loopGuardQueued.resolve();
        return issued;
      }) as typeof manager.stream;

      const t1 = await drivePiTurn({
        manager,
        sessionId: "s-omo-context",
        messages,
        onSlice: (slice) => {
          if (slice.stopReason === "toolUse" && !injectedLoopGuard) {
            injectedLoopGuard = true;
            messages.push({
              role: "user",
              content:
                "<system-reminder> LOOP GUARD - NEAR-IDENTICAL TOOL CALLS: your last 5 calls </system-reminder>",
              timestamp: 2,
            });
          }
        },
      });
      expect(t1.finalMessage.stopReason).toBe("stop");
      expect(loopGuardCancelledTurn).toBe(false);
      expect(followUpPrompt).toContain("LOOP GUARD");
      expect(savedAnchor?.lastResponseId).toBe(t1.finalMessage.responseId);

      // Turn 2: omo-senpi's context hook strips Turn 1's ephemeral XML wrappers, drops the
      // transient loop-guard message, and prunes the old toolResult before calling streamSimple.
      const turn2Messages: Message[] = [
        { role: "user", content: "are interrupt and steer implemented?", timestamp: 1 },
        ...messages.filter((m) => m.role === "assistant"),
        { role: "user", content: "ill test it now then!!", timestamp: 3 },
      ];
      const t2 = await drivePiTurn({
        manager,
        sessionId: "s-omo-context",
        messages: turn2Messages,
      });
      expect(t2.finalMessage.stopReason).toBe("stop");
      expect(t2.finalMessage.diagnostics).toBeUndefined();
      const t2Text = t2.finalMessage.content
        .filter((b) => b.type === "text")
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
      expect(t2Text).toContain("ill test it now then!!");
    } finally {
      await manager.shutdown();
    }
  });

  test("17. Abort/failure mid-turn never poisons the anchor: next user turn continues normally", async () => {
    let promptCalls = 0;
    const turn2Started = deferred<void>();
    const { manager } = createHarness(async ({ sendUpdate, signal }) => {
      promptCalls += 1;
      const call = promptCalls;
      if (call === 2) {
        // Turn 2 hangs until the user aborts it.
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "partial" },
        });
        turn2Started.resolve();
        await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
        return { stopReason: "cancelled" };
      }
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `reply-${call}` },
      });
      return { stopReason: "end_turn" };
    });

    try {
      const model = manager.getModels()[0]!;
      const messages: Message[] = [{ role: "user", content: "Turn 1", timestamp: 1 }];
      const t1 = await drivePiTurn({ manager, sessionId: "s-fail", messages });
      expect(t1.finalMessage.stopReason).toBe("stop");

      // Turn 2: aborted mid-stream - the slice is never anchored, but the partial
      // assistant message stays in Pi history (worst case for divergence checks).
      const ac = new AbortController();
      const s2 = manager.stream(
        model,
        { messages: [...messages, { role: "user", content: "Turn 2", timestamp: 2 }] },
        { sessionId: "s-fail", signal: ac.signal },
      );
      await turn2Started.promise;
      ac.abort();
      const t2 = await s2.result();
      expect(t2.stopReason).toBe("aborted");
      messages.push({ role: "user", content: "Turn 2", timestamp: 2 });
      messages.push(t2);

      // Turn 3 must continue normally - no false session_diverged from the
      // unanchored aborted slice sitting between the anchor and the new input.
      messages.push({ role: "user", content: "Turn 3", timestamp: 3 });
      const t3 = await drivePiTurn({ manager, sessionId: "s-fail", messages });
      expect(t3.finalMessage.stopReason).toBe("stop");
      expect(t3.finalMessage.diagnostics).toBeUndefined();
      expect(promptCalls).toBe(3);
    } finally {
      await manager.shutdown();
    }
  });

  test("18. Upgrading with a persisted 0.1.3 (v1) anchor unstucks the session and upgrades it to v2", async () => {
    let savedAnchor: SessionAnchor | undefined;
    // Simulates an anchor written by 0.1.3: old-algorithm fingerprint that hashed
    // toolResults and raw hook wrappers, and no lastResponseId.
    const legacyAnchor: SessionAnchor = {
      version: 1,
      acpSessionId: "mock-session-1",
      cwd: process.cwd(),
      modelId: "gemini-4-neon",
      mode: "default",
      turnCount: 1,
      lastMessageFingerprint: "4:0badf00ddeadbeef",
      mcpFingerprint: "disabled",
      updatedAt: 1,
    };
    const { manager } = createHarness(
      async ({ sendUpdate }) => {
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Ack." },
        });
        return { stopReason: "end_turn" };
      },
      {},
      {
        onAnchorUpdate: (a) => {
          savedAnchor = a;
        },
        getPersistedAnchor: () => legacyAnchor,
      },
    );

    try {
      const asst1: Message = {
        role: "assistant",
        content: [{ type: "text", text: "Turn 1 reply" }],
        api: "antigravity-bridge",
        provider: PROVIDER_ID,
        model: "gemini-4-neon",
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        responseId: "agy:mock-session-1/1.1",
        timestamp: 2,
      } as Message;
      const messages: Message[] = [
        { role: "user", content: "Turn 1", timestamp: 1 },
        asst1,
        {
          role: "toolResult",
          toolCallId: "tc-1",
          toolName: "agy_read",
          content: [{ type: "text", text: "data" }],
          isError: false,
          timestamp: 3,
        },
        { role: "user", content: "Turn 2 after upgrade", timestamp: 4 },
      ];
      const t = await drivePiTurn({ manager, sessionId: "s-upgrade", messages });
      expect(t.finalMessage.stopReason).toBe("stop");
      expect(t.finalMessage.diagnostics).toBeUndefined();
      // The committed anchor is upgraded to the current schema version.
      expect(savedAnchor?.version).toBe(2);
      expect(savedAnchor?.lastResponseId).toBe(t.finalMessage.responseId);
    } finally {
      await manager.shutdown();
    }
  });

  test("19. Escape with a message queued: the message reaches the next prompt and no stale text is replayed", async () => {
    let promptCalls = 0;
    const prompts: string[] = [];
    const firstToolDispatched = deferred<void>();
    const staleTextGoAhead = deferred<void>();
    const { manager } = createHarness(async ({ params, sendUpdate, signal }) => {
      promptCalls += 1;
      const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
      prompts.push(text);
      if (promptCalls === 1) {
        sendUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "esc-tc-1",
          kind: "execute",
          title: "Long command",
          status: "in_progress",
        });
        firstToolDispatched.resolve();
        // Text that lands in the outbox after slice 1 closed: Escape must drop it.
        await staleTextGoAhead.promise;
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "STALE-TURN1-TEXT" },
        });
        if (!signal.aborted) {
          await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
        }
        return { stopReason: "cancelled" };
      }
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Reply: ${text}` },
      });
      return { stopReason: "end_turn" };
    });

    try {
      const model = manager.getModels()[0]!;
      const messages: Message[] = [{ role: "user", content: "Initial task", timestamp: 1 }];
      const s1 = manager.stream(model, { messages: [...messages] }, { sessionId: "s-esc" });
      await firstToolDispatched.promise;
      const slice1 = await s1.result();
      expect(slice1.stopReason).toBe("toolUse");
      messages.push(slice1);
      staleTextGoAhead.resolve();

      // A message arrives mid-turn and is queued; then the user presses Escape.
      messages.push({ role: "user", content: "Stop and do X", timestamp: 2 });
      const ac2 = new AbortController();
      const s2 = manager.stream(model, { messages: [...messages] }, { sessionId: "s-esc", signal: ac2.signal });
      ac2.abort();
      const escaped = await s2.result();
      expect(escaped.stopReason).toBe("aborted");
      expect(promptCalls).toBe(1);

      messages.push({ role: "user", content: "Are you still there?", timestamp: 3 });
      const t3 = await drivePiTurn({ manager, sessionId: "s-esc", messages });
      expect(t3.finalMessage.stopReason).toBe("stop");
      expect(t3.finalMessage.diagnostics).toBeUndefined();
      const t3Text = t3.finalMessage.content
        .filter((b) => b.type === "text")
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
      expect(t3Text).not.toContain("STALE-TURN1-TEXT");
      expect(promptCalls).toBe(2);
      // The queued message was never delivered, so it rides with the next prompt, first.
      expect(prompts[1]).toContain("Stop and do X");
      expect(prompts[1]).toContain("Are you still there?");
      expect(prompts[1]!.indexOf("Stop and do X")).toBeLessThan(prompts[1]!.indexOf("Are you still there?"));
    } finally {
      await manager.shutdown();
    }
  });
  test("20. After native fork, subsequent turns run on the forked ACP session without false divergence", async () => {
    const promptSessionIds: string[] = [];
    const { manager } = createHarness(async ({ params, sendUpdate }) => {
      promptSessionIds.push(params.sessionId);
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `ack-${promptSessionIds.length}` },
      });
      return { stopReason: "end_turn" };
    });

    try {
      const messages: Message[] = [{ role: "user", content: "Turn 1", timestamp: 1 }];
      const t1 = await drivePiTurn({ manager, sessionId: "s-forkflow", messages });
      expect(t1.finalMessage.stopReason).toBe("stop");

      const forkedAnchor = await manager.forkSession("s-forkflow", "s-forkflow");
      expect(forkedAnchor).toBeDefined();
      const forkedId = forkedAnchor!.acpSessionId;
      expect(forkedId).toBe("mock-session-2");

      // First post-fork turn: history still carries pre-fork responseIds.
      messages.push({ role: "user", content: "Turn 2 post-fork", timestamp: 2 });
      const t2 = await drivePiTurn({ manager, sessionId: "s-forkflow", messages });
      expect(t2.finalMessage.stopReason).toBe("stop");
      expect(t2.finalMessage.diagnostics).toBeUndefined();
      expect(t2.finalMessage.responseId).toBe(`agy:${forkedId}/2.1`);

      // Second post-fork turn must stay on the forked session. Regression: the
      // coordinator kept the pre-fork session id, so this turn diverged and the
      // prompts went to the old session.
      messages.push({ role: "user", content: "Turn 3 post-fork", timestamp: 3 });
      const t3 = await drivePiTurn({ manager, sessionId: "s-forkflow", messages });
      expect(t3.finalMessage.stopReason).toBe("stop");
      expect(t3.finalMessage.diagnostics).toBeUndefined();

      expect(promptSessionIds).toEqual(["mock-session-1", forkedId, forkedId]);
    } finally {
      await manager.shutdown();
    }
  });

  test("21. Escape during a mirror tool (aborted follow-up slice) clears buffered output: next turn reaches ACP", async () => {
    let promptCalls = 0;
    const firstToolDispatched = deferred<void>();
    const staleTextGoAhead = deferred<void>();
    const { manager } = createHarness(async ({ params, sendUpdate, signal }) => {
      promptCalls += 1;
      const call = promptCalls;
      if (call === 1) {
        sendUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "esc-tc-2",
          kind: "execute",
          title: "Long command",
          status: "in_progress",
        });
        firstToolDispatched.resolve();
        await staleTextGoAhead.promise;
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "STALE-TURN1-TEXT" },
        });
        await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
        return { stopReason: "cancelled" };
      }
      const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Reply: ${text}` },
      });
      return { stopReason: "end_turn" };
    });

    const outboxLength = (): number => {
      const binding = manager.listBindings()[0];
      if (!binding) return 0;
      return (binding.coordinator as unknown as { outbox: unknown[] }).outbox.length;
    };

    try {
      const model = manager.getModels()[0]!;
      const messages: Message[] = [{ role: "user", content: "Initial task", timestamp: 1 }];
      const s1 = manager.stream(model, { messages: [...messages] }, { sessionId: "s-esc-tool" });
      await firstToolDispatched.promise;
      const slice1 = await s1.result();
      expect(slice1.stopReason).toBe("toolUse");
      messages.push(slice1);
      staleTextGoAhead.resolve();
      for (let i = 0; i < 200 && outboxLength() === 0; i++) {
        await new Promise<void>((r) => setTimeout(r, 5));
      }
      expect(outboxLength()).toBeGreaterThan(0);

      // pi-agent-core re-invokes streamSimple with the aborted signal after an
      // aborted tool batch: continueSlice's pre-check runs abortActiveTurn while
      // the outbox still holds the stale text.
      const ac = new AbortController();
      ac.abort();
      const s2 = manager.stream(
        model,
        { messages: [...messages] },
        { sessionId: "s-esc-tool", signal: ac.signal },
      );
      const abortedSlice = await s2.result();
      expect(abortedSlice.stopReason).toBe("aborted");

      messages.push({ role: "user", content: "Are you still there?", timestamp: 2 });
      const t3 = await drivePiTurn({ manager, sessionId: "s-esc-tool", messages });
      expect(t3.finalMessage.stopReason).toBe("stop");
      expect(t3.finalMessage.diagnostics).toBeUndefined();
      const t3Text = t3.finalMessage.content
        .filter((b) => b.type === "text")
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
      expect(t3Text).toContain("Are you still there?");
      expect(t3Text).not.toContain("STALE-TURN1-TEXT");
      expect(promptCalls).toBe(2);
    } finally {
      await manager.shutdown();
    }
  });

  test("22. Auxiliary requests never reach Antigravity: answered by the compaction model's own provider", async () => {
    let promptCalls = 0;
    const summaryModel = { provider: "anthropic-subscription", id: "claude-sonnet-5-5" };
    const streamCalls: unknown[] = [];
    const summaryStream = { kind: "delegated-summary-stream" };

    const registry = {
      find: (provider: string, id: string) =>
        provider === summaryModel.provider && id === summaryModel.id ? summaryModel : undefined,
      hasConfiguredAuth: () => true,
      getAvailable: () => [summaryModel],
      streamSimple: (model: unknown) => {
        streamCalls.push(model);
        return summaryStream;
      },
    };

    const { manager } = createHarness(
      async () => {
        promptCalls += 1;
        return { stopReason: "end_turn" };
      },
      { compactionModel: "anthropic-subscription/claude-sonnet-5-5" },
      { getModelRegistry: () => registry as never },
    );

    try {
      const model = manager.getModels()[0]!;
      const ctx: Context = { messages: [{ role: "user", content: "summarize this", timestamp: 1 }] };

      // Pi's summarization path: no sessionId, or an explicit auxiliary streamKind.
      const stateless = manager.stream(model, ctx);
      const auxiliary = manager.stream(model, ctx, { sessionId: "s-aux", streamKind: "auxiliary" });

      expect(stateless).toBe(summaryStream as never);
      expect(auxiliary).toBe(summaryStream as never);
      expect(streamCalls).toEqual([summaryModel, summaryModel]);
      expect(promptCalls).toBe(0);
    } finally {
      await manager.shutdown();
    }
  });

  test("24. pi mode sends the bridged-tool policy as a supported prompt extension, never Pi's prompt", async () => {
    const { manager, mock } = createHarness(async ({ sendUpdate }) => {
      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      return { stopReason: "end_turn" };
    });

    try {
      await drivePiTurn({
        manager,
        sessionId: "s-policy",
        messages: [{ role: "user", content: "hello", timestamp: 1 }],
        tools: makePiTools(),
      });

      const newSession = mock.receivedMethods.find((m) => m.method === "session/new");
      const append = (
        newSession?.params as
          | { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } }
          | undefined
      )?._meta?.antigravity?.systemPrompt?.append;

      expect(append).toBeDefined();
      expect(append).toContain('call_mcp_tool(ServerName="pi-bridge"');
      expect(append).toContain("read a file: pi_read");
      expect(append).toContain("run a shell command: pi_bash");
      expect(append).not.toContain("PI_SYSTEM_PROMPT_MUST_NEVER_BE_REPLAYED");
      expect(JSON.stringify(mock.receivedMethods)).not.toContain("excludeDefaultComponents");
    } finally {
      await manager.shutdown();
    }
  });

  test("24d. A toolset change mid-session re-states the tool policy", async () => {
    const receivedPrompts: unknown[][] = [];
    const { manager } = createHarness(async ({ params, sendUpdate }) => {
      receivedPrompts.push(params.prompt as unknown[]);
      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      return { stopReason: "end_turn" };
    });

    try {
      const tools = makePiTools();
      const messages: Message[] = [{ role: "user", content: "one", timestamp: 1 }];

      await drivePiTurn({ manager, sessionId: "s-policy-refresh", messages, tools });
      expect(JSON.stringify(receivedPrompts[0])).not.toContain("call_mcp_tool");

      // An extension loads: Pi's toolset grows, so the session's policy is now stale.
      const grown: Tool[] = [
        ...tools,
        {
          name: "linear_issue",
          description: "Manage Linear issues",
          parameters: { type: "object", properties: { id: { type: "string" } } } as never,
        },
      ];
      messages.push({ role: "user", content: "two", timestamp: 2 });
      await drivePiTurn({ manager, sessionId: "s-policy-refresh", messages, tools: grown });

      const refreshed = JSON.stringify(receivedPrompts.at(-1));
      expect(refreshed).toContain("call_mcp_tool");
      expect(refreshed).toContain("pi_linear_issue");
    } finally {
      await manager.shutdown();
    }
  });

  test("24c. A resumed session carries the tool policy too", async () => {
    const { manager, mock } = createHarness(async ({ sendUpdate }) => {
      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      return { stopReason: "end_turn" };
    });

    try {
      const model = manager.getModels()[0]!;
      const messages: Message[] = [
        { role: "user", content: "first", timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          responseId: "agy:mock-session-1/1.1",
          stopReason: "stop",
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalCost: 0 },
          timestamp: 2,
        } as unknown as Message,
        { role: "user", content: "second", timestamp: 3 },
      ];

      // A fresh manager state with a prior ACP session id forces the resume path.
      await manager
        .stream(model, { messages, tools: makePiTools() }, { sessionId: "s-resume-policy" })
        .result();

      const resumed = mock.receivedMethods.find((m) => m.method === "session/resume");
      const target = resumed ?? mock.receivedMethods.find((m) => m.method === "session/new");
      const append = (
        target?.params as
          | { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } }
          | undefined
      )?._meta?.antigravity?.systemPrompt?.append;

      expect(append).toBeDefined();
      expect(append).toContain("read a file: pi_read");
    } finally {
      await manager.shutdown();
    }
  });

  test("24b. The policy is omitted in native mode and when switched off", async () => {
    for (const overrides of [{ toolMode: "native" as const }, { toolPolicyPrompt: false }]) {
      const { manager, mock } = createHarness(async ({ sendUpdate }) => {
        sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        return { stopReason: "end_turn" };
      }, overrides);
      try {
        await drivePiTurn({
          manager,
          sessionId: "s-policy-off",
          messages: [{ role: "user", content: "hello", timestamp: 1 }],
          tools: makePiTools(),
        });
        expect(JSON.stringify(mock.receivedMethods)).not.toContain("systemPrompt");
      } finally {
        await manager.shutdown();
      }
    }
  });

  test("23. Standing omo context reaches Antigravity once per session, without Pi's base prompt", async () => {
    const receivedPrompts: unknown[][] = [];
    const { manager, mock } = createHarness(async ({ params, sendUpdate }) => {
      receivedPrompts.push(params.prompt as unknown[]);
      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      return { stopReason: "end_turn" };
    });

    const systemPrompt = [
      "PI_SYSTEM_PROMPT_MUST_NEVER_BE_REPLAYED",
      "<!-- senpi-memory:agent-1:begin -->",
      "<agreements>",
      "- [global] [agent] Keep questions short.",
      "</agreements>",
      "<!-- senpi-memory:agent-1:end -->",
    ].join("\n");

    try {
      const model = manager.getModels()[0]!;
      const messages: Message[] = [{ role: "user", content: "first", timestamp: 1 }];

      const t1 = await manager
        .stream(model, { systemPrompt, messages: [...messages] }, { sessionId: "s-ctx" })
        .result();
      messages.push(t1, { role: "user", content: "second", timestamp: 2 });

      await manager
        .stream(model, { systemPrompt, messages: [...messages] }, { sessionId: "s-ctx" })
        .result();

      const first = JSON.stringify(receivedPrompts[0]);
      expect(first).toContain("<pi-context>");
      expect(first).toContain("Keep questions short");
      expect(first).toContain("first");
      expect(first).not.toContain("PI_SYSTEM_PROMPT_MUST_NEVER_BE_REPLAYED");

      // Antigravity keeps it in its own history: the second turn carries only new input.
      expect(receivedPrompts[1]).toEqual([{ type: "text", text: "second" }]);
      expect(JSON.stringify(mock.receivedMethods)).not.toContain(
        "PI_SYSTEM_PROMPT_MUST_NEVER_BE_REPLAYED",
      );
    } finally {
      await manager.shutdown();
    }
  });

  test("23c. A turn that fails re-sends the standing context on the next attempt", async () => {
    const receivedPrompts: unknown[][] = [];
    let failNext = true;
    const { manager } = createHarness(async ({ params, sendUpdate }) => {
      receivedPrompts.push(params.prompt as unknown[]);
      if (failNext) {
        failNext = false;
        throw new Error("worker exploded mid-turn");
      }
      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      return { stopReason: "end_turn" };
    });

    const systemPrompt = "<agreements>\n- keep it short\n</agreements>";

    try {
      const model = manager.getModels()[0]!;
      const first = await manager
        .stream(
          model,
          { systemPrompt, messages: [{ role: "user", content: "one", timestamp: 1 }] },
          { sessionId: "s-ctx-retry" },
        )
        .result();
      expect(first.stopReason).toBe("error");

      await manager
        .stream(
          model,
          { systemPrompt, messages: [{ role: "user", content: "two", timestamp: 2 }] },
          { sessionId: "s-ctx-retry" },
        )
        .result();

      // The context rode on the failed turn, so it must ride again on the next one.
      expect(JSON.stringify(receivedPrompts.at(-1))).toContain("keep it short");
    } finally {
      await manager.shutdown();
    }
  });

  test("23b. Disabling contextBlocks sends nothing but the user's own text", async () => {
    const receivedPrompts: unknown[][] = [];
    const { manager } = createHarness(
      async ({ params, sendUpdate }) => {
        receivedPrompts.push(params.prompt as unknown[]);
        sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        return { stopReason: "end_turn" };
      },
      { contextBlocks: [] },
    );

    try {
      const model = manager.getModels()[0]!;
      await manager
        .stream(
          model,
          {
            systemPrompt: "<agreements>\n- keep it short\n</agreements>",
            messages: [{ role: "user", content: "hello", timestamp: 1 }],
          },
          { sessionId: "s-ctx-off" },
        )
        .result();

      expect(receivedPrompts[0]).toEqual([{ type: "text", text: "hello" }]);
    } finally {
      await manager.shutdown();
    }
  });

  test("25. A summary request carrying a one-off sessionId never reaches Antigravity", async () => {
    let promptCalls = 0;
    const summaryModel = { provider: "openai", id: "gpt-x" };
    const summaryStream = { kind: "delegated" };
    const registry = {
      find: (provider: string, id: string) =>
        provider === summaryModel.provider && id === summaryModel.id ? summaryModel : undefined,
      hasConfiguredAuth: () => true,
      getAvailable: () => [summaryModel],
      streamSimple: () => summaryStream,
    };

    const { manager } = createHarness(
      async () => {
        promptCalls += 1;
        return { stopReason: "end_turn" };
      },
      { compactionModel: "openai/gpt-x" },
      {
        getModelRegistry: () => registry as never,
        getHostSessionId: () => "pi-session-1",
      },
    );

    try {
      const model = manager.getModels()[0]!;
      const ctx: Context = { messages: [{ role: "user", content: "summarize", timestamp: 1 }] };

      // Both hosts generate a fresh uuid for summary requests, so the id will not match.
      const summary = manager.stream(model, ctx, { sessionId: "019417c1-one-off-uuid" });
      expect(summary).toBe(summaryStream as never);
      expect(promptCalls).toBe(0);

      // The session's own turn still goes to Antigravity.
      const real = await manager.stream(model, ctx, { sessionId: "pi-session-1" }).result();
      expect(real.stopReason).toBe("stop");
      expect(promptCalls).toBe(1);
    } finally {
      await manager.shutdown();
    }
  });

  test("25b. On senpi a summary is kept off Antigravity even when the host session id is unreadable", async () => {
    let promptCalls = 0;
    const summaryModel = { provider: "openai", id: "gpt-x" };
    const summaryStream = { kind: "delegated" };
    const registry = {
      find: (provider: string, id: string) =>
        provider === summaryModel.provider && id === summaryModel.id ? summaryModel : undefined,
      hasConfiguredAuth: () => true,
      getAvailable: () => [summaryModel],
      streamSimple: () => summaryStream,
    };

    const mock = new MockAgyAcpServer({
      onPrompt: async ({ sendUpdate }) => {
        promptCalls += 1;
        sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        return { stopReason: "end_turn" };
      },
    });
    const manager = new BridgeSessionManager({
      config: { ...defaultConfig(), compactionModel: "openai/gpt-x", toolBatchDebounceMs: 10 },
      logger: new BridgeLogger({ debug: false }),
      getModelRegistry: () => registry as never,
      // What 0.2.1 hit in production: the extension could not read senpi's session id,
      // so the id comparison was skipped and the summary passed as a turn.
      getHostSessionId: () => undefined,
      hostMarksMainTurns: true,
      transportFactory: ({ handlers }) => ({
        client: mock.createClient(handlers),
        dispose: async () => undefined,
      }),
    });

    try {
      const model = manager.getModels()[0]!;
      const ctx: Context = { messages: [{ role: "user", content: "summarize", timestamp: 1 }] };

      // senpi's createSummaryRequestOptions: a fresh `uuidv7()` sessionId,
      // `cacheRetention: "none"`, and no streamKind.
      const summary = manager.stream(model, ctx, {
        sessionId: "0194a1b2-fresh-summary-uuid",
        cacheRetention: "none",
      } as never);
      expect(summary).toBe(summaryStream as never);
      expect(promptCalls).toBe(0);

      // The real turn carries streamKind "main" and still reaches Antigravity.
      const real = await manager
        .stream(model, ctx, { sessionId: "pi-session-1", streamKind: "main" } as never)
        .result();
      expect(real.stopReason).toBe("stop");
      expect(promptCalls).toBe(1);
    } finally {
      await manager.shutdown();
    }
  });

  test("26. An orphaned Antigravity turn is cancelled when Pi's run ends", async () => {
    const turnReleased = deferred<void>();
    let cancelled = false;
    const { manager } = createHarness(async ({ sendUpdate, signal }) => {
      sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "native-1",
        kind: "execute",
        title: "Run tests",
        rawInput: { CommandLine: "npm test" },
        status: "in_progress",
      });
      signal?.addEventListener("abort", () => {
        cancelled = true;
        turnReleased.resolve();
      });
      await turnReleased.promise;
      return { stopReason: "cancelled" };
    });

    try {
      const model = manager.getModels()[0]!;
      const slice = await manager
        .stream(
          model,
          { messages: [{ role: "user", content: "run the tests", timestamp: 1 }] },
          { sessionId: "s-orphan" },
        )
        .result();
      expect(slice.stopReason).toBe("toolUse");

      // Pi's run ends here (user pressed Escape); neither host calls the provider again.
      expect(manager.abortOrphanedTurns("Pi's agent run ended")).toBe(1);
      await turnReleased.promise;
      expect(cancelled).toBe(true);
      expect(manager.getActiveBinding("s-orphan")?.coordinator.isTurnActive).toBe(false);
    } finally {
      await manager.shutdown();
    }
  });

  test("27. A new prompt is never answered from an orphaned turn's buffered output", async () => {
    const prompts: string[] = [];
    const firstTurnHeld = deferred<void>();
    const { manager } = createHarness(async ({ params, sendUpdate }) => {
      prompts.push(JSON.stringify(params.prompt));
      if (prompts.length === 1) {
        sendUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "native-1",
          kind: "execute",
          title: "Run tests",
          rawInput: { CommandLine: "npm test" },
          status: "in_progress",
        });
        await firstTurnHeld.promise;
        return { stopReason: "cancelled" };
      }
      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer two" } });
      return { stopReason: "end_turn" };
    });

    try {
      const model = manager.getModels()[0]!;
      const messages: Message[] = [{ role: "user", content: "one", timestamp: 1 }];
      const slice = await manager
        .stream(model, { messages: [...messages] }, { sessionId: "s-stale" })
        .result();
      expect(slice.stopReason).toBe("toolUse");
      messages.push(slice);

      // Pi's run ended (Escape): the ACP turn is orphaned with output still buffered.
      manager.abortOrphanedTurns("Pi's agent run ended");
      firstTurnHeld.resolve();

      messages.push({ role: "user", content: "two", timestamp: 2 });
      const second = await manager
        .stream(model, { messages: [...messages] }, { sessionId: "s-stale" })
        .result();

      const text = second.content
        .filter((b) => b.type === "text")
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
      expect(text).toContain("answer two");
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("two");
    } finally {
      await manager.shutdown();
    }
  });

  test("28. An anchor from another Pi session is not resumed", async () => {
    const resumed: string[] = [];
    const { manager, mock } = createHarness(
      async ({ sendUpdate }) => {
        sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        return { stopReason: "end_turn" };
      },
      {},
      {
        // Pi passes its own session id on a main turn, so these match in practice.
        getHostSessionId: () => "s-forked",
        getPersistedAnchor: () => ({
          version: 2,
          acpSessionId: "acp-from-session-A",
          cwd: process.cwd(),
          modelId: "gemini-4-neon",
          mode: "auto",
          turnCount: 3,
          lastMessageFingerprint: "",
          mcpFingerprint: "",
          piSessionId: "pi-session-A",
          updatedAt: Date.now(),
        }),
      },
    );

    try {
      const turn = await drivePiTurn({
        manager,
        sessionId: "s-forked",
        messages: [{ role: "user", content: "hello from the fork", timestamp: 1 }],
      });
      expect(turn.finalMessage.stopReason).toBe("stop");

      for (const call of mock.receivedMethods) {
        if (call.method === "session/resume") {
          resumed.push(String((call.params as { sessionId?: string })?.sessionId));
        }
      }
      expect(resumed).toEqual([]);
      expect(mock.receivedMethods.some((m) => m.method === "session/new")).toBe(true);
    } finally {
      await manager.shutdown();
    }
  });

  test("29. A fresh session gets the ulw directive a reminder refers to, once", async () => {
    const prompts: string[] = [];
    const { manager } = createHarness(async ({ params, sendUpdate }) => {
      prompts.push(JSON.stringify(params.prompt));
      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      return { stopReason: "end_turn" };
    });

    const directive =
      "<ultrawork-mode>\n**MANDATORY**: First line MUST be ULTRAWORK MODE ENABLED!\n</ultrawork-mode>";
    const reminder =
      "<omo-ultrawork-reminder>ultrawork mode is already armed for this session - the ultrawork directive above remains binding; re-read it and continue.</omo-ultrawork-reminder>";

    try {
      // The directive was armed earlier (another model, or before a fork); this
      // Antigravity session starts with none of that history.
      const messages: Message[] = [
        { role: "user", content: `continue the migration ulw\n${directive}`, timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "text", text: "ULTRAWORK MODE ENABLED!" }],
          stopReason: "stop",
          timestamp: 2,
        } as unknown as Message,
        { role: "user", content: `is ultrawork on?\n${reminder}`, timestamp: 3 },
      ];

      const first = await drivePiTurn({ manager, sessionId: "s-carry", messages });
      expect(first.finalMessage.stopReason).toBe("stop");
      expect(prompts[0]).toContain("<pi-carried-directive>");
      expect(prompts[0]).toContain("ULTRAWORK MODE ENABLED");

      // Same session, next turn: Antigravity already has it, so it is not repeated.
      messages.push({ role: "user", content: `next step\n${reminder}`, timestamp: 4 });
      await drivePiTurn({ manager, sessionId: "s-carry", messages });
      expect(prompts[1]).not.toContain("<pi-carried-directive>");
    } finally {
      await manager.shutdown();
    }
  });

  test("29b. A directive arriving in this turn is not duplicated as a carried copy", async () => {
    const prompts: string[] = [];
    const { manager } = createHarness(async ({ params, sendUpdate }) => {
      prompts.push(JSON.stringify(params.prompt));
      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      return { stopReason: "end_turn" };
    });

    try {
      await drivePiTurn({
        manager,
        sessionId: "s-first-arm",
        messages: [
          {
            role: "user",
            content: "go ulw\n<ultrawork-mode>\nMANDATORY first line\n</ultrawork-mode>",
            timestamp: 1,
          },
        ],
      });
      expect(prompts[0]).toContain("<ultrawork-mode>");
      expect(prompts[0]).not.toContain("<pi-carried-directive>");
    } finally {
      await manager.shutdown();
    }
  });

  test("30. A memory note injected mid-turn never cancels the turn and follows up when the turn ends", async () => {
    const prompts: string[] = [];
    const release = deferred<void>();
    let cancelled = false;
    const { manager } = createHarness(async ({ params, sendUpdate, signal }) => {
      prompts.push(JSON.stringify(params.prompt));
      if (prompts.length === 1) {
        // A long-running native action (in the incident: agy's own subagents).
        sendUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "native-1",
          kind: "execute",
          title: "Run build",
          rawInput: { CommandLine: "cargo build" },
          status: "in_progress",
        });
        signal?.addEventListener("abort", () => {
          cancelled = true;
          release.resolve();
        });
        await release.promise;
        if (cancelled) return { stopReason: "cancelled" };
        sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "wave done" } });
        return { stopReason: "end_turn" };
      }
      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "next answer" } });
      return { stopReason: "end_turn" };
    });

    const note =
      '<recalled-memory source="[[notes/x.md]]">\nKibitzer, a background memory advisor, surfaced this stored note.\n</recalled-memory>';

    try {
      const model = manager.getModels()[0]!;
      const messages: Message[] = [{ role: "user", content: "launch the wave", timestamp: 1 }];
      const first = await manager
        .stream(model, { messages: [...messages] }, { sessionId: "s-inject" })
        .result();
      expect(first.stopReason).toBe("toolUse");
      messages.push(first);

      // omo delivers the memory note while the Antigravity turn is still running.
      messages.push({ role: "user", content: note, timestamp: 2 });
      const pending = manager.stream(model, { messages: [...messages] }, { sessionId: "s-inject" }).result();
      release.resolve();
      const second = await pending;

      expect(cancelled).toBe(false);
      // The note never met a main-agent tool result, so it went out as a follow-up
      // prompt in the same Pi run: Pi will not ask again for a message it already has.
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("recalled-memory");
      const secondText = second.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
      expect(secondText).toContain("wave done");
      expect(secondText).toContain("next answer");

      // Delivered once: the user's next prompt does not repeat it.
      messages.push(second);
      messages.push({ role: "user", content: "what next", timestamp: 3 });
      await manager.stream(model, { messages: [...messages] }, { sessionId: "s-inject" }).result();
      expect(prompts).toHaveLength(3);
      expect(prompts[2]).toContain("what next");
      expect(prompts[2]).not.toContain("recalled-memory");
    } finally {
      await manager.shutdown();
    }
  });

  test("31. A host compaction pause at agent_end keeps the turn alive for the resumed run", async () => {
    let cancelled = false;
    const subagentsDone = deferred<void>();
    const { manager } = createHarness(async ({ sendUpdate, signal }) => {
      signal.addEventListener("abort", () => {
        cancelled = true;
      });
      sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "subagents-1",
        kind: "other",
        title: "Run invoke_subagent",
        status: "in_progress",
      });
      await subagentsDone.promise;
      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "all 4 lanes done" } });
      return { stopReason: "end_turn" };
    });

    try {
      const model = manager.getModels()[0]!;
      const messages: Message[] = [{ role: "user", content: "run the wave", timestamp: 1 }];
      const slice = await manager.stream(model, { messages: [...messages] }, { sessionId: "s-pause" }).result();
      expect(slice.stopReason).toBe("toolUse");
      messages.push(slice);

      // agent_end for a compaction pause, then the orphan sweep that follows any run end.
      manager.pauseTurnsForCompaction();
      expect(manager.abortOrphanedTurns("Pi's agent run ended")).toBe(0);
      subagentsDone.resolve();

      const resumed = await manager.stream(model, { messages: [...messages] }, { sessionId: "s-pause" }).result();
      expect(cancelled).toBe(false);
      expect(resumed.stopReason).toBe("stop");
      expect(
        resumed.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
      ).toContain("all 4 lanes done");
    } finally {
      await manager.shutdown();
    }
  });

  test("22b. With no usable summary model the auxiliary request fails with actionable guidance", async () => {
    const { manager } = createHarness(async () => ({ stopReason: "end_turn" }), {
      compactionModel: "",
    });

    try {
      const model = manager.getModels()[0]!;
      const result = await manager
        .stream(model, { messages: [] }, { streamKind: "auxiliary" })
        .result();

      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toContain("No summary model answered it");
      expect(result.errorMessage).toContain("/agy setup");
    } finally {
      await manager.shutdown();
    }
  });
});
