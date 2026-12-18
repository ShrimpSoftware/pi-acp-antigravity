import { describe, expect, test } from "bun:test";
import type { Message, Tool } from "@earendil-works/pi-ai";
import { BoundedNdjsonReader, encodeNdjsonFrame } from "../../src/acp/bounded-stream.js";
import { buildAgyAcpArgs } from "../../src/acp/process.js";
import { BUSY_CEILING_MS, PromptWatchdog } from "../../src/acp/watchdog.js";
import { buildPiModelsFromAcpSession, resolveAcpThoughtLevel } from "../../src/catalog/models.js";
import {
  formatCompactQuotaStatus,
  formatDetailedQuotaReport,
  parseAgyUsageJson,
} from "../../src/catalog/quota.js";
import { defaultConfig } from "../../src/config.js";
import { redactSecrets, sanitizeOneLine, truncateUtf8 } from "../../src/diagnostics/redact.js";
import { classifyHybridTools } from "../../src/mcp/classifier.js";
import { formatValidationError, validateToolArgs } from "../../src/mcp/schema.js";
import {
  checkHistoryDivergence,
  fingerprintMessages,
  formatResponseId,
  parseResponseId,
} from "../../src/session/anchor.js";
import { evaluateStreamPolicy } from "../../src/session/policy.js";
import { QuotaRetryGuard } from "../../src/stream/retry-guard.js";
import { BridgeError, PROVIDER_ID, type SessionAnchor } from "../../src/types.js";

