import { describe, expect, test } from "bun:test";
import {
  extractSystemContextBlocks,
  fingerprintContextBlocks,
  formatContextBlocks,
} from "../../src/stream/context-blocks.js";
import { defaultConfig } from "../../src/config.js";

const SYSTEM_PROMPT = [
  "You are Pi, a coding agent. Base instructions that must never be replayed.",
  "",
  "## Tool Guidelines",
  "- Use read to examine files instead of cat.",
  "",
  "<!-- senpi-memory:agent-1:begin -->",
  "<self>",
  "You are a coding agent with a persistent self.",
  "</self>",
  "<agreements>",
  "- [global] [agent] Keep questions short.",
  "</agreements>",
  "<memory>",
  "<human>",
  "- Prefers tldr answers.",
  "</human>",
  "</memory>",
  "<!-- senpi-memory:agent-1:end -->",
  "",
  "<available_skills>",
  "  <skill><name>bun</name></skill>",
  "</available_skills>",
].join("\n");

describe("standing context block extraction", () => {
  test("lifts the senpi memory region and skills without Pi's base prompt or tool docs", () => {
    const blocks = extractSystemContextBlocks(SYSTEM_PROMPT, defaultConfig().contextBlocks);
    expect(blocks.map((b) => b.name)).toEqual(["senpi-memory", "available_skills"]);

    const text = formatContextBlocks(blocks) ?? "";
    expect(text).toContain("persistent self");
    expect(text).toContain("Prefers tldr answers");
    expect(text).toContain("<skill><name>bun</name></skill>");
    expect(text).not.toContain("must never be replayed");
    expect(text).not.toContain("Tool Guidelines");
    expect(text).not.toContain("instead of cat");
  });

  test("drops blocks already contained in a wider one so memory is sent once", () => {
    const blocks = extractSystemContextBlocks(SYSTEM_PROMPT, ["self", "memory", "senpi-memory"]);
    expect(blocks.map((b) => b.name)).toEqual(["senpi-memory"]);
  });

  test("extracts plain tag blocks when no wrapper region exists", () => {
    const blocks = extractSystemContextBlocks("prefix\n<agreements>\n- one\n</agreements>\nsuffix", [
      "agreements",
      "memory",
    ]);
    expect(blocks).toEqual([{ name: "agreements", text: "- one" }]);
  });

  test("returns nothing for a missing, empty or disabled selection", () => {
    expect(extractSystemContextBlocks(SYSTEM_PROMPT, [])).toEqual([]);
    expect(extractSystemContextBlocks(undefined, ["self"])).toEqual([]);
    expect(extractSystemContextBlocks("no blocks here", ["self"])).toEqual([]);
    expect(extractSystemContextBlocks("<self>\n\n</self>", ["self"])).toEqual([]);
    expect(formatContextBlocks([])).toBeUndefined();
  });

  test("fingerprint changes only when the extracted content changes", () => {
    const a = extractSystemContextBlocks(SYSTEM_PROMPT, ["self"]);
    const sameContentDifferentPrompt = extractSystemContextBlocks(
      `Other base prompt entirely.\n<self>\nYou are a coding agent with a persistent self.\n</self>`,
      ["self"],
    );
    const changed = extractSystemContextBlocks("<self>\nRewritten persona.\n</self>", ["self"]);

    expect(fingerprintContextBlocks(a)).toBe(fingerprintContextBlocks(sameContentDifferentPrompt));
    expect(fingerprintContextBlocks(a)).not.toBe(fingerprintContextBlocks(changed));
    expect(fingerprintContextBlocks([])).toBe("");
  });
});
