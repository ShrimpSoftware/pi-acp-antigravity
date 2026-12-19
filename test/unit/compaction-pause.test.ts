import { describe, expect, test } from "bun:test";
import type { Api, Message, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import type { McpToolInvocation } from "../../src/mcp/server.js";
import { endedForCompaction } from "../../src/session/compaction.js";
import { TurnCoordinator } from "../../src/session/coordinator.js";
import { extractContextTail } from "../../src/stream/prompt-blocks.js";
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

class CompactionAbortError extends Error {
  constructor() {
    super("Paused to compact the conversation");
    this.name = "CompactionAbortError";
  }
}

function setup(options: { watchdogIdleMs?: number; toolBatchDebounceMs?: number } = {}) {
  let cancels = 0;
  let finishPrompt!: () => void;
  const client = {
    prompt: () =>
      new Promise((resolve) => {
        finishPrompt = () => resolve({ stopReason: "end_turn" });
      }),
    cancel: () => {
      cancels += 1;
    },
  } as unknown as ConstructorParameters<typeof TurnCoordinator>[0]["client"];
  const coordinator = new TurnCoordinator({
    acpSessionId: "acp-main",
    client,
    mirrorRegistry: new MirrorRegistry(),
    toolBatchDebounceMs: options.toolBatchDebounceMs ?? 0,
    toolBatchMaxMs: 60_000,
    watchdogIdleMs: options.watchdogIdleMs ?? 60_000,
    watchdogBusyMs: 60_000,
  });
  const say = (text: string) =>
    coordinator.handleSessionUpdate({
      sessionId: "acp-main",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    });
  return {
    coordinator,
    say,
    cancels: () => cancels,
    finish: () => finishPrompt(),
    writer: () => new PiEventWriter({ model: MODEL }),
  };
}

const invocation = (callId: string): McpToolInvocation => ({
  callId,
  mcpName: "pi_bash",
  piName: "bash",
  arguments: { command: "cargo test" },
  epoch: 0,
  signal: new AbortController().signal,
});

const textOf = (message: { content: Array<{ type: string; text?: string }> }) =>
  message.content.map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("");

describe("a host compaction pause", () => {
  test("keeps the Antigravity turn running and hands its output to the resumed run", async () => {
    const { coordinator, say, cancels, finish, writer } = setup();
    const pause = new AbortController();
    const w1 = writer();
    coordinator.startTurn(w1, [{ type: "text", text: "build it" }], pause.signal);
    say("working... ");

    pause.abort(new CompactionAbortError());
    expect((await w1.stream.result()).stopReason).toBe("aborted");
    expect(cancels()).toBe(0);
    expect(coordinator.isTurnActive).toBe(true);
    expect(coordinator.isPausedForCompaction).toBe(true);

    // The subagents keep reporting while the host compacts.
    say("subagents finished.");
    finish();

    const w2 = writer();
    coordinator.continueSlice(w2, [], []);
    const resumed = await w2.stream.result();
    expect(resumed.stopReason).toBe("stop");
    expect(textOf(resumed)).toBe("subagents finished.");
    expect(coordinator.isPausedForCompaction).toBe(false);
  });

  test("re-sends a Pi tool call that was still waiting in the dropped slice", async () => {
    const { coordinator, cancels, finish, writer } = setup({ toolBatchDebounceMs: 60_000 });
    const pause = new AbortController();
    const w1 = writer();
    coordinator.startTurn(w1, [{ type: "text", text: "test it" }], pause.signal);
    const call = coordinator.handleMcpToolCall(invocation("c1"));

    pause.abort(new CompactionAbortError());
    await w1.stream.result();
    expect(cancels()).toBe(0);

    // The resumed context no longer holds c1, so the bridge offers it again.
    const w2 = writer();
    coordinator.continueSlice(w2, [], []);
    coordinator.handleSessionUpdate({
      sessionId: "acp-main",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "." } },
    });
    const resumed = await w2.stream.result();
    expect(resumed.stopReason).toBe("toolUse");
    expect(resumed.content.some((b) => b.type === "toolCall" && b.id === "c1")).toBe(true);

    const toolResult: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "bash",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: Date.now(),
    };
    const w3 = writer();
    coordinator.continueSlice(w3, [toolResult], []);
    expect((await call).content[0]).toEqual({ type: "text", text: "ok" });
    finish();
    await w3.stream.result();
  });

  test("still cancels on an ordinary abort", async () => {
    const { coordinator, cancels, writer } = setup();
    const userAbort = new AbortController();
    const w1 = writer();
    coordinator.startTurn(w1, [{ type: "text", text: "go" }], userAbort.signal);
    userAbort.abort(new Error("user pressed Escape"));
    await w1.stream.result();
    expect(cancels()).toBe(1);
    expect(coordinator.isTurnActive).toBe(false);
    expect(coordinator.isPausedForCompaction).toBe(false);
  });

  test("does not let the idle watchdog end the turn while the host compacts", async () => {
    const { coordinator, cancels, writer } = setup({ watchdogIdleMs: 20 });
    const pause = new AbortController();
    coordinator.startTurn(writer(), [{ type: "text", text: "go" }], pause.signal);
    pause.abort(new CompactionAbortError());

    // Time is the behaviour under test: outlast the idle window several times over.
    await Bun.sleep(120);
    expect(cancels()).toBe(0);
    expect(coordinator.isTurnActive).toBe(true);
  });
});

describe("recognising a compaction pause at agent_end", () => {
  test("matches the aborted message senpi records", () => {
    // Shape of the real message from a 178K-token threshold compaction.
    const paused = {
      messages: [
        { role: "toolResult", toolCallId: "t", content: [] },
        {
          role: "assistant",
          stopReason: "aborted",
          abortSource: "compaction",
          errorMessage: "Paused to compact the conversation",
          provider: "antigravity",
          content: [],
        },
      ],
    };
    expect(endedForCompaction(paused)).toBe(true);
  });

  test("does not match a run the user stopped or that simply finished", () => {
    expect(
      endedForCompaction({ messages: [{ role: "assistant", stopReason: "aborted", content: [] }] }),
    ).toBe(false);
    expect(endedForCompaction({ messages: [{ role: "assistant", stopReason: "stop", content: [] }] })).toBe(
      false,
    );
    expect(endedForCompaction({})).toBe(false);
  });
});

describe("host summaries", () => {
  test("are never forwarded to Antigravity, which keeps the full history itself", () => {
    const messages = [
      {
        role: "user",
        content:
          "The conversation history before this point was compacted into the following summary:\n\n<summary>\n...\n</summary>",
        timestamp: 1,
      },
      { role: "user", content: "next step please", timestamp: 2 },
    ] as unknown as Message[];
    const tail = extractContextTail(messages);
    expect(tail.trailingUsers).toHaveLength(1);
    expect(tail.trailingUsers[0]!.content).toBe("next step please");
  });
});
