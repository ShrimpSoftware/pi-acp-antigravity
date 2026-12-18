import { describe, expect, test } from "bun:test";
import type { Tool } from "@earendil-works/pi-ai";
import { sanitizeOneLine, sanitizeText } from "../../src/diagnostics/redact.js";
import { MirrorRegistry } from "../../src/tools/mirror-registry.js";
import { TasksWidgetController } from "../../src/tools/tasks-widget.js";
import { classifyHybridTools } from "../../src/mcp/classifier.js";
import type { AcpToolCallUpdate } from "../../src/acp/protocol.js";

const mkTool = (name: string): Tool =>
  ({ name, description: name, parameters: { type: "object", properties: {} } }) as unknown as Tool;

describe("untrusted frame shapes never throw", () => {
  test("sanitizers accept the non-string values an agent frame can carry", () => {
    expect(sanitizeOneLine({ line: 3 } as unknown as string, 300)).toBe('{"line":3}');
    expect(sanitizeOneLine(undefined as unknown as string, 100)).toBe("");
    expect(sanitizeOneLine(42 as unknown as string)).toBe("42");
    expect(sanitizeText(null)).toBe("");
  });

  test("a tool_call update with wrong-typed status, title and locations still records", () => {
    const registry = new MirrorRegistry(20_480);
    const update = {
      sessionUpdate: "tool_call",
      toolCallId: "acp-1",
      title: 7,
      kind: 9,
      status: 123,
      locations: [{ line: 3 }],
    } as unknown as AcpToolCallUpdate;

    const { record } = registry.upsertFromAcp(update, () => "pi-1");
    expect(record.status).toBe("pending");
    expect(record.acpToolCallId).toBe("acp-1");
    expect(record.toolName).toBe("agy_tool");
  });
});

describe("redaction stays linear", () => {
  test("a hostile run of JWT prefixes does not blow up the scan, and real JWTs still redact", () => {
    const hostile = "-eyJ".repeat(32_768);
    const started = performance.now();
    sanitizeText(hostile);
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(250);

    const real = `token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk`;
    expect(sanitizeText(real)).toContain("[REDACTED_JWT]");
  });

  test("maxChars bounds the input, not just the result", () => {
    const huge = "a".repeat(1_000_000);
    expect(sanitizeText(huge, 100).length).toBe(100);
  });
});

describe("tool allow/deny precedence", () => {
  test("an allowlist never re-admits an explicitly excluded tool", () => {
    const classified = classifyHybridTools([mkTool("linear_issue"), mkTool("todo")], {
      mode: "pi",
      extraExclude: ["linear_issue"],
      includeOnly: ["linear_issue", "todo"],
    });

    expect(classified.bridged.map((t) => t.piName)).toEqual(["todo"]);
    expect(classified.excludedNative).toContain("linear_issue");
  });
});

describe("idle reaper", () => {
  test("open background tasks settle with the turn instead of blocking releases forever", () => {
    const widget = new TasksWidgetController();
    widget.upsertTask({ id: "t1", title: "Subagent", kind: "subagent", status: "in_progress" });
    widget.upsertTask({ id: "t2", title: "Done", kind: "subagent", status: "completed" });
    expect(widget.hasActiveBackgroundWork()).toBe(true);

    widget.settleOpenTasks("failed");
    expect(widget.hasActiveBackgroundWork()).toBe(false);
  });
});
