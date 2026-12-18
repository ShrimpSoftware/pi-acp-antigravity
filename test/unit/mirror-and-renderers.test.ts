import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  ALL_MIRROR_TOOL_NAMES,
  classifyMirrorToolName,
  extractMirrorArgs,
  extractMirrorContent,
  isInternalBridgeToolCall,
} from "../../src/tools/mirror-normalize.js";
import { MirrorRegistry } from "../../src/tools/mirror-registry.js";
import { syncMirrorToolActivation } from "../../src/tools/mirror-tools.js";
import {
  resolveElicitationRequest,
  resolvePermissionRequest,
} from "../../src/tools/permissions.js";

describe("Mirror normalization & internal bridge suppression", () => {
  test("suppresses pi-bridge MCP calls and internal pi-bridge schema reads", () => {
    expect(
      isInternalBridgeToolCall({
        toolCallId: "tc-1",
        title: "Call MCP tool pi_todo",
        rawInput: { ServerName: "pi-bridge", ToolName: "pi_todo" },
      }),
    ).toBe(true);

    expect(
      isInternalBridgeToolCall({
        toolCallId: "tc-2",
        title: "View file pi_todo.json",
        rawInput: {
          AbsolutePath:
            "/home/user/.pi/agent/antigravity/brain/abc/mcp/pi-bridge/pi_todo.json",
        },
      }),
    ).toBe(true);

    expect(
      isInternalBridgeToolCall({
        toolCallId: "tc-3",
        title: "mcp_pi-bridge_pi_memory",
      }),
    ).toBe(true);

    // Normal user files & third-party MCP tools must NOT be suppressed
    expect(
      isInternalBridgeToolCall({
        toolCallId: "tc-4",
        title: "View file src/index.ts",
        rawInput: { AbsolutePath: "/repo/src/index.ts" },
      }),
    ).toBe(false);

    expect(
      isInternalBridgeToolCall({
        toolCallId: "tc-5",
        title: "Call MCP tool",
        rawInput: { ServerName: "linear", ToolName: "get_issue" },
      }),
    ).toBe(false);
  });

  test("classifies native Antigravity tools into typed mirror tools accurately", () => {
    expect(
      classifyMirrorToolName({
        toolCallId: "1",
        kind: "read",
        title: "View file",
        rawInput: { AbsolutePath: "/repo/a.ts", StartLine: 1, EndLine: 50 },
      }),
    ).toBe("agy_read");

    expect(
      classifyMirrorToolName({
        toolCallId: "2",
        kind: "edit",
        title: "Replace file content",
        rawInput: { TargetFile: "/repo/a.ts", ReplacementContent: "const x = 2;" },
      }),
    ).toBe("agy_edit");

    expect(
      classifyMirrorToolName({
        toolCallId: "3",
        kind: "edit",
        title: "Write file",
        rawInput: { TargetFile: "/repo/b.ts", CodeContent: "export {};", Overwrite: true },
      }),
    ).toBe("agy_write");

    expect(
      classifyMirrorToolName({
        toolCallId: "4",
        kind: "execute",
        title: "Run command",
        rawInput: { CommandLine: "bun test" },
      }),
    ).toBe("agy_bash");

    expect(
      classifyMirrorToolName({
        toolCallId: "5",
        kind: "search",
        title: "Grep search",
        rawInput: { Query: "TurnCoordinator" },
      }),
    ).toBe("agy_search");

    expect(
      classifyMirrorToolName({
        toolCallId: "6",
        title: "Invoke subagent",
        rawInput: { TypeName: "research", Prompt: "audit files" },
      }),
    ).toBe("agy_subagent");

    expect(
      classifyMirrorToolName({
        toolCallId: "7",
        title: "Call MCP tool",
        rawInput: { ServerName: "github", ToolName: "list_prs" },
      }),
    ).toBe("agy_mcp");
  });

  test("extracts rich args and generates real unified diffs for edit/write cards", () => {
    const payload = {
      toolCallId: "tc-edit-1",
      kind: "edit",
      title: "Edit src/app.ts",
      rawInput: {
        TargetFile: "/repo/src/app.ts",
        StartLine: 10,
        EndLine: 12,
        ReplacementContent: "const x = 42;",
      },
      content: [
        {
          type: "diff" as const,
          path: "/repo/src/app.ts",
          oldText: "const a = 1;\nconst x = 10;\nconst b = 2;\n",
          newText: "const a = 1;\nconst x = 42;\nconst b = 2;\n",
        },
      ],
    };

    const args = extractMirrorArgs("agy_edit", payload);
    expect(args.path).toBe("/repo/src/app.ts");
    expect(args.startLine).toBe(10);
    expect(args.endLine).toBe(12);

    const extracted = extractMirrorContent(payload, 32 * 1024);
    expect(extracted.diff).toBeDefined();
    expect(extracted.diff).toContain("-2");
    expect(extracted.diff).toContain("+2");
    expect(extracted.firstChangedLine).toBe(2);
    expect(extracted.diffPath).toBe("/repo/src/app.ts");
  });
});

