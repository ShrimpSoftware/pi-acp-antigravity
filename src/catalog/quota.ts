import { execAgyUsageJson } from "../acp/binary.js";

export interface QuotaBucket {
  id: string;
  name: string;
  window: "5h" | "weekly" | string;
  remainingFraction: number;
  remainingPercent: number;
  resetTime?: string;
  description?: string;
}

export interface QuotaGroup {
  name: string;
  description?: string;
  buckets: QuotaBucket[];
}

export interface QuotaSnapshot {
  fetchedAt: number;
  groups: QuotaGroup[];
  rawSummary?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parses the structured JSON output from `agy usage --json` (zero turns spent).
 */
export function parseAgyUsageJson(payload: unknown, now = Date.now()): QuotaSnapshot {
  if (!isRecord(payload)) {
    return { fetchedAt: now, groups: [] };
  }
  const command = isRecord(payload.command) ? payload.command : undefined;
  const data = command && isRecord(command.data) ? command.data : undefined;
  const rawGroups = data && Array.isArray(data.groups) ? data.groups : [];
  const groups: QuotaGroup[] = [];

  for (const item of rawGroups) {
    if (!isRecord(item) || typeof item.name !== "string") continue;
    const rawBuckets = Array.isArray(item.buckets) ? item.buckets : [];
    const buckets: QuotaBucket[] = [];
    for (const b of rawBuckets) {
      if (!isRecord(b) || typeof b.id !== "string") continue;
      const frac =
        typeof b.remaining_fraction === "number" && Number.isFinite(b.remaining_fraction)
          ? Math.max(0, Math.min(1, b.remaining_fraction))
          : 0;
      buckets.push({
        id: b.id,
        name: typeof b.name === "string" ? b.name : b.id,
        window: typeof b.window === "string" ? b.window : "unknown",
        remainingFraction: frac,
        remainingPercent: Math.round(frac * 100),
        ...(typeof b.reset_time === "string" && b.reset_time ? { resetTime: b.reset_time } : {}),
        ...(typeof b.description === "string" && b.description ? { description: b.description } : {}),
      });
    }
    groups.push({
      name: item.name,
      ...(typeof item.description === "string" ? { description: item.description } : {}),
      buckets,
    });
  }

  return {
    fetchedAt: now,
    groups,
    ...(typeof payload.response === "string" ? { rawSummary: payload.response } : {}),
  };
}

export function formatResetCountdown(isoTime: string | undefined, nowMs = Date.now()): string {
  if (!isoTime) return "";
  const target = Date.parse(isoTime);
  if (!Number.isFinite(target)) return "";
  const diffMs = target - nowMs;
  if (diffMs <= 0) return "resetting";
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

export function formatCompactQuotaStatus(
  snapshot: QuotaSnapshot,
  activeModelId?: string,
): string | undefined {
  if (snapshot.groups.length === 0) return undefined;
  const prefer3p = Boolean(activeModelId && activeModelId.startsWith("claude-"));
  const group =
    snapshot.groups.find((g) =>
      prefer3p ? /claude|gpt|3p/i.test(g.name) : /gemini/i.test(g.name),
    ) ?? snapshot.groups[0];
  if (!group || group.buckets.length === 0) return undefined;

  const fiveH = group.buckets.find((b) => b.window === "5h");
  const weekly = group.buckets.find((b) => b.window === "weekly");
  const parts: string[] = [];
  if (fiveH) parts.push(`5h:${fiveH.remainingPercent}%`);
  if (weekly) parts.push(`wk:${weekly.remainingPercent}%`);
  return parts.length > 0 ? `AGY ${parts.join(" ")}` : undefined;
}

export function formatDetailedQuotaReport(snapshot: QuotaSnapshot, nowMs = Date.now()): string {
  if (snapshot.groups.length === 0) {
    return snapshot.rawSummary?.trim() || "No quota buckets reported by `agy usage --json`.";
  }
  const lines: string[] = ["Antigravity Account Quota:"];
  for (const group of snapshot.groups) {
    lines.push(`\n${group.name}`);
    for (const b of group.buckets) {
      const filled = Math.round(b.remainingFraction * 10);
      const bar = `${"#".repeat(filled)}${"-".repeat(Math.max(0, 10 - filled))}`;
      const reset = formatResetCountdown(b.resetTime, nowMs);
      const suffix = reset ? ` (resets in ${reset})` : "";
      lines.push(`  [${bar}] ${String(b.remainingPercent).padStart(3)}%  ${b.name}${suffix}`);
    }
  }
  return lines.join("\n");
}

export class QuotaCache {
  private cached?: QuotaSnapshot;
  private inflight?: Promise<QuotaSnapshot>;

  constructor(
    private readonly agyBin: string,
    private readonly ttlMs = 60_000,
    private readonly fetcher: (bin: string, signal?: AbortSignal) => Promise<unknown> = (bin, signal) =>
      execAgyUsageJson(bin, { signal }),
  ) {}

  async get(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<QuotaSnapshot> {
    const signal = options.signal;
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }
    if (!options.force && this.cached && Date.now() - this.cached.fetchedAt < this.ttlMs) {
      return this.cached;
    }
    if (!this.inflight) {
      const pending = this.fetcher(this.agyBin)
        .then((raw) => {
          const parsed = parseAgyUsageJson(raw);
          this.cached = parsed;
          return parsed;
        })
        .finally(() => {
          if (this.inflight === pending) {
            this.inflight = undefined;
          }
        });
      pending.catch(() => undefined);
      this.inflight = pending;
    }
    const inflight = this.inflight;
    if (!signal) {
      return inflight;
    }
    return new Promise<QuotaSnapshot>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      inflight.then(
        (snapshot) => {
          signal.removeEventListener("abort", onAbort);
          resolve(snapshot);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  peek(): QuotaSnapshot | undefined {
    return this.cached;
  }
}
