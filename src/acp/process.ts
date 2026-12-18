import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { BridgeLogger } from "../diagnostics/logger.js";
import { sanitizeOneLine } from "../diagnostics/redact.js";
import type { BridgeConfig } from "../types.js";
import { BridgeError } from "../types.js";

export type AcpChildProcess = ChildProcessByStdio<Writable, Readable, Readable>;

const activeChildren = new Set<AcpChildProcess>();
let processHooksInstalled = false;

function killAllActiveChildren(): void {
  for (const child of activeChildren) {
    try {
      if (!child.killed && child.exitCode === null) {
        child.kill("SIGTERM");
      }
    } catch {
      // ignore
    }
  }
}

function ensureProcessHooks(): void {
  if (processHooksInstalled) return;
  processHooksInstalled = true;
  process.once("exit", killAllActiveChildren);
}

/**
 * Builds official, ToS-compliant CLI arguments for `agy acp`.
 * Hard invariants:
 * - Always uses `--process-per-session` (enables HTTP Streamable MCP + isolated workers).
 * - NEVER passes `--agent` (stays on default `agentScript=false` 1x quota path).
 * - NEVER passes `--dangerously-skip-permissions`.
 */
export function buildAgyAcpArgs(config: Pick<BridgeConfig, "additionalDirs" | "disableTelemetry">): string[] {
  const args = ["acp", "--process-per-session"];
  if (config.disableTelemetry) {
    args.push("--disable-telemetry");
  }
  for (const dir of config.additionalDirs) {
    const trimmed = dir.trim();
    if (trimmed) {
      args.push("--add-dir", trimmed);
    }
  }
  return args;
}

export interface ManagedAcpProcess {
  readonly child: AcpChildProcess;
  readonly pid: number | undefined;
  readonly stderrTail: () => string;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  terminate(graceMs?: number): Promise<void>;
}

const MAX_STDERR_LINES = 40;

export function spawnAgyAcpProcess(options: {
  bin: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  logger?: BridgeLogger;
  onStderrLine?: (line: string) => void;
}): ManagedAcpProcess {
  ensureProcessHooks();

  let child: AcpChildProcess;
  try {
    child = spawn(options.bin, options.args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: options.env ?? process.env,
    });
  } catch (cause) {
    throw new BridgeError(
      "binary_not_found",
      `Failed to spawn "${options.bin} ${options.args.join(" ")}"`,
      { cause },
    );
  }

  activeChildren.add(child);

  // A worker that exits while a large prompt is still being written raises EPIPE on
  // stdin. Unhandled, that is an uncaught exception and the host goes down with it;
  // the turn's own error path already reports the dead worker.
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    stream.on("error", (err: NodeJS.ErrnoException) => {
      options.logger?.debug("acp.stream_error", err?.code ?? err?.message ?? "stream error");
    });
  }

  const stderrLines: string[] = [];
  let stderrBuf = "";

  child.stderr.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8");
    let idx: number;
    while ((idx = stderrBuf.indexOf("\n")) !== -1) {
      const line = stderrBuf.slice(0, idx).replace(/\r$/, "");
      stderrBuf = stderrBuf.slice(idx + 1);
      if (!line.trim()) continue;
      const clean = sanitizeOneLine(line, 400);
      stderrLines.push(clean);
      if (stderrLines.length > MAX_STDERR_LINES) stderrLines.shift();
      options.logger?.debug("acp.stderr", clean);
      options.onStderrLine?.(line);
    }
  });

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    const finalize = (code: number | null, signal: NodeJS.Signals | null) => {
      activeChildren.delete(child);
      if (stderrBuf.trim()) {
        const clean = sanitizeOneLine(stderrBuf, 400);
        stderrLines.push(clean);
        options.onStderrLine?.(stderrBuf);
        stderrBuf = "";
      }
      resolve({ code, signal });
    };
    child.once("exit", finalize);
    child.once("error", () => finalize(null, null));
  });

  const terminate = async (graceMs = 2_500): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) {
      activeChildren.delete(child);
      return;
    }
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    try {
      child.kill("SIGTERM");
    } catch {
      activeChildren.delete(child);
      return;
    }

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          killTimer = setTimeout(() => {
            try {
              if (child.exitCode === null && child.signalCode === null) {
                child.kill("SIGKILL");
              }
            } catch {
              // ignore
            }
            resolve();
          }, graceMs);
          killTimer.unref?.();
        }),
      ]);
    } finally {
      if (killTimer) clearTimeout(killTimer);
      activeChildren.delete(child);
    }
  };

  return {
    child,
    pid: child.pid,
    stderrTail: () => stderrLines.join("\n"),
    exited,
    terminate,
  };
}

export function getActiveAgyProcessCount(): number {
  return activeChildren.size;
}

export async function terminateAllAgyProcesses(graceMs = 2_000): Promise<void> {
  const snapshot = [...activeChildren];
  await Promise.allSettled(
    snapshot.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            activeChildren.delete(child);
            resolve();
            return;
          }
          const done = () => {
            clearTimeout(timer);
            activeChildren.delete(child);
            resolve();
          };
          child.once("exit", done);
          const timer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            done();
          }, graceMs);
          timer.unref?.();
          try {
            child.kill("SIGTERM");
          } catch {
            done();
          }
        }),
    ),
  );
}