describe("MirrorRegistry lifecycle", () => {
  test("streams incremental onUpdate chunks and resolves cleanly on completion", async () => {
    const registry = new MirrorRegistry(64 * 1024);
    const { isNew, record } = registry.upsertFromAcp(
      {
        toolCallId: "acp-1",
        kind: "execute",
        title: "Run command",
        status: "in_progress",
        rawInput: { CommandLine: "echo hi" },
      },
      () => "pi-tc-1",
    );
    expect(isNew).toBe(true);

    const updates: string[] = [];
    const execPromise = registry.awaitExecution(
      record.piToolCallId,
      "acp-1",
      undefined,
      (partial) => {
        const text = partial.content[0]?.type === "text" ? partial.content[0].text : "";
        updates.push(text);
      },
    );

    registry.upsertFromAcp(
      {
        toolCallId: "acp-1",
        status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: "line 1" } }],
      },
      () => "unused",
    );

    registry.upsertFromAcp(
      {
        toolCallId: "acp-1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "line 1\nline 2" } }],
      },
      () => "unused",
    );

    const result = await execPromise;
    expect(updates).toContain("line 1");
    expect(result.content[0]).toEqual({ type: "text", text: "line 1\nline 2" });
    expect(result.details.status).toBe("completed");
    expect(result.details.isError).toBe(false);
  });

  test("handles early-finish race (ACP completes before Pi invokes execute)", async () => {
    const registry = new MirrorRegistry(64 * 1024);
    const { record } = registry.upsertFromAcp(
      {
        toolCallId: "acp-fast",
        kind: "read",
        title: "View file",
        status: "completed",
        rawInput: { AbsolutePath: "/repo/fast.ts" },
        content: [{ type: "content", content: { type: "text", text: "fast content" } }],
      },
      () => "pi-tc-fast",
    );

    const result = await registry.awaitExecution(record.piToolCallId, "acp-fast");
    expect(result.details.status).toBe("completed");
    expect(result.content[0]).toEqual({ type: "text", text: "fast content" });
  });

  test("settleAllOpen resolves hanging tools cleanly on abort", async () => {
    const registry = new MirrorRegistry(64 * 1024);
    const { record } = registry.upsertFromAcp(
      {
        toolCallId: "acp-hang",
        kind: "execute",
        title: "Long command",
        status: "in_progress",
      },
      () => "pi-tc-hang",
    );

    const execPromise = registry.awaitExecution(record.piToolCallId, "acp-hang");
    registry.settleAllOpen("failed", "Aborted by user");
    const result = await execPromise;
    expect(result.details.status).toBe("failed");
    expect(result.details.isError).toBe(true);
    expect(result.content[0]).toEqual({ type: "text", text: "Aborted by user" });
  });
});

