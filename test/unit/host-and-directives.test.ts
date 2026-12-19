import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import type { Message, Tool } from "@earendil-works/pi-ai";
import { buildToolPolicyAppend, classifyHybridTools, detectHostEnvironment } from "../../src/mcp/classifier.js";
import { isBackgroundNoteText } from "../../src/session/anchor.js";
import {
  collectUserText,
  extractDirectiveBlocks,
  extractSystemContextBlocks,
} from "../../src/stream/context-blocks.js";

const mkTool = (name: string): Tool =>
  ({ name, description: name, parameters: { type: "object", properties: {} } }) as unknown as Tool;

describe("host environment", () => {
  test("omo is recognised from its agent-dir variable, not mistaken for stock Pi", () => {
    const host = detectHostEnvironment({ OMO_CODING_AGENT_DIR: "/home/u/.omo/agent" });
    expect(host).toEqual({
      name: "omo",
      label: "omo, a fork of the Pi coding agent",
      agentDir: "/home/u/.omo/agent",
      isPiFork: true,
      marksMainTurns: false,
    });
    expect(detectHostEnvironment({ SENPI_CODING_AGENT_DIR: "/x/.omo/agent" }).name).toBe("omo");
  });

  test("only a senpi engine is trusted to stamp every interactive turn streamKind 'main'", () => {
    // omo exports both; the capability belongs to the senpi engine, not the brand.
    expect(
      detectHostEnvironment({
        OMO_CODING_AGENT_DIR: "/home/u/.omo/agent",
        SENPI_CODING_AGENT_DIR: "/home/u/.omo/agent",
      }).marksMainTurns,
    ).toBe(true);
    expect(detectHostEnvironment({ SENPI_RUNTIME: "bun" }).marksMainTurns).toBe(true);
    // Upstream Pi never sets streamKind, so an absent one must not mean "summary" there.
    expect(detectHostEnvironment({}).marksMainTurns).toBe(false);
    expect(detectHostEnvironment({ PI_CODING_AGENT_DIR: "/home/u/.pi/agent" }).marksMainTurns).toBe(false);
  });

  test("another fork is named after its variable prefix", () => {
    const host = detectHostEnvironment({ TAU_CODING_AGENT_DIR: "/t/.tau/agent" });
    expect(host.name).toBe("tau");
    expect(host.agentDir).toBe("/t/.tau/agent");
    expect(host.isPiFork).toBe(true);
  });

  test("stock Pi falls back to ~/.pi/agent", () => {
    expect(detectHostEnvironment({})).toEqual({
      name: "Pi",
      label: "the Pi coding agent",
      agentDir: path.join(os.homedir(), ".pi", "agent"),
      isPiFork: false,
      marksMainTurns: false,
    });
    expect(detectHostEnvironment({ PI_CODING_AGENT_DIR: "/p" }).agentDir).toBe("/p");
  });

  test("the tool policy tells the model where it actually runs", () => {
    const { bridged } = classifyHybridTools([mkTool("read"), mkTool("todo")], { mode: "pi" });
    const host = detectHostEnvironment({ OMO_CODING_AGENT_DIR: "/home/u/.omo/agent" });
    const policy = buildToolPolicyAppend(bridged, "pi", host) ?? "";

    expect(policy).toContain("You are running inside omo, a fork of the Pi coding agent");
    expect(policy).toContain("/home/u/.omo/agent - not ~/.pi/agent");
    expect(policy).not.toContain("inside the user's Pi coding agent");
    expect(policy).toContain("read a file: pi_read");
  });
});

describe("background notes", () => {
  test("omo memory recalls are background notes", () => {
    expect(isBackgroundNoteText('<recalled-memory source="[[a.md]]">\nnote\n</recalled-memory>')).toBe(true);
    expect(
      isBackgroundNoteText("<recalled-memory>a</recalled-memory>\n\n<recalled-memory>b</recalled-memory>"),
    ).toBe(true);
  });

  test("typed text, loop guards and reminders are not, so they still steer", () => {
    expect(isBackgroundNoteText("actually hard do with carbon")).toBe(false);
    expect(isBackgroundNoteText("stop <recalled-memory>note</recalled-memory>")).toBe(false);
    expect(isBackgroundNoteText("<system-reminder> LOOP GUARD - NEAR-IDENTICAL TOOL CALLS </system-reminder>")).toBe(
      false,
    );
    expect(isBackgroundNoteText("   ")).toBe(false);
  });
});

describe("directive carry-over", () => {
  const directive = "<ultrawork-mode>\n**MANDATORY**: First line MUST be ULTRAWORK MODE ENABLED!\n</ultrawork-mode>";
  const messages = [
    { role: "user", content: `do the thing ulw\n${directive}`, timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2 },
    {
      role: "user",
      content: "<omo-ultrawork-reminder>ultrawork mode is already armed for this session - the ultrawork directive above remains binding; re-read it and continue.</omo-ultrawork-reminder>",
      timestamp: 3,
    },
  ] as unknown as Message[];

  test("the directive is found in the turns before the current one", () => {
    const prior = collectUserText(messages, 1);
    const blocks = extractDirectiveBlocks(prior);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.text).toContain("ULTRAWORK MODE ENABLED");
  });

  test("a reminder alone carries no directive text of its own", () => {
    expect(extractDirectiveBlocks(collectUserText(messages.slice(2)))).toEqual([]);
  });

  test("the latest copy of a repeated block wins over a stale earlier one", () => {
    const text = "<agreements>\nold\n</agreements>\n\n<agreements>\nnew\n</agreements>";
    expect(extractSystemContextBlocks(text, ["agreements"])).toEqual([{ name: "agreements", text: "new" }]);
  });
});
