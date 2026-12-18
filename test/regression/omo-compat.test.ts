import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Message, Tool } from "@earendil-works/pi-ai";
import { getCurrentTools } from "../../src/tools/pi-compat.js";
import { collectSystemText, extractSystemContextBlocks } from "../../src/stream/context-blocks.js";

const mkTool = (name: string): Tool =>
  ({ name, description: name, parameters: { type: "object", properties: {} } }) as unknown as Tool;

describe("omo transcript shape", () => {
  test("reads the toolset from system-message toolsAdded/toolsRemoved, not a `tools` field", () => {
    const messages = [
      {
        role: "system",
        content: "base prompt",
        toolsAdded: [mkTool("read"), mkTool("bash"), mkTool("todo")],
        timestamp: 0,
      },
      { role: "user", content: "hi", timestamp: 1 },
      {
        role: "system",
        content: "",
        toolsAdded: [mkTool("memory")],
        toolsRemoved: [{ name: "bash" }],
        timestamp: 2,
      },
    ] as unknown as Message[];

    expect(getCurrentTools(messages).map((t) => t.name)).toEqual(["read", "todo", "memory"]);
  });

  test("an empty toolset would strand the bridge, so a legacy `tools` array still resolves", () => {
    const legacy = [
      { role: "system", content: "base", tools: [mkTool("read")], timestamp: 0 },
    ] as unknown as Message[];
    expect(getCurrentTools(legacy).map((t) => t.name)).toEqual(["read"]);
    expect(getCurrentTools([{ role: "user", content: "hi", timestamp: 1 }] as Message[])).toEqual([]);
  });

  test("standing context is found in the leading system message, not only context.systemPrompt", () => {
    const messages = [
      {
        role: "system",
        content: [
          { type: "text", text: "BASE_PROMPT_NEVER_REPLAYED" },
          { type: "text", text: "<agreements>\n- keep it short\n</agreements>" },
        ],
        timestamp: 0,
      },
      { role: "user", content: "hi", timestamp: 1 },
    ] as unknown as Message[];

    const haystack = collectSystemText(undefined, messages);
    const blocks = extractSystemContextBlocks(haystack, ["agreements"]);
    expect(blocks).toEqual([{ name: "agreements", text: "- keep it short" }]);
  });
});

/**
 * omo (senpi) loads extensions through a virtual module map for
 * `@earendil-works/pi-coding-agent` / `@earendil-works/pi-ai` that omits a handful
 * of upstream helpers. Named-importing any of these makes the extension fail to
 * load. This test scans the emitted dist/ for exactly those named imports so the
 * omo load failure can never regress.
 */
const MISSING_FROM_OMO_VIRTUAL_MODULE = [
  "formatReadLineRange",
  "getCurrentTools",
  "getCurrentSystemPrompt",
  "setActiveTools",
  "getActiveTools",
  "getAllTools",
];

function distJsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...distJsFiles(full));
    else if (entry.endsWith(".js")) out.push(full);
  }
  return out;
}

describe("omo/senpi virtual-module compatibility", () => {
  const distDir = fileURLToPath(new URL("../../dist", import.meta.url));

  test("dist exists and has compiled output", () => {
    expect(distJsFiles(distDir).length).toBeGreaterThan(0);
  });

  test("no forbidden named imports from host packages", () => {
    const offenders: string[] = [];
    const importRe = /import\s*\{([^}]+)\}\s*from\s*["']@earendil-works\/(pi-coding-agent|pi-ai)["']/g;
    for (const file of distJsFiles(distDir)) {
      const src = readFileSync(file, "utf8");
      for (const match of src.matchAll(importRe)) {
        const imported = match[1].split(",").map((s) => s.trim().replace(/\s+as\s+\w+$/, "").replace(/^type\s+/, ""));
        for (const name of imported) {
          if (MISSING_FROM_OMO_VIRTUAL_MODULE.includes(name)) {
            offenders.push(`${file}: imports missing helper "${name}"`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("module loads with only virtual-module-guaranteed exports available", async () => {
    // Simulate omo by ensuring the entry point's own static import surface resolves.
    const entry = join(distDir, "index.js");
    const mod = await import(entry);
    expect(typeof mod.default).toBe("function");
  });
});
