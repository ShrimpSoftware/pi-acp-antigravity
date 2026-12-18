/**
 * pi/omo compatibility shims.
 *
 * senpi (omo's engine) resolves extension imports of `@earendil-works/pi-coding-agent`
 * and `@earendil-works/pi-ai` through a *virtual module map*, not the real npm
 * packages. That map intentionally exposes a curated surface and omits a handful of
 * newer helpers that upstream pi exports. Named-importing an omitted helper makes the
 * whole extension fail to load under omo with:
 *
 *   Export named 'formatReadLineRange' not found in module '@earendil-works/pi-coding-agent'
 *
 * This module provides dependency-free local equivalents for exactly those helpers,
 * so the extension never statically imports a name that may be missing from the host
 * virtual module. Behavior mirrors upstream pi (`@earendil-works/pi-coding-agent@1.8`
 * render-utils and `@earendil-works/pi-ai` transcript utils) so output is identical
 * across pi standalone, pi RPC, and omo.
 */
import type { Message, Tool } from "@earendil-works/pi-ai";

/** Matches upstream pi: `formatReadLineRange(offset, limit)` → ` <start>-<end>` or ` <line>`. */
export function formatReadLineRange(offset: unknown, limit: unknown): string {
  const off = toFiniteNumber(offset);
  const lim = toFiniteNumber(limit);
  if (off === undefined && lim === undefined) return "";
  const startLine = off ?? 1;
  if (lim === undefined) return ` ${startLine}`;
  const endLine = startLine + lim - 1;
  return ` ${startLine}-${endLine}`;
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return undefined;
}

type TranscriptMessageLike = {
  role?: unknown;
  /** Legacy transcripts carried the whole set on one message. */
  tools?: Tool[];
  toolsAdded?: Tool[];
  toolsRemoved?: { name?: string }[];
};

/**
 * Matches upstream pi-ai `getCurrentTools(messages)`: the active toolset is declared
 * across system messages through `toolsAdded`/`toolsRemoved`, so replaying them in
 * order yields the current set. There is no `tools` field on `SystemMessage`; reading
 * one finds nothing on any modern transcript, which silently leaves the bridge with an
 * empty catalog (no tools offered to Antigravity, and no tool policy). The legacy
 * `tools` array is still honored for older hosts.
 */
export function getCurrentTools(messages: readonly Message[]): Tool[] {
  const tools = new Map<string, Tool>();

  for (const raw of messages) {
    const message = raw as TranscriptMessageLike;
    if (message?.role !== "system") continue;

    for (const removed of message.toolsRemoved ?? []) {
      if (removed?.name) tools.delete(removed.name);
    }
    for (const added of message.toolsAdded ?? []) {
      if (added?.name) tools.set(added.name, added);
    }
    for (const legacy of message.tools ?? []) {
      if (legacy?.name) tools.set(legacy.name, legacy);
    }
  }

  if (tools.size > 0) return [...tools.values()];

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as TranscriptMessageLike;
    if (Array.isArray(message?.tools) && message.tools.length > 0) {
      return [...message.tools];
    }
  }
  return [];
}
