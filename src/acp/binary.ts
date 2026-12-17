import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { BridgeError } from "../types.js";

export interface AgyBinaryInfo {
  bin: string;
  resolvedPath: string;
  version: string;
}

function execFileAsync(
  file: string,
  args: string[],
  options: { timeoutMs?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        encoding: "utf8",
        timeout: options.timeoutMs ?? 15_000,
        maxBuffer: 4 * 1024 * 1024,
        signal: options.signal,
        env: options.env ?? process.env,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout, stderr }));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
    child.unref?.();
  });
}

export function findExecutableInPath(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (command.includes(path.sep) || (process.platform === "win32" && command.includes("/"))) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      return path.resolve(command);
    } catch {
      return undefined;
    }
  }
  const pathVar = env.PATH ?? "";
  const dirs = pathVar.split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${command}${ext}`);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) {
          fs.accessSync(candidate, fs.constants.X_OK);
          return candidate;
        }
      } catch {
        // continue
      }
    }
  }
  return undefined;
}

export async function probeAgyBinary(
  preferredBin = "agy",
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<AgyBinaryInfo> {
  const resolved = findExecutableInPath(preferredBin, options.env);
  if (!resolved) {
    throw new BridgeError(
      "binary_not_found",
      `Could not find official Antigravity CLI binary "${preferredBin}" in PATH. Install Antigravity CLI or set PI_AGY_BIN.`,
    );
  }
  try {
    const { stdout, stderr } = await execFileAsync(resolved, ["--version"], {
      timeoutMs: 10_000,
      signal: options.signal,
      env: options.env,
    });
    const raw = (stdout || stderr).trim();
    const version = raw.split(/\s+/).find((tok) => /^\d+\.\d+/.test(tok)) ?? raw;
    return { bin: preferredBin, resolvedPath: resolved, version: version || "unknown" };
  } catch (cause) {
    throw new BridgeError(
      "binary_not_found",
      `Failed to execute "${resolved} --version". Verify your Antigravity CLI installation.`,
      { cause },
    );
  }
}

export async function execAgyUsageJson(
  bin = "agy",
  options: { signal?: AbortSignal; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<unknown> {
  const { stdout } = await execFileAsync(bin, ["usage", "--json"], {
    timeoutMs: options.timeoutMs ?? 15_000,
    signal: options.signal,
    env: options.env,
  });
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new BridgeError("protocol_error", "Empty output from `agy usage --json`");
  }
  return JSON.parse(trimmed) as unknown;
}
