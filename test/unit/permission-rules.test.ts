import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  evaluateProjectPermissionRules,
  loadProjectPermissionRules,
  matchesPermissionPattern,
} from "../../src/tools/permissions.js";
import type { AcpRequestPermissionParams } from "../../src/acp/protocol.js";
import { highestTurnForAcpSession } from "../../src/session/anchor.js";
import type { Message } from "@earendil-works/pi-ai";

const dirs: string[] = [];

function workspace(rules?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-perm-"));
  dirs.push(dir);
  if (rules !== undefined) {
    fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".pi", "permission-mode.json"), rules, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function request(
  kind: string | undefined,
  rawInput: Record<string, unknown>,
): AcpRequestPermissionParams {
  return {
    sessionId: "s",
    toolCall: { toolCallId: "t1", title: "tool", ...(kind ? { kind } : {}), rawInput },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  } as unknown as AcpRequestPermissionParams;
}

describe("deny-rule matching", () => {
  test("a bare filename pattern blocks the file in any directory", () => {
    const cwd = workspace();
    expect(matchesPermissionPattern("apps/web/.env.local", ".env*", cwd)).toBe(true);
    expect(matchesPermissionPattern("certs/server.pem", "*.pem", cwd)).toBe(true);
    expect(matchesPermissionPattern("src/index.ts", "*.pem", cwd)).toBe(false);
  });

  test("a leading ~ is expanded to the home directory", () => {
    const cwd = workspace();
    expect(matchesPermissionPattern(path.join(os.homedir(), ".ssh/id_ed25519"), "~/.ssh", cwd)).toBe(
      true,
    );
  });

  test("shell punctuation cannot hide a denied path", () => {
    const cwd = workspace(JSON.stringify({ denyRead: [".env"] }));
    const rules = loadProjectPermissionRules(cwd);
    for (const command of ["cat .env; echo ok", "cat .env|base64", "(cat .env)", "cat<.env", "grep KEY -f.env"]) {
      const verdict = evaluateProjectPermissionRules(request("execute", { CommandLine: command }), rules, cwd);
      expect(verdict.allowed).toBe(false);
    }
  });

  test("an unrecognised kind is still checked against both lists", () => {
    const cwd = workspace(JSON.stringify({ denyRead: [".env"] }));
    const rules = loadProjectPermissionRules(cwd);
    for (const kind of [undefined, "other", "fetch"]) {
      expect(evaluateProjectPermissionRules(request(kind, { path: ".env" }), rules, cwd).allowed).toBe(
        false,
      );
    }
  });

  test("terminal and shell kinds are treated as commands", () => {
    const cwd = workspace(JSON.stringify({ denyRead: [".env"] }));
    const rules = loadProjectPermissionRules(cwd);
    expect(
      evaluateProjectPermissionRules(request("terminal", { command: "cat .env" }), rules, cwd).allowed,
    ).toBe(false);
  });

  test("the rules file protects itself from being rewritten", () => {
    const cwd = workspace(JSON.stringify({ denyRead: [".env"] }));
    const rules = loadProjectPermissionRules(cwd);
    expect(
      evaluateProjectPermissionRules(
        request("write", { TargetFile: ".pi/permission-mode.json" }),
        rules,
        cwd,
      ).allowed,
    ).toBe(false);
  });

  test("a rules file that does not parse denies instead of granting everything", () => {
    const cwd = workspace('{ "denyRead": [".env"], }');
    const rules = loadProjectPermissionRules(cwd);
    expect(rules?.unreadable).toBe(true);
    const verdict = evaluateProjectPermissionRules(request("read", { path: "README.md" }), rules, cwd);
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) expect(verdict.reason).toContain("could not be parsed");
  });

  test("no rules file means no restrictions", () => {
    const cwd = workspace();
    expect(loadProjectPermissionRules(cwd)).toBeUndefined();
    expect(evaluateProjectPermissionRules(request("read", { path: ".env" }), undefined, cwd).allowed).toBe(
      true,
    );
  });
});

describe("turn numbering across worker restarts", () => {
  test("the counter resumes from the transcript instead of restarting at one", () => {
    const messages = [
      { role: "user", content: "a", timestamp: 1 },
      { role: "assistant", content: [], responseId: "agy:sess-1/1.1", timestamp: 2 },
      { role: "assistant", content: [], responseId: "agy:sess-1/2.1", timestamp: 3 },
      { role: "assistant", content: [], responseId: "agy:other/9.1", timestamp: 4 },
    ] as unknown as Message[];

    expect(highestTurnForAcpSession(messages, "sess-1")).toBe(2);
    expect(highestTurnForAcpSession(messages, "sess-unknown")).toBe(0);
  });
});
