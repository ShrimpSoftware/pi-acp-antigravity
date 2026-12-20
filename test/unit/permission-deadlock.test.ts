import { describe, expect, test } from "bun:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { AcpRequestPermissionParams } from "../../src/acp/protocol.js";
import { TurnCoordinator, type InteractionResolver } from "../../src/session/coordinator.js";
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

const bypassRequest: AcpRequestPermissionParams = {
  sessionId: "acp-main",
  toolCall: {
    toolCallId: "call_cargo",
    title: "cargo fmt && cargo build",
    kind: "execute",
    rawInput: { CommandLine: "cargo build", BypassSandbox: true },
  },
  options: [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ],
} as unknown as AcpRequestPermissionParams;

function setup(resolveInteraction?: InteractionResolver) {
  const mirrorRegistry = new MirrorRegistry();
  const client = {
    prompt: () => new Promise(() => undefined),
    cancel: () => undefined,
  } as unknown as ConstructorParameters<typeof TurnCoordinator>[0]["client"];
  const coordinator = new TurnCoordinator({
    acpSessionId: "acp-main",
    client,
    mirrorRegistry,
    toolBatchDebounceMs: 0,
    toolBatchMaxMs: 0,
    watchdogIdleMs: 60_000,
    watchdogBusyMs: 60_000,
    ...(resolveInteraction ? { resolveInteraction } : {}),
  });
  return { coordinator, mirrorRegistry, writer: () => new PiEventWriter({ model: MODEL }) };
}

const allowAll: InteractionResolver = {
  permission: async (params) => ({
    outcome: { outcome: "selected", optionId: params.options.find((o) => o.kind === "allow_once")!.optionId },
  }),
  question: async () => ({ action: "cancel" }),
};

describe("a permission request that arrives while Pi runs the command's own card", () => {
  async function openCommandCard(coordinator: TurnCoordinator, writer: () => PiEventWriter) {
    const w1 = writer();
    coordinator.startTurn(w1, [{ type: "text", text: "build it" }]);
    coordinator.handleSessionUpdate({
      sessionId: "acp-main",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_cargo",
        name: "run_command",
        title: "cargo fmt && cargo build",
        kind: "execute",
        status: "pending",
      },
    });
    // Pi now holds the slice and is waiting on the agy_bash card.
    expect((await w1.stream.result()).stopReason).toBe("toolUse");
  }

  test("is answered straight away instead of waiting for a slice that cannot come", async () => {
    const { coordinator, writer } = setup(allowAll);
    await openCommandCard(coordinator, writer);

    const answer = await coordinator.handlePermissionRequest(bypassRequest);
    expect(answer).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
  });

  test("lets the command finish, which is what releases Pi's waiting card", async () => {
    const { coordinator, mirrorRegistry, writer } = setup(allowAll);
    await openCommandCard(coordinator, writer);

    await coordinator.handlePermissionRequest(bypassRequest);
    coordinator.handleSessionUpdate({
      sessionId: "acp-main",
      update: { sessionUpdate: "tool_call_update", toolCallId: "call_cargo", status: "completed" },
    });

    const waited = await mirrorRegistry.awaitExecution("pi-side-id", "call_cargo", undefined);
    expect(waited.details.status).toBe("completed");
  });

  test("is still shown as a card when a Pi slice is attached to show it", async () => {
    let directCalls = 0;
    const { coordinator, writer } = setup({
      ...allowAll,
      permission: async (params) => {
        directCalls += 1;
        return allowAll.permission(params);
      },
    });
    const w1 = writer();
    coordinator.startTurn(w1, [{ type: "text", text: "build it" }]);

    void coordinator.handlePermissionRequest(bypassRequest);
    const slice = await w1.stream.result();
    expect(directCalls).toBe(0);
    expect(slice.content.some((b) => b.type === "toolCall" && b.name === "agy_permission")).toBe(true);
  });
});