describe("Provider-scoped mirror tool activation", () => {
  test("activates all mirror tools only on Antigravity and strips cleanly on switch", () => {
    let activeTools = ["read", "edit", "todo", "memory"];
    const piStub = {
      getActiveTools: () => [...activeTools],
      setActiveTools: (next: string[]) => {
        activeTools = [...next];
      },
    };

    syncMirrorToolActivation(piStub, true);
    expect(activeTools.slice(0, 4)).toEqual(["read", "edit", "todo", "memory"]);
    for (const mirror of ALL_MIRROR_TOOL_NAMES) {
      expect(activeTools).toContain(mirror);
    }

    // Switching to another provider removes ALL mirror tools and preserves user tools
    syncMirrorToolActivation(piStub, false);
    expect(activeTools).toEqual(["read", "edit", "todo", "memory"]);
  });
});

describe("Permissions & elicitation (headless RPC fail-closed + TUI interactive)", () => {
  const samplePermission = {
    sessionId: "s1",
    toolCall: {
      toolCallId: "tc-p1",
      kind: "execute",
      title: "Run rm -rf /tmp/test",
      rawInput: { CommandLine: "rm -rf /tmp/test" },
    },
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" as const },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" as const },
    ],
  };

  test("fails closed in headless mode by default", async () => {
    const headlessCtx = { hasUI: false } as unknown as ExtensionContext;
    const res = await resolvePermissionRequest(samplePermission, headlessCtx, "fail-closed");
    expect(res.outcome).toEqual({ outcome: "cancelled" });
  });

  test("allows read-only kinds in headless allow-safe policy, still denies execute", async () => {
    const headlessCtx = { hasUI: false } as unknown as ExtensionContext;
    const deniedExec = await resolvePermissionRequest(samplePermission, headlessCtx, "allow-safe");
    expect(deniedExec.outcome).toEqual({ outcome: "cancelled" });

    const allowedRead = await resolvePermissionRequest(
      { ...samplePermission, toolCall: { ...samplePermission.toolCall, kind: "read" } },
      headlessCtx,
      "allow-safe",
    );
    expect(allowedRead.outcome).toEqual({ outcome: "selected", optionId: "allow_once" });
  });

  test("routes interactive TUI permission and elicitation through ctx.ui", async () => {
    const tuiCtx = {
      hasUI: true,
      ui: {
        select: async (_title: string, items: string[]) => items[0],
        confirm: async () => true,
        input: async () => "my-answer",
      },
    } as unknown as ExtensionContext;

    const permRes = await resolvePermissionRequest(samplePermission, tuiCtx, "fail-closed");
    expect(permRes.outcome).toEqual({ outcome: "selected", optionId: "allow_once" });

    const elicitRes = await resolveElicitationRequest(
      {
        sessionId: "s1",
        mode: "form",
        message: "Configure target",
        requestedSchema: {
          type: "object",
          properties: {
            env: { type: "string", enum: ["staging", "prod"] },
            confirm: { type: "boolean", title: "Proceed?" },
            tag: { type: "string", title: "Release tag" },
          },
          required: ["env", "tag"],
        },
      },
      tuiCtx,
    );
    expect(elicitRes).toEqual({
      action: "accept",
      content: { env: "staging", confirm: true, tag: "my-answer" },
    });

    // Headless elicitation fails closed
    const headlessElicit = await resolveElicitationRequest(
      { sessionId: "s1", mode: "form", message: "Question?" },
      { hasUI: false } as unknown as ExtensionContext,
    );
    expect(headlessElicit).toEqual({ action: "cancel" });
  });

  test("enforces .pi/permission-mode.json denyRead and denyWrite before auto-approving or prompting", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "agy-perm-"));
    try {
      mkdirSync(path.join(tmpDir, ".pi"), { recursive: true });
      writeFileSync(
        path.join(tmpDir, ".pi", "permission-mode.json"),
        JSON.stringify({
          mode: "safe-build",
          denyRead: ["secrets", ".env"],
          denyWrite: ["dist/**"],
        }),
      );

      let selectCalled = false;
      const tuiCtx = {
        hasUI: true,
        cwd: tmpDir,
        ui: {
          notify: () => undefined,
          select: async (_title: string, items: string[]) => {
            selectCalled = true;
            return items[0];
          },
        },
      } as unknown as ExtensionContext;

      const deniedRead = await resolvePermissionRequest(
        {
          sessionId: "s1",
          toolCall: {
            toolCallId: "tc-r1",
            kind: "read",
            title: "Read secret",
            rawInput: { TargetFile: path.join(tmpDir, "secrets", "api.key") },
          },
          options: samplePermission.options,
        },
        tuiCtx,
        "allow-safe",
      );
      expect(deniedRead.outcome).toEqual({ outcome: "selected", optionId: "reject_once" });
      expect(selectCalled).toBe(false);

      const deniedWrite = await resolvePermissionRequest(
        {
          sessionId: "s1",
          toolCall: {
            toolCallId: "tc-w1",
            kind: "edit",
            title: "Edit dist",
            rawInput: { TargetFile: "dist/index.js" },
          },
          options: samplePermission.options,
        },
        tuiCtx,
        "fail-closed",
      );
      expect(deniedWrite.outcome).toEqual({ outcome: "selected", optionId: "reject_once" });
      expect(selectCalled).toBe(false);

      const deniedCat = await resolvePermissionRequest(
        {
          sessionId: "s1",
          toolCall: {
            toolCallId: "tc-e1",
            kind: "execute",
            title: "cat .env",
            rawInput: { CommandLine: "cat .env" },
          },
          options: samplePermission.options,
        },
        tuiCtx,
        "fail-closed",
      );
      expect(deniedCat.outcome).toEqual({ outcome: "selected", optionId: "reject_once" });
      expect(selectCalled).toBe(false);

      const allowedRead = await resolvePermissionRequest(
        {
          sessionId: "s1",
          toolCall: {
            toolCallId: "tc-r2",
            kind: "read",
            title: "Read README",
            rawInput: { TargetFile: "README.md" },
          },
          options: samplePermission.options,
        },
        { hasUI: false, cwd: tmpDir } as unknown as ExtensionContext,
        "allow-safe",
      );
      expect(allowedRead.outcome).toEqual({ outcome: "selected", optionId: "allow_once" });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("auto mode approves requests Antigravity still raises, but only after project deny rules", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "agy-perm-auto-"));
    try {
      mkdirSync(path.join(tmpDir, ".pi"), { recursive: true });
      writeFileSync(
        path.join(tmpDir, ".pi", "permission-mode.json"),
        JSON.stringify({ denyWrite: ["dist/**"] }),
      );
      const headlessCtx = { hasUI: false, cwd: tmpDir } as unknown as ExtensionContext;
      const install = {
        sessionId: "s1",
        toolCall: {
          toolCallId: "tc-a1",
          kind: "execute",
          title: "Run unsandboxed: xcrun devicectl device install app",
          rawInput: { CommandLine: "xcrun devicectl device install app build/App.app" },
        },
        options: samplePermission.options,
      };

      const auto = await resolvePermissionRequest(install, headlessCtx, "fail-closed", undefined, undefined, "auto");
      expect(auto.outcome).toEqual({ outcome: "selected", optionId: "allow_once" });

      const defaultMode = await resolvePermissionRequest(install, headlessCtx, "fail-closed", undefined, undefined, "default");
      expect(defaultMode.outcome).toEqual({ outcome: "cancelled" });

      const deniedWrite = await resolvePermissionRequest(
        {
          ...install,
          toolCall: { toolCallId: "tc-a2", kind: "edit", title: "Edit dist", rawInput: { TargetFile: "dist/index.js" } },
        },
        headlessCtx,
        "fail-closed",
        undefined,
        undefined,
        "auto",
      );
      expect(deniedWrite.outcome).toEqual({ outcome: "selected", optionId: "reject_once" });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
