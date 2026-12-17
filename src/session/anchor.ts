import crypto from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import { ANCHOR_ENTRY_TYPE, type SessionAnchor } from "../types.js";

export interface ParsedResponseId {
  acpSessionId: string;
  turn: number;
  slice: number;
}

/**
 * Encodes ACP session + turn + slice coordinates into Pi's standard `AssistantMessage.responseId`.
 * Format: `agy:<acpSessionId>/<turn>.<slice>`
 */
export function formatResponseId(acpSessionId: string, turn: number, slice: number): string {
  return `agy:${acpSessionId}/${turn}.${slice}`;
}

export function parseResponseId(responseId: string | undefined): ParsedResponseId | undefined {
  if (!responseId || !responseId.startsWith("agy:")) return undefined;
  const body = responseId.slice(4);
  const slashIdx = body.lastIndexOf("/");
  if (slashIdx <= 0) return undefined;
  const acpSessionId = body.slice(0, slashIdx);
  const rest = body.slice(slashIdx + 1);
  const dotIdx = rest.indexOf(".");
  if (dotIdx <= 0) return undefined;
  const turn = Number(rest.slice(0, dotIdx));
  const slice = Number(rest.slice(dotIdx + 1));
  if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(slice) || turn < 0 || slice < 0) {
    return undefined;
  }
  return { acpSessionId, turn, slice };
}

/**
 * Computes a stable SHA-256 fingerprint of a Pi message prefix (ignoring system messages)
 * so we can detect when a user rewound or edited history beyond what ACP owns.
 */
export function fingerprintMessages(messages: readonly Message[]): string {
  const hash = crypto.createHash("sha256");
  let count = 0;
  for (const msg of messages) {
    if (msg.role === "system") continue;
    count += 1;
    hash.update(msg.role);
    hash.update(":");
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        hash.update(msg.content);
      } else {
        for (const part of msg.content) {
          hash.update(part.type === "text" ? part.text : `[img:${part.mimeType}:${part.data.length}]`);
        }
      }
    } else if (msg.role === "assistant") {
      hash.update(msg.responseId ?? "");
      for (const part of msg.content) {
        if (part.type === "text") hash.update(`t:${part.text}`);
        else if (part.type === "toolCall") hash.update(`c:${part.id}:${part.name}`);
      }
    } else if (msg.role === "toolResult") {
      hash.update(`${msg.toolCallId}:${msg.isError ? "err" : "ok"}`);
    }
    hash.update("\n");
  }
  return `${count}:${hash.digest("hex").slice(0, 16)}`;
}

export function findLatestAnchorFromEntries(entries: readonly unknown[]): SessionAnchor | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as { type?: unknown; customType?: unknown; data?: unknown };
    if (rec.type === "custom" && rec.customType === ANCHOR_ENTRY_TYPE && rec.data && typeof rec.data === "object") {
      const data = rec.data as Partial<SessionAnchor>;
      if (data.version === 1 && typeof data.acpSessionId === "string" && data.acpSessionId.length > 0) {
        return data as SessionAnchor;
      }
    }
  }
  return undefined;
}

export function findLatestAcpSessionIdFromMessages(messages: readonly Message[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === "assistant" && msg.responseId) {
      const parsed = parseResponseId(msg.responseId);
      if (parsed) return parsed.acpSessionId;
    }
  }
  return undefined;
}

export type DivergenceCheck =
  | { status: "ok" }
  | { status: "diverged"; reason: string };

/**
 * Checks whether the current Pi transcript prefix (up through the last assistant message)
 * matches the ACP session's committed fingerprint. If the user navigated backward in the
 * session tree or rewrote earlier turns, we refuse silent history replay to uphold ToS.
 */
export function checkHistoryDivergence(
  messages: readonly Message[],
  committedAnchor: SessionAnchor | undefined,
): DivergenceCheck {
  if (!committedAnchor) return { status: "ok" };

  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }

  // Brand-new session (no assistant messages yet)
  if (lastAssistantIdx < 0) {
    return { status: "ok" };
  }

  const lastAssistant = messages[lastAssistantIdx]!;
  if (lastAssistant.role === "assistant" && lastAssistant.responseId) {
    const parsed = parseResponseId(lastAssistant.responseId);
    if (parsed && parsed.acpSessionId !== committedAnchor.acpSessionId) {
      return {
        status: "diverged",
        reason: `Pi branch points to ACP session ${parsed.acpSessionId}, but active worker holds ${committedAnchor.acpSessionId}.`,
      };
    }
  }

  const prefixFingerprint = fingerprintMessages(messages.slice(0, lastAssistantIdx + 1));
  if (
    committedAnchor.lastMessageFingerprint &&
    prefixFingerprint !== committedAnchor.lastMessageFingerprint
  ) {
    return {
      status: "diverged",
      reason:
        "Pi conversation history diverged from the Antigravity ACP session (e.g. via /tree rewind or manual edit). Start a new session or use /fork from the latest turn instead of replaying history.",
    };
  }

  return { status: "ok" };
}
