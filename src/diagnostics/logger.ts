import fs from "node:fs";
import path from "node:path";
import { redactUnknown, sanitizeText } from "./redact.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogRecord {
  ts: string;
  level: LogLevel;
  event: string;
  message?: string;
  meta?: unknown;
}

const RETENTION_DAYS = 14;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Two-tier redacted NDJSON logger:
 * - Default mode (`debug = false`): ZERO routine disk writes. Only `warn` and `error`
 *   records are flushed to daily `.ndjson` files (pruned after 14 days).
 * - Debug mode (`debug = true`, e.g. `PI_AGY_DEBUG=1`): writes full debug/info/warn/error
 *   JSON-RPC & lifecycle traces, still secret-redacted.
 */
export class BridgeLogger {
  private logDir?: string;
  private debugEnabled: boolean;
  private prunedDay?: string;
  private errorCount = 0;
  private warnCount = 0;

  constructor(options: { logDir?: string; debug: boolean }) {
    this.logDir = options.logDir;
    this.debugEnabled = options.debug;
  }

  reconfigure(options: { logDir?: string; debug?: boolean }): void {
    if (options.logDir !== undefined) {
      this.logDir = options.logDir;
    }
    if (options.debug !== undefined) {
      this.debugEnabled = options.debug;
    }
  }

  get isDebug(): boolean {
    return this.debugEnabled;
  }

  get directory(): string {
    return this.logDir ?? "(disabled)";
  }

  get stats(): { errors: number; warnings: number; currentFile: string } {
    return {
      errors: this.errorCount,
      warnings: this.warnCount,
      currentFile: this.filePathForDate(new Date()) ?? "(disabled)",
    };
  }

  debug(event: string, message?: string, meta?: unknown): void {
    if (!this.debugEnabled) return;
    this.write("debug", event, message, meta);
  }

  info(event: string, message?: string, meta?: unknown): void {
    if (!this.debugEnabled) return;
    this.write("info", event, message, meta);
  }

  warn(event: string, message?: string, meta?: unknown): void {
    this.warnCount += 1;
    this.write("warn", event, message, meta);
  }

  error(event: string, message?: string, meta?: unknown): void {
    this.errorCount += 1;
    this.write("error", event, message, meta);
  }

  private filePathForDate(now: Date): string | undefined {
    if (!this.logDir) return undefined;
    const day = now.toISOString().slice(0, 10);
    return path.join(this.logDir, `${day}.ndjson`);
  }

  private write(level: LogLevel, event: string, message?: string, meta?: unknown): void {
    if (!this.logDir) return;
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const filePath = this.filePathForDate(now);
    if (!filePath) return;
    const record: LogRecord = {
      ts: now.toISOString(),
      level,
      event: sanitizeText(event, 128),
      ...(message !== undefined ? { message: sanitizeText(message, 2000) } : {}),
      ...(meta !== undefined ? { meta: redactUnknown(meta) } : {}),
    };
    try {
      fs.mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
      if (this.prunedDay !== day) {
        this.prunedDay = day;
        this.pruneOldLogs(now);
      }
      fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      // Never allow logging failures to disrupt agent execution.
    }
  }

  private pruneOldLogs(now: Date): void {
    if (!this.logDir) return;
    try {
      const cutoff = now.getTime() - RETENTION_DAYS * MS_PER_DAY;
      for (const entry of fs.readdirSync(this.logDir)) {
        if (!/^\d{4}-\d{2}-\d{2}\.ndjson$/.test(entry)) continue;
        const parsed = Date.parse(`${entry.slice(0, 10)}T00:00:00Z`);
        if (Number.isFinite(parsed) && parsed < cutoff) {
          fs.rmSync(path.join(this.logDir, entry), { force: true });
        }
      }
    } catch {
      // Ignore pruning errors.
    }
  }
}