describe("BoundedNdjsonReader", () => {
  test("parses split chunks, CRLF, and ignores benign non-JSON banners", () => {
    const messages: unknown[] = [];
    const banners: string[] = [];
    const errors: Error[] = [];

    const reader = new BoundedNdjsonReader({
      maxFrameBytes: 1024,
      onMessage: (m) => messages.push(m),
      onNonJsonLine: (line) => banners.push(line),
      onError: (err) => errors.push(err),
    });

    reader.push(Buffer.from("Antigravity ACP server starting...\r\n", "utf8"));
    const frame = encodeNdjsonFrame({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    // Split frame across 3 chunks including multibyte boundary
    reader.push(frame.subarray(0, 10));
    reader.push(frame.subarray(10, 22));
    reader.push(frame.subarray(22));
    reader.flush();

    expect(errors).toHaveLength(0);
    expect(banners).toEqual(["Antigravity ACP server starting..."]);
    expect(messages).toEqual([{ jsonrpc: "2.0", id: 1, result: { ok: true } }]);
  });

  test("rejects frames exceeding maxFrameBytes with frame_too_large", () => {
    const errors: Error[] = [];
    const reader = new BoundedNdjsonReader({
      maxFrameBytes: 1024,
      onMessage: () => undefined,
      onError: (err) => errors.push(err),
    });

    reader.push(Buffer.from(`{"jsonrpc":"2.0","id":1,"result":"${"x".repeat(1200)}"}\n`, "utf8"));
    expect(errors).toHaveLength(1);
    expect((errors[0] as BridgeError).code).toBe("frame_too_large");
  });

  test("rejects invalid UTF-8 sequences fatally", () => {
    const errors: Error[] = [];
    const reader = new BoundedNdjsonReader({
      onMessage: () => undefined,
      onError: (err) => errors.push(err),
    });

    reader.push(Buffer.from([0x7b, 0xff, 0xfe, 0x0a]));
    expect(errors).toHaveLength(1);
    expect((errors[0] as BridgeError).code).toBe("protocol_error");
  });

  test("rejects malformed JSON objects cleanly", () => {
    const errors: Error[] = [];
    const reader = new BoundedNdjsonReader({
      onMessage: () => undefined,
      onError: (err) => errors.push(err),
    });

    reader.push(Buffer.from("{not-valid-json\n", "utf8"));
    expect(errors).toHaveLength(1);
    expect((errors[0] as BridgeError).code).toBe("protocol_error");
  });
});

describe("PromptWatchdog (deterministic fake timers)", () => {
  test("switches cleanly between short idle timeout and longer busy timeout", () => {
    let scheduledDelay: number | undefined;
    let scheduledCb: (() => void) | undefined;
    const timeouts: Array<{ busy: boolean; timeoutMs: number }> = [];

    const wd = new PromptWatchdog(
      1_000,
      10_000,
      (info) => timeouts.push(info),
      undefined,
      {
        setTimeout: (cb, ms) => {
          scheduledCb = cb;
          scheduledDelay = ms;
          return 1 as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => {
          scheduledCb = undefined;
          scheduledDelay = undefined;
        },
      },
    );

    wd.arm();
    expect(scheduledDelay).toBe(1_000);
    expect(wd.isBusy).toBe(false);

    // Active tool extends window to busy timeout
    wd.noteToolState("tc-1", "in_progress");
    expect(wd.isBusy).toBe(true);
    expect(scheduledDelay).toBe(10_000);

    // Hold keeps busy window alive even after tool completes
    const release = wd.hold();
    wd.noteToolState("tc-1", "completed");
    expect(wd.isBusy).toBe(true);
    expect(scheduledDelay).toBe(10_000);

    // Releasing hold returns to idle window
    release();
    expect(wd.isBusy).toBe(false);
    expect(scheduledDelay).toBe(1_000);

    // Triggering timer fires callback with exact state
    scheduledCb!();
    expect(timeouts).toEqual([{ busy: false, timeoutMs: 1_000 }]);
    wd.dispose();
  });

  test("busy silence only reports stalls until the 2h ceiling, and activity restarts the count", () => {
    let scheduledCb: (() => void) | undefined;
    const timeouts: Array<{ busy: boolean; timeoutMs: number }> = [];
    const stalls: number[] = [];

    const wd = new PromptWatchdog(
      1_000,
      10_000,
      (info) => timeouts.push(info),
      ({ silentMs }) => stalls.push(silentMs),
      {
        setTimeout: (cb) => {
          scheduledCb = cb;
          return 1 as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => {
          scheduledCb = undefined;
        },
      },
    );

    wd.noteToolState("tc-1", "in_progress");
    scheduledCb!();
    scheduledCb!();
    expect(stalls).toEqual([10_000, 20_000]);
    expect(timeouts).toEqual([]);

    wd.noteActivity();
    scheduledCb!();
    expect(stalls.at(-1)).toBe(10_000);

    while (timeouts.length === 0) scheduledCb!();
    expect(timeouts).toEqual([{ busy: true, timeoutMs: BUSY_CEILING_MS }]);
    expect(stalls.at(-1)).toBe(BUSY_CEILING_MS - 10_000);
    wd.dispose();
  });
});

describe("QuotaRetryGuard", () => {
  test("intercepts inline 429 / RESOURCE_EXHAUSTED retry spam while passing normal prose", () => {
    const guard = new QuotaRetryGuard();

    const r1 = guard.feed("Here is normal text about HTTP status codes.\n");
    expect(r1.detectedReason).toBeUndefined();
    expect(r1.safeText).toContain("normal text");

    const r2 = guard.feed("API error (attempt 1): RESOURCE_EXHAUSTED (code 429)\n");
    expect(r2.detectedReason).toBeDefined();
    expect(guard.isTripped).toBe(true);
    expect(r2.safeText).not.toContain("RESOURCE_EXHAUSTED");

    // Subsequent spam chunks are suppressed completely
    const r3 = guard.feed("API error (attempt 2): RESOURCE_EXHAUSTED (code 429)\n");
    expect(r3.safeText).toBe("");
  });

  test("detects stderr 429 retry loops", () => {
    const guard = new QuotaRetryGuard();
    expect(guard.inspectStderrLine("normal debug log")).toBeUndefined();
    expect(guard.inspectStderrLine("Retrying after 429 rate_limit_exceeded")).toBeDefined();
    expect(guard.isTripped).toBe(true);
  });
});

describe("Security & ToS invariants", () => {
  test("buildAgyAcpArgs strictly uses --process-per-session and never --agent or dangerous flags", () => {
    const args = buildAgyAcpArgs(defaultConfig());
    expect(args).toEqual(["acp", "--process-per-session"]);
    expect(args).not.toContain("--agent");
    expect(args).not.toContain("--dangerously-skip-permissions");
  });

  test("evaluateStreamPolicy blocks auxiliary and stateless calls", () => {
    expect(evaluateStreamPolicy({ streamKind: "auxiliary", sessionId: "s1" }).allowed).toBe(false);
    expect(evaluateStreamPolicy({ streamKind: "auxiliary", sessionId: "s1" }).error?.code).toBe(
      "auxiliary_not_supported",
    );
    expect(evaluateStreamPolicy({}).allowed).toBe(false);
    expect(evaluateStreamPolicy({ sessionId: "s1" }).allowed).toBe(true);
    expect(evaluateStreamPolicy({ streamKind: "main" }).allowed).toBe(true);
  });

  test("redactSecrets masks Bearer tokens, API keys, and JWTs", () => {
    const sample =
      "Authorization: Bearer abcdef1234567890 token=sk-ant-12345678901234567890 key=AIzaSyA123456789012345678901234567890";
    const redacted = redactSecrets(sample);
    expect(redacted).not.toContain("abcdef1234567890");
    expect(redacted).not.toContain("sk-ant-12345678901234567890");
    expect(redacted).not.toContain("AIzaSyA");
    expect(redacted).toContain("[REDACTED]");
  });

  test("truncateUtf8 and sanitizeOneLine keep strings bounded and control-char free", () => {
    expect(sanitizeOneLine("hello\x1b[31m\nworld\r\t!", 40)).toBe("hello world !");
    const trunc = truncateUtf8("😀".repeat(20), 20);
    expect(trunc.truncated).toBe(true);
    expect(Buffer.byteLength(trunc.text, "utf8")).toBeGreaterThan(20); // includes suffix
    expect(trunc.text).toContain("truncated");
  });
});

describe("Catalog, thinkingLevelMap, and quota parser", () => {
  test("builds deduplicated base Pi models with exact thinkingLevelMap and resolves xhigh fallback", () => {
    const models = buildPiModelsFromAcpSession({
      sessionId: "s1",
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
            { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          ],
        },
        {
          id: "thought_level",
          name: "Thinking Level",
          category: "thought_level",
          type: "select",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" },
          ],
        },
      ],
      models: {
        availableModels: [
          { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
          { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
          { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
          { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
          { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
          { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
          { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
          { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ],
      },
    });

    expect(models.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "claude-opus-5-5",
      "gemini-pro-orchestrator-neon",
    ]);
    expect(models.every((m) => m.provider === PROVIDER_ID)).toBe(true);

    const neon = models.find((m) => m.id === "gemini-4-neon")!;
    const opus = models.find((m) => m.id === "claude-opus-5-5")!;
    const orch = models.find((m) => m.id === "gemini-pro-orchestrator-neon")!;

    expect(resolveAcpThoughtLevel(neon, "xhigh")).toBe("xhigh");
    expect(resolveAcpThoughtLevel(opus, "xhigh")).toBe("high");
    expect(resolveAcpThoughtLevel(opus, "minimal")).toBe("low");
    expect(orch.reasoning).toBe(false);
    expect(resolveAcpThoughtLevel(orch, "high")).toBeUndefined();
  });

  test("parses agy usage --json and formats compact status + detailed report", () => {
    const now = Date.parse("2026-12-17T12:00:00Z");
    const snap = parseAgyUsageJson(
      {
        command: {
          data: {
            groups: [
              {
                name: "Gemini models",
                buckets: [
                  {
                    id: "gemini-5h",
                    name: "5-hour window",
                    window: "5h",
                    remaining_fraction: 0.85,
                    reset_time: "2026-12-17T14:30:00Z",
                  },
                  {
                    id: "gemini-weekly",
                    name: "Weekly",
                    window: "weekly",
                    remaining_fraction: 0.62,
                    reset_time: "2026-12-20T12:00:00Z",
                  },
                ],
              },
              {
                name: "Claude & GPT models",
                buckets: [
                  {
                    id: "3p-5h",
                    name: "5-hour window",
                    window: "5h",
                    remaining_fraction: 0.4,
                  },
                ],
              },
            ],
          },
        },
      },
      now,
    );

    expect(formatCompactQuotaStatus(snap, "gemini-4-neon")).toBe("AGY 5h:85% wk:62%");
    expect(formatCompactQuotaStatus(snap, "claude-opus-5-5")).toBe("AGY 5h:40%");

    const report = formatDetailedQuotaReport(snap, now);
    expect(report).toContain("Gemini models");
    expect(report).toContain("85%");
    expect(report).toContain("resets in 2h30m");
    expect(report).toContain("resets in 3d");
  });
});

describe("Hybrid MCP classifier & schema validator", () => {
  test("excludes Pi coding built-ins and agy_* mirrors while bridging extension tools", () => {
    const mkTool = (name: string): Tool => ({
      name,
      description: `Tool ${name}`,
      parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } as any,
    });

    const classified = classifyHybridTools([
      mkTool("read"),
      mkTool("edit"),
      mkTool("write"),
      mkTool("bash"),
      mkTool("grep"),
      mkTool("agy_read"),
      mkTool("agy_bash"),
      mkTool("todo"),
      mkTool("memory"),
      mkTool("linear_issue"),
    ]);

    expect(classified.bridged.map((t) => t.piName)).toEqual(["todo", "memory", "linear_issue"]);
    expect(classified.bridged.map((t) => t.mcpName)).toEqual([
      "pi_todo",
      "pi_memory",
      "pi_linear_issue",
    ]);
    expect(classified.excludedNative).toContain("read");
    expect(classified.excludedNative).toContain("bash");
    expect(classified.excludedNative).not.toContain("todo");
    expect(classified.fingerprint).toHaveLength(16);
  });

  test("pi mode bridges Pi's own coding tools and marks them preferred without dropping native ones", () => {
    const mkTool = (name: string): Tool => ({
      name,
      description: `Tool ${name}`,
      parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } as any,
    });

    const classified = classifyHybridTools(
      [mkTool("read"), mkTool("bash"), mkTool("task"), mkTool("agy_read"), mkTool("todo")],
      { mode: "pi" },
    );

    expect(classified.bridged.map((t) => t.piName)).toEqual(["read", "bash", "task", "todo"]);
    expect(classified.excludedNative).toEqual([]);

    const byName = new Map(classified.bridged.map((t) => [t.piName, t.description]));
    expect(byName.get("read")).toStartWith("Tool read\n\n");
    expect(byName.get("read")).toContain("Preferred in this workspace");
    expect(byName.get("bash")).toContain("pre-detached after 165s");
    expect(byName.get("task")).toContain("built-in subagent");
    expect(byName.get("todo")).toBe("Tool todo");
  });

  test("pi mode still honors explicit exclusions and allowlists", () => {
    const mkTool = (name: string): Tool => ({
      name,
      description: `Tool ${name}`,
      parameters: { type: "object", properties: {}, required: [] } as any,
    });
    const tools = [mkTool("read"), mkTool("bash"), mkTool("todo")];

    const excluded = classifyHybridTools(tools, { mode: "pi", extraExclude: ["bash"] });
    expect(excluded.bridged.map((t) => t.piName)).toEqual(["read", "todo"]);
    expect(excluded.excludedNative).toEqual(["bash"]);

    const allowlisted = classifyHybridTools(tools, { mode: "pi", includeOnly: ["bash"] });
    expect(allowlisted.bridged.map((t) => t.piName)).toEqual(["bash"]);
  });

  test("validates tool arguments at MCP boundary and returns concise self-healing guidance", () => {
    const schema = {
      type: "object",
      properties: {
        op: { type: "string", enum: ["init", "done", "view"] },
        count: { type: "integer", minimum: 1 },
      },
      required: ["op"],
      additionalProperties: false,
    };

    expect(validateToolArgs(schema, { op: "done", count: 2 })).toEqual([]);

    const issues = validateToolArgs(schema, { op: "invalid", count: 0, extra: true });
    expect(issues.length).toBeGreaterThanOrEqual(3);
    const formatted = formatValidationError("pi_todo", schema, issues);
    expect(formatted).toContain("Invalid arguments for pi_todo");
    expect(formatted).toContain("Expected: {");
  });
});

describe("Anchor responseId & history divergence detection", () => {
  test("round-trips responseId and catches rewound/edited history", () => {
    const rid = formatResponseId("sess-abc-123", 2, 3);
    expect(rid).toBe("agy:sess-abc-123/2.3");
    expect(parseResponseId(rid)).toEqual({ acpSessionId: "sess-abc-123", turn: 2, slice: 3 });
    expect(parseResponseId("other:123")).toBeUndefined();

    const user1: Message = { role: "user", content: "hello", timestamp: 1 };
    const asst1 = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "hi" }],
      api: "antigravity-bridge",
      provider: PROVIDER_ID,
      model: "gemini-4-neon",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop" as const,
      responseId: formatResponseId("sess-1", 1, 1),
      timestamp: 2,
    };
    const user2: Message = { role: "user", content: "follow up", timestamp: 3 };

    const anchor: SessionAnchor = {
      version: 2,
      acpSessionId: "sess-1",
      cwd: "/tmp",
      modelId: "gemini-4-neon",
      mode: "default",
      turnCount: 1,
      lastMessageFingerprint: fingerprintMessages([user1, asst1]),
      mcpFingerprint: "abc",
      updatedAt: 2,
    };

    // Normal continuation with new user2 message passes
    expect(checkHistoryDivergence([user1, asst1, user2], anchor)).toEqual({ status: "ok" });

    // Edited earlier user message is caught as diverged
    const editedUser1: Message = { role: "user", content: "rewritten!", timestamp: 1 };
    expect(checkHistoryDivergence([editedUser1, asst1, user2], anchor).status).toBe("diverged");

    // Different ACP session ID in responseId is caught as diverged
    const otherAsst = { ...asst1, responseId: formatResponseId("sess-other", 1, 1) };
    expect(checkHistoryDivergence([user1, otherAsst, user2], anchor).status).toBe("diverged");

    // Rewind to an earlier slice on the same ACP session is caught via lastResponseId
    const anchorWithRid: SessionAnchor = {
      ...anchor,
      lastResponseId: formatResponseId("sess-1", 1, 2),
    };
    expect(checkHistoryDivergence([user1, asst1, user2], anchorWithRid).status).toBe("diverged");

    // Post-/fork continuation allows the previous ACP session ID on the first turn after fork
    const forkedAnchor: SessionAnchor = {
      ...anchor,
      acpSessionId: "sess-forked",
      forkedFromSessionId: "sess-1",
      lastResponseId: asst1.responseId,
    };
    expect(checkHistoryDivergence([user1, asst1, user2], forkedAnchor)).toEqual({ status: "ok" });
  });

  test("accepts a shorter prefix after Pi compaction only while the anchored response is intact", () => {
    const usage = {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const assistant = (slice: number, timestamp: number) => ({
      role: "assistant" as const,
      content: [{ type: "text" as const, text: `reply ${slice}` }],
      api: "antigravity-bridge",
      provider: PROVIDER_ID,
      model: "gemini-4-neon",
      usage,
      stopReason: "stop" as const,
      responseId: formatResponseId("sess-1", 1, slice),
      timestamp,
    });
    const user1: Message = { role: "user", content: "first", timestamp: 1 };
    const asst1 = assistant(1, 2);
    const user2: Message = { role: "user", content: "second", timestamp: 3 };
    const asst2 = assistant(2, 4);
    const user3: Message = { role: "user", content: "third", timestamp: 5 };
    const anchor: SessionAnchor = {
      version: 2,
      acpSessionId: "sess-1",
      cwd: "/tmp",
      modelId: "gemini-4-neon",
      mode: "default",
      turnCount: 2,
      lastResponseId: asst2.responseId,
      lastMessageFingerprint: fingerprintMessages([user1, asst1, user2, asst2]),
      mcpFingerprint: "abc",
      updatedAt: 4,
    };
    const summary: Message = { role: "user", content: "Summary of earlier turns", timestamp: 3 };

    expect(checkHistoryDivergence([summary, asst2, user3], anchor)).toEqual({ status: "ok" });

    const editedUser2: Message = { role: "user", content: "rewritten", timestamp: 3 };
    const edited = checkHistoryDivergence([user1, asst1, editedUser2, asst2, user3], anchor);
    if (edited.status !== "diverged") throw new Error("expected an edited prefix to diverge");
    expect(edited.detail.check).toBe("prefix-fingerprint");
    expect(edited.detail.computedFingerprint).toMatch(/^4:/);
    expect(edited.detail.messageCount).toBe(5);
    expect(edited.detail.messages.map((m) => `${m.role}:${m.counted}`)).toEqual([
      "user:true",
      "assistant:true",
      "user:true",
      "assistant:true",
      "user:true",
    ]);
    expect(JSON.stringify(edited.detail)).not.toContain("rewritten");

    const missing = checkHistoryDivergence([summary, asst1, user3], anchor);
    if (missing.status !== "diverged") throw new Error("expected a missing anchored response to diverge");
    expect(missing.detail.check).toBe("anchor-missing");
  });

  test("ignores ephemeral omo-senpi context wrappers, transient loop-guard reminders, and pruned toolResults", () => {
    const wrappedUser1: Message = {
      role: "user",
      content:
        "<omo-senpi-task>\nBackground task results...\n</omo-senpi-task>" +
        "<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>" +
        "are interrupt and steer implemented?" +
        "<system-reminder>\nThis is the first request of the session.\n</system-reminder>",
      timestamp: 1,
    };
    const asstToolSlice = {
      role: "assistant" as const,
      content: [{ type: "toolCall" as const, id: "tc-1", name: "agy_read", arguments: {} }],
      api: "antigravity-bridge",
      provider: PROVIDER_ID,
      model: "gemini-4-neon",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse" as const,
      responseId: formatResponseId("sess-1", 1, 1),
      timestamp: 2,
    };
    const toolRes: Message = {
      role: "toolResult",
      toolCallId: "tc-1",
      toolName: "agy_read",
      content: [{ type: "text", text: "file contents" }],
      isError: false,
      timestamp: 3,
    };
    const loopGuardSteer: Message = {
      role: "user",
      content:
        "<system-reminder> LOOP GUARD - NEAR-IDENTICAL TOOL CALLS: your last 5 calls to agy_read </system-reminder>",
      timestamp: 4,
    };
    const asstFinal = {
      ...asstToolSlice,
      content: [{ type: "text" as const, text: "Yes — both interrupt and steer are implemented." }],
      stopReason: "stop" as const,
      responseId: formatResponseId("sess-1", 2, 1),
      timestamp: 5,
    };

    const committedAnchor: SessionAnchor = {
      version: 2,
      acpSessionId: "sess-1",
      cwd: "/repo",
      modelId: "gemini-4-neon",
      mode: "default",
      turnCount: 2,
      lastResponseId: asstFinal.responseId,
      lastMessageFingerprint: fingerprintMessages([
        wrappedUser1,
        asstToolSlice,
        toolRes,
        loopGuardSteer,
        asstFinal,
      ]),
      mcpFingerprint: "abc",
      updatedAt: 5,
    };

    // Next turn: omo-senpi strips Turn 1's ephemeral XML wrappers, drops the transient loop-guard
    // reminder, and prunes the old toolResult. Must NOT false-positive as diverged!
    const cleanUser1: Message = {
      role: "user",
      content: "are interrupt and steer implemented?",
      timestamp: 1,
    };
    const user2: Message = { role: "user", content: "ill test it now then!!", timestamp: 6 };

    expect(
      checkHistoryDivergence([cleanUser1, asstToolSlice, asstFinal, user2], committedAnchor),
    ).toEqual({ status: "ok" });
  });

  test("tolerates trailing failed/aborted turns while still catching edits to the committed prefix", () => {
    const mkAsst = (responseId: string, stopReason: "stop" | "aborted", text: string) => ({
      role: "assistant" as const,
      content: [{ type: "text" as const, text }],
      api: "antigravity-bridge",
      provider: PROVIDER_ID,
      model: "gemini-4-neon",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      responseId,
      timestamp: 0,
    });
    const user1: Message = { role: "user", content: "task one", timestamp: 1 };
    const asst1 = mkAsst(formatResponseId("sess-1", 1, 1), "stop", "done one");
    const user2: Message = { role: "user", content: "task two", timestamp: 3 };
    // Turn 2 aborted mid-stream: never anchored, but Pi keeps it in history.
    const abortedAsst2 = mkAsst(formatResponseId("sess-1", 2, 1), "aborted", "partial");
    const user3: Message = { role: "user", content: "are you still there?", timestamp: 5 };

    const anchor: SessionAnchor = {
      version: 2,
      acpSessionId: "sess-1",
      cwd: "/repo",
      modelId: "gemini-4-neon",
      mode: "default",
      turnCount: 1,
      lastResponseId: asst1.responseId,
      lastMessageFingerprint: fingerprintMessages([user1, asst1]),
      mcpFingerprint: "abc",
      updatedAt: 2,
    };

    // Unanchored failed turn trailing the committed slice must NOT false-positive.
    expect(
      checkHistoryDivergence([user1, asst1, user2, abortedAsst2, user3], anchor),
    ).toEqual({ status: "ok" });

    // Editing the committed prefix is still caught with the trailing failed turn present.
    const editedUser1: Message = { role: "user", content: "tampered", timestamp: 1 };
    expect(
      checkHistoryDivergence([editedUser1, asst1, user2, abortedAsst2, user3], anchor).status,
    ).toBe("diverged");

    // Rewind that drops the committed slice entirely is caught.
    expect(checkHistoryDivergence([user1, user2], anchor).status).toBe("diverged");
    expect(checkHistoryDivergence([user1], anchor).status).toBe("diverged");
  });

  test("legacy v1 anchors (pre-0.1.4 fingerprint) are accepted once but stay session-checked", () => {
    const user1: Message = { role: "user", content: "hello", timestamp: 1 };
    const asst1 = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "hi" }],
      api: "antigravity-bridge",
      provider: PROVIDER_ID,
      model: "gemini-4-neon",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop" as const,
      responseId: formatResponseId("sess-1", 1, 1),
      timestamp: 2,
    };
    const toolRes: Message = {
      role: "toolResult",
      toolCallId: "tc-1",
      toolName: "agy_read",
      content: [{ type: "text", text: "file contents" }],
      isError: false,
      timestamp: 3,
    };
    const user2: Message = { role: "user", content: "follow up", timestamp: 4 };

    // Written by 0.1.3: the old algorithm hashed toolResults and raw wrappers,
    // so this fingerprint can never match the normalized v2 computation.
    const legacyAnchor: SessionAnchor = {
      version: 1,
      acpSessionId: "sess-1",
      cwd: "/tmp",
      modelId: "gemini-4-neon",
      mode: "default",
      turnCount: 1,
      lastMessageFingerprint: "4:deadbeefcafebabe",
      mcpFingerprint: "abc",
      updatedAt: 2,
    };

    // Upgrade path: accepted once so the next commit can write a v2 anchor.
    expect(checkHistoryDivergence([user1, asst1, toolRes, user2], legacyAnchor)).toEqual({
      status: "ok",
    });

    // Cross-branch detection still applies to legacy anchors.
    const otherAsst = { ...asst1, responseId: formatResponseId("sess-other", 1, 1) };
    expect(
      checkHistoryDivergence([user1, otherAsst, toolRes, user2], legacyAnchor).status,
    ).toBe("diverged");
  });
});
