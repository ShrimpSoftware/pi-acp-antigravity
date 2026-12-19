import { describe, expect, test } from "bun:test";
import type { Api, Model, Tool } from "@earendil-works/pi-ai";
import {
  buildToolPolicyAppend,
  classifyHybridTools,
  detectHostEnvironment,
  hasBackgroundShell,
  piModeMcpInstructions,
} from "../../src/mcp/classifier.js";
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

const bashTool = (background: boolean): Tool =>
  ({
    name: "bash",
    description: "Run a shell command.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        ...(background ? { run_in_background: { type: "boolean" } } : {}),
      },
      required: ["command"],
    },
  }) as unknown as Tool;

const omo = detectHostEnvironment({ OMO_CODING_AGENT_DIR: "/home/u/.omo/agent" });

describe("long commands", () => {
  test("go to the user's shell when it can run them in the background", () => {
    const { bridged } = classifyHybridTools([bashTool(true)], { mode: "pi" });
    expect(hasBackgroundShell(bridged)).toBe(true);

    const policy = buildToolPolicyAppend(bridged, "pi", omo) ?? "";
    expect(policy).toContain("Run long commands - builds, test suites, device installs - with pi_bash");
    expect(policy).toContain("run_in_background: true");
    expect(policy).not.toContain("longer than two minutes");

    const bash = bridged.find((tool) => tool.piName === "bash")!;
    expect(bash.description).toContain("delivered to you as a message");
    expect(bash.description).not.toContain("your own background shell");
    expect(piModeMcpInstructions(true)).not.toContain("long-running background commands");
  });

  test("still go to Antigravity's shell when the bridged one cannot background them", () => {
    const { bridged } = classifyHybridTools([bashTool(false)], { mode: "pi" });
    expect(hasBackgroundShell(bridged)).toBe(false);

    const policy = buildToolPolicyAppend(bridged, "pi", omo) ?? "";
    expect(policy).toContain("longer than two minutes");
    const bash = bridged.find((tool) => tool.piName === "bash")!;
    expect(bash.description).toContain("your own background shell");
    expect(piModeMcpInstructions(false)).toContain("long-running background commands");
  });

  test("keep Antigravity's shell when bash is not bridged at all", () => {
    const { bridged } = classifyHybridTools([bashTool(true)], { mode: "hybrid" });
    expect(hasBackgroundShell(bridged)).toBe(false);
  });
});

describe("a turn waiting on native subagents", () => {
  function setup() {
    let cancels = 0;
    const client = {
      prompt: () => new Promise(() => undefined),
      cancel: () => {
        cancels += 1;
      },
    } as unknown as ConstructorParameters<typeof TurnCoordinator>[0]["client"];
    const coordinator = new TurnCoordinator({
      acpSessionId: "acp-main",
      client,
      mirrorRegistry: new MirrorRegistry(),
      toolBatchDebounceMs: 0,
      toolBatchMaxMs: 0,
      watchdogIdleMs: 20,
      watchdogBusyMs: 60_000,
    });
    coordinator.startTurn(new PiEventWriter({ model: MODEL }), [{ type: "text", text: "run the wave" }]);
    const frame = (name: string, status: string) =>
      coordinator.handleSessionUpdate({
        sessionId: "acp-main",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: `call-${name}`,
          name,
          title: `Run ${name}`,
          kind: "other",
          status,
        },
      });
    return { coordinator, frame, cancels: () => cancels };
  }

  test("is not cancelled by the idle window once the subagent card has completed", async () => {
    const { coordinator, frame, cancels } = setup();
    // agy marks invoke_subagent completed as soon as the subagent starts.
    frame("invoke_subagent", "completed");

    // Time is the behaviour under test: outlast the 20ms idle window several times over.
    await Bun.sleep(120);
    expect(cancels()).toBe(0);
    expect(coordinator.isTurnActive).toBe(true);
  });

  test("counts a message to an existing subagent as subagent work too", async () => {
    const { coordinator, frame, cancels } = setup();
    frame("send_message", "completed");
    await Bun.sleep(120);
    expect(cancels()).toBe(0);
    expect(coordinator.isTurnActive).toBe(true);
  });

  test("still lets the idle window end a turn with no subagents", async () => {
    const { coordinator, frame, cancels } = setup();
    frame("view_file", "completed");
    await Bun.sleep(120);
    expect(cancels()).toBe(1);
    expect(coordinator.isTurnActive).toBe(false);
  });
});
