import { describe, expect, test } from "bun:test";
import type { AssistantMessage, Context, Message, ToolCall } from "@earendil-works/pi-ai";
import { defaultConfig } from "../../src/config.js";
import { BridgeLogger } from "../../src/diagnostics/logger.js";
import { BridgeSessionManager } from "../../src/session/manager.js";
import { PROVIDER_ID } from "../../src/types.js";
import { MockAgyAcpServer } from "../helpers/mock-agy-acp.js";

/**
 * Faithfully mirrors omo's `collapse-repetition` detector (`paragraph-repeat`, `line-cycle`,
 * `near-duplicate`) and `RepetitiveTurnsLane` (`hasToolCall`) so we prove mathematically
 * that long multi-tool Antigravity turns NEVER trigger false-positive repetition aborts.
 */
function jaccardSimilarity(a: string, b: string): number {
  const tokensA = new Set(a.toLowerCase().split(/\s+/).filter(Boolean));
  const tokensB = new Set(b.toLowerCase().split(/\s+/).filter(Boolean));
  if (tokensA.size === 0 && tokensB.size === 0) return 1;
  let intersection = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) intersection += 1;
  }
  return intersection / (tokensA.size + tokensB.size - intersection);
}

function detectThinkingRepetition(thinkingText: string): string | undefined {
  const paragraphs = thinkingText
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 64);

  // 1. paragraph-repeat (>= 3 identical >=64-char paragraphs)
  const counts = new Map<string, number>();
  for (const p of paragraphs) {
    const next = (counts.get(p) ?? 0) + 1;
    counts.set(p, next);
    if (next >= 3) return "paragraph-repeat";
  }

  // 2. line-cycle (>= 6 cycles, >= 384 chars)
  const lines = thinkingText
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  for (let period = 1; period <= 4; period++) {
    let run = 1;
    for (let i = period; i < lines.length; i++) {
      if (lines[i] === lines[i - period]) {
        run += 1;
        if (run >= 6 * period) {
          const cycleBytes = lines.slice(i - run + 1, i + 1).join("\n").length;
          if (cycleBytes >= 384) return "line-cycle";
        }
      } else {
        run = 1;
      }
    }
  }

  // 3. near-duplicate (>= 8 echoes in 12 paragraphs at Jaccard >= 0.5)
  for (let i = 0; i <= paragraphs.length - 12; i++) {
    const window = paragraphs.slice(i, i + 12);
    const anchor = window[0]!;
    let echoes = 0;
    for (const p of window) {
      if (jaccardSimilarity(anchor, p) >= 0.5) echoes += 1;
    }
    if (echoes >= 8) return "near-duplicate";
  }

  return undefined;
}

describe("Regression: zero thinking-stream pollution & omo repetition-guard immunity", () => {
  test("20 consecutive native tool calls with identical titles produce 0 thinking pollution and real ToolCalls on every slice", async () => {
    const mock = new MockAgyAcpServer({
      onPrompt: async ({ sendUpdate }) => {
        sendUpdate({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Inspecting project files methodically." },
        });

        for (let i = 1; i <= 20; i++) {
          sendUpdate({
            sessionUpdate: "tool_call",
            toolCallId: `native-read-${i}`,
            kind: "read",
            title: "View file",
            status: "in_progress",
            rawInput: { AbsolutePath: `/repo/src/mod_${i}.ts`, StartLine: 1, EndLine: 100 },
          });
          sendUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: `native-read-${i}`,
            status: "completed",
            content: [
              {
                type: "content",
                content: { type: "text", text: `export const mod${i} = ${i};` },
              },
            ],
          });
        }

        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "All 20 modules audited cleanly." },
        });
        return { stopReason: "end_turn" };
      },
    });

    const manager = new BridgeSessionManager({
      config: { ...defaultConfig(), hybridMcp: false, toolBatchDebounceMs: 0 },
      logger: new BridgeLogger({ debug: false }),
      transportFactory: ({ handlers }) => ({
        client: mock.createClient(handlers),
        dispose: async () => undefined,
      }),
    });

    const model = manager.getModels()[0]!;
    const messages: Message[] = [{ role: "user", content: "Audit all 20 modules", timestamp: 1 }];
    const allSlices: AssistantMessage[] = [];
    let combinedThinking = "";
    let totalEmittedMirrorCalls = 0;

    try {
      // Simulate Pi's agent-loop slice driver
      while (true) {
        const ctx: Context = { messages: [...messages] };
        const stream = manager.stream(model, ctx, { sessionId: "rep-guard-sess" });
        const slice = await stream.result();
        allSlices.push(slice);
        messages.push(slice);

        for (const block of slice.content) {
          if (block.type === "thinking") {
            combinedThinking += block.thinking;
          }
        }

        const toolCalls = slice.content.filter((b): b is ToolCall => b.type === "toolCall");
        if (slice.stopReason === "toolUse") {
          // Every tool slice MUST carry real structured ToolCalls (resets omo RepetitiveTurnsLane!)
          expect(toolCalls.length).toBeGreaterThan(0);
          totalEmittedMirrorCalls += toolCalls.length;

          const registry = manager.getMirrorRegistryForActiveTurn();
          for (const tc of toolCalls) {
            const acpId = String((tc.arguments as Record<string, unknown>).acpToolCallId ?? "");
            const res = await registry.awaitExecution(tc.id, acpId);
            messages.push({
              role: "toolResult",
              toolCallId: tc.id,
              toolName: tc.name,
              content: res.content,
              isError: res.details.isError,
              timestamp: Date.now(),
            });
          }
          continue;
        }

        expect(slice.stopReason).toBe("stop");
        expect(slice.provider).toBe(PROVIDER_ID);
        break;
      }

      expect(totalEmittedMirrorCalls).toBe(20);
      expect(combinedThinking).toBe("Inspecting project files methodically.");
      expect(combinedThinking).not.toContain("View file");
      expect(combinedThinking).not.toContain("mod_1.ts");
      expect(detectThinkingRepetition(combinedThinking)).toBeUndefined();

      const finalText = allSlices
        .at(-1)!
        .content.filter((b) => b.type === "text")
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
      expect(finalText).toBe("All 20 modules audited cleanly.");
    } finally {
      await manager.shutdown();
    }
  });
});
