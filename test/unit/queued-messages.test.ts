import { describe, expect, test } from "bun:test";
import type { Api, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import type { McpCallToolResult, McpToolInvocation } from "../../src/mcp/server.js";
import { TurnCoordinator } from "../../src/session/coordinator.js";
import { PiEventWriter } from "../../src/stream/writer.js";
import { MirrorRegistry } from "../../src/tools/mirror-registry.js";

const MODEL = {
  id: "gemini-4-neon",
  name: "Gemini 4 Neon",
  api: "antigravity-acp",
  provider: "antigravity",
  baseUrl: "",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 65_536,
} as unknown as Model<Api>;

function setup() {
  const prompts: string[][] = [];
  let cancelCalls = 0;
  const client = {
    prompt: (params: { prompt: Array<{ type: string; text?: string }> }) => {
      prompts.push(params.prompt.map((b) => (b.type === "text" ? (b.text ?? "") : `[${b.type}]`)));
      return new Promise(() => undefined);
    },
    cancel: () => {
      cancelCalls += 1;
    },
  } as unknown as ConstructorParameters<typeof TurnCoordinator>[0]["client"];
  const coordinator = new TurnCoordinator({
    acpSessionId: "acp-main",
    client,
    mirrorRegistry: new MirrorRegistry(),
    toolBatchDebounceMs: 0,
    toolBatchMaxMs: 0,
    watchdogIdleMs: 60_000,
    watchdogBusyMs: 60_000,
  });
  const writer = () => new PiEventWriter({ model: MODEL });
  coordinator.startTurn(writer(), [{ type: "text", text: "start" }]);
  return { coordinator, prompts, writer, cancels: () => cancelCalls };
}

function invocation(callId: string, conversationId?: string): McpToolInvocation {
  return {
    callId,
    mcpName: "pi_read",
    piName: "read",
    arguments: { path: "a.txt" },
    epoch: 0,
    signal: new AbortController().signal,
    ...(conversationId ? { conversationId } : {}),
  };
}

function result(toolCallId: string): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "read",
    content: [{ type: "text", text: "file contents" }],
    isError: false,
    timestamp: Date.now(),
  };
}

const textOf = (res: McpCallToolResult) =>
  res.content.map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join("\n");

describe("messages that arrive while Antigravity is working", () => {
  test("ride on the main agent's next Pi tool result, without cancelling the turn", async () => {
    const { coordinator, writer, cancels } = setup();
    const pending = coordinator.handleMcpToolCall(invocation("c1", "acp-main"));

    coordinator.continueSlice(writer(), [result("c1")], [{ type: "text", text: "use carbon for hard lanes" }]);
    const delivered = await pending;

    expect(cancels()).toBe(0);
    expect(coordinator.isTurnActive).toBe(true);
    expect(textOf(delivered)).toContain("file contents");
    expect(textOf(delivered)).toContain("<pi-queued-messages>");
    expect(textOf(delivered)).toContain("use carbon for hard lanes");
  });

  test("never go to a native agy subagent, whose calls carry their own conversation id", async () => {
    const { coordinator, writer } = setup();
    const fromSubagent = coordinator.handleMcpToolCall(invocation("c-sub", "conv-subagent"));
    coordinator.continueSlice(writer(), [result("c-sub")], [{ type: "text", text: "for the main agent" }]);
    expect(textOf(await fromSubagent)).not.toContain("for the main agent");

    const fromMain = coordinator.handleMcpToolCall(invocation("c-main", "acp-main"));
    coordinator.continueSlice(writer(), [result("c-main")], []);
    expect(textOf(await fromMain)).toContain("for the main agent");
  });

  test("are delivered once", async () => {
    const { coordinator, writer } = setup();
    const first = coordinator.handleMcpToolCall(invocation("c1"));
    coordinator.continueSlice(writer(), [result("c1")], [{ type: "text", text: "only once" }]);
    expect(textOf(await first)).toContain("only once");

    const second = coordinator.handleMcpToolCall(invocation("c2"));
    coordinator.continueSlice(writer(), [result("c2")], []);
    expect(textOf(await second)).not.toContain("only once");
  });

  test("with an image wait for a prompt, since a tool result cannot carry them faithfully", async () => {
    const { coordinator, writer } = setup();
    const pending = coordinator.handleMcpToolCall(invocation("c1"));
    coordinator.continueSlice(writer(), [result("c1")], [
      { type: "text", text: "look at this" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]);
    expect(textOf(await pending)).not.toContain("look at this");
  });
});
