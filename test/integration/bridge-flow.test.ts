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

      // Verify zero systemPrompt.append or excludeDefaultComponents ever sent over ACP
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
      { toolBatchDebounceMs: 5, toolBatchMaxMs: 15 },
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
      expect(mcpResponses[2]!.text).toContain("pre-detached");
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

    // 14b: Mid-turn live steering cancels active turn and starts steered prompt on same warm session
    let promptCalls = 0;
    const toolDispatched = deferred<void>();
    const { manager: steerMgr } = createHarness(
      async ({ params, sendUpdate, signal }) => {
        promptCalls += 1;
        if (promptCalls === 1) {
          sendUpdate({
            sessionUpdate: "tool_call",
            toolCallId: "steer-tc-1",
            kind: "execute",
            title: "Long command",
            status: "in_progress",
          });
          toolDispatched.resolve();
          await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
          return { stopReason: "cancelled" };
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

      // Inject steering user message while tool turn is active!
      messages.push({ role: "user", content: "Stop that and do X instead", timestamp: 2 });
      const s2 = steerMgr.stream(model, { messages: [...messages] }, { sessionId: "s-steer" });
      const finalSteered = await s2.result();
      expect(finalSteered.stopReason).toBe("stop");
      const finalText = finalSteered.content
        .filter((b) => b.type === "text")
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
      expect(finalText).toBe("Steered reply for: Stop that and do X instead");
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
});
