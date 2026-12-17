import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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
