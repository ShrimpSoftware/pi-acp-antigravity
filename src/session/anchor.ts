import crypto from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import { ANCHOR_ENTRY_TYPE, CURRENT_ANCHOR_VERSION, type SessionAnchor } from "../types.js";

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
 * Ephemeral XML wrappers injected per-request by Pi `context` hooks and
 * harnesses (`<system-reminder>`, `<omo-senpi-task>`, `<environment_context>`,
 * `<ultrawork-mode>`, loop-guard reminders). Tag-name matchers require
 * whitespace or `>` right after the name and attribute scans are capped
 * (ATTRIBUTE_SCAN_CAP), so adversarial text cannot force quadratic backtracking.
 */
const ATTRIBUTE_SCAN_CAP = 2000;
const EPHEMERAL_TAG_FAMILIES: ReadonlyArray<{ open: RegExp; close: RegExp }> = [
  {
    open: new RegExp(`<system-reminder(?:\\s[^>]{0,${ATTRIBUTE_SCAN_CAP}})?>`, "gi"),
    close: /<\/system-reminder>/gi,
  },
  {
    open: new RegExp(`<omo-[a-z0-9_-]+(?:\\s[^>]{0,${ATTRIBUTE_SCAN_CAP}})?>`, "gi"),
    close: /<\/omo-[a-z0-9_-]+>/gi,
  },
  {
    open: new RegExp(`<environment_context(?:\\s[^>]{0,${ATTRIBUTE_SCAN_CAP}})?>`, "gi"),
    close: /<\/environment_context>/gi,
  },
  {
    open: new RegExp(`<ultrawork-mode(?:\\s[^>]{0,${ATTRIBUTE_SCAN_CAP}})?>`, "gi"),
    close: /<\/ultrawork-mode>/gi,
  },
  {
    open: new RegExp(`<[a-z][a-z0-9_-]*-reminder(?:\\s[^>]{0,${ATTRIBUTE_SCAN_CAP}})?>`, "gi"),
    close: /<\/[a-z][a-z0-9_-]*-reminder>/gi,
  },
];

/**
 * Purely informational notes the harness delivers in the background. omo's memory
 * advisor (kibitzer) sends `<recalled-memory>` and says itself that "your current task
 * stands". Unlike a loop guard or reminder, such a note must never interrupt a turn.
 */
const BACKGROUND_NOTE_FAMILIES: ReadonlyArray<{ open: RegExp; close: RegExp }> = [
  {
    open: new RegExp(`<recalled-memory(?:\\s[^>]{0,${ATTRIBUTE_SCAN_CAP}})?>`, "gi"),
    close: /<\/recalled-memory>/gi,
  },
];

interface TagMatch {
  start: number;
  end: number;
}

function collectTagMatches(re: RegExp, text: string): TagMatch[] {
  re.lastIndex = 0;
  const matches: TagMatch[] = [];
  let m = re.exec(text);
  while (m) {
    matches.push({ start: m.index, end: m.index + m[0].length });
    m = re.exec(text);
  }
  return matches;
}

/**
 * Removes matched open/close tag pairs leftmost-first, mirroring regex
 * `<open>...<close>` semantics but with two linear scans: cost stays O(n)
 * regardless of how many unclosed opening tags the text contains.
 */
function stripTagFamily(text: string, open: RegExp, close: RegExp): string {
  const opens = collectTagMatches(open, text);
  if (opens.length === 0) return text;
  const closes = collectTagMatches(close, text);
  if (closes.length === 0) return text;
  let out = "";
  let cursor = 0;
  let closeIdx = 0;
  for (const openTag of opens) {
    if (openTag.start < cursor) continue;
    while (closeIdx < closes.length && closes[closeIdx]!.start < openTag.end) closeIdx++;
    if (closeIdx >= closes.length) break;
    out += text.slice(cursor, openTag.start);
    cursor = closes[closeIdx]!.end;
    closeIdx++;
  }
  out += text.slice(cursor);
  return out;
}

function stripTagFamilies(
  text: string,
  families: ReadonlyArray<{ open: RegExp; close: RegExp }>,
): string {
  let stripped = text;
  for (const family of families) {
    stripped = stripTagFamily(stripped, family.open, family.close);
  }
  return stripped.trim();
}

function stripEphemeralContextTags(text: string): string {
  return stripTagFamilies(text, EPHEMERAL_TAG_FAMILIES);
}

/**
 * True when text is nothing but background notes. Mid-turn steering cancels the ACP
 * turn (the protocol cannot add to a running one), so only text that should interrupt
 * - the user typing, a loop guard, a reminder - may steer; a background note waits.
 */
export function isBackgroundNoteText(text: string): boolean {
  return text.trim().length > 0 && stripTagFamilies(text, BACKGROUND_NOTE_FAMILIES).length === 0;
}

/**
 * Computes a stable SHA-256 fingerprint of a Pi message prefix (ignoring system
 * messages, prunable tool results, and ephemeral extension-injected reminder
 * wrappers) so we can detect when a user rewound or edited history beyond what
 * ACP owns without false-positiving on Pi `context` hook transforms.
 */
export function fingerprintMessages(messages: readonly Message[]): string {
  const hash = crypto.createHash("sha256");
  let count = 0;
  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "toolResult") continue;
    if (msg.role === "user") {
      const normalizedParts = normalizeUserContent(msg.content);
      // Skip purely synthetic/ephemeral reminder messages (e.g. transient loop guards)
      if (normalizedParts.length === 0) continue;
      count += 1;
      hash.update("user:");
      for (const part of normalizedParts) {
        hash.update(part);
      }
      hash.update("\n");
    } else if (msg.role === "assistant") {
      count += 1;
      hash.update("assistant:");
      hash.update(msg.responseId ?? "");
      for (const part of msg.content) {
        if (part.type === "text") hash.update(`t:${part.text}`);
        else if (part.type === "toolCall") hash.update(`c:${part.id}:${part.name}`);
      }
      hash.update("\n");
    }
  }
  return `${count}:${hash.digest("hex").slice(0, 16)}`;
}

function normalizeUserContent(content: Extract<Message, { role: "user" }>["content"]): string[] {
  const parts: string[] = [];
  if (typeof content === "string") {
    const cleaned = stripEphemeralContextTags(content);
    if (cleaned.length > 0) parts.push(cleaned);
    return parts;
  }
  for (const part of content) {
    if (part.type === "text") {
      const cleaned = stripEphemeralContextTags(part.text);
      if (cleaned.length > 0) parts.push(cleaned);
    } else {
      parts.push(`[img:${part.mimeType}:${part.data.length}]`);
    }
  }
  return parts;
}

function describeMessages(messages: readonly Message[]): DivergenceDetail["messages"] {
  return messages.map((msg) => {
    if (msg.role === "user") {
      const text = normalizeUserContent(msg.content).join("\u0000");
      return {
        role: msg.role,
        counted: text.length > 0,
        chars: text.length,
        hash: crypto.createHash("sha256").update(text).digest("hex").slice(0, 8),
      };
    }
    if (msg.role === "assistant") {
      const chars = msg.content.reduce((total, part) => total + (part.type === "text" ? part.text.length : 0), 0);
      return { role: msg.role, counted: true, chars, hash: "", ...(msg.responseId ? { responseId: msg.responseId } : {}) };
    }
    return { role: msg.role, counted: false, chars: 0, hash: "" };
  });
}

export function findLatestAnchorFromEntries(entries: readonly unknown[]): SessionAnchor | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as { type?: unknown; customType?: unknown; data?: unknown };
    if (rec.type === "custom" && rec.customType === ANCHOR_ENTRY_TYPE && rec.data && typeof rec.data === "object") {
      const data = rec.data as Partial<SessionAnchor>;
      if (
        (data.version === 1 || data.version === CURRENT_ANCHOR_VERSION) &&
        typeof data.acpSessionId === "string" &&
        data.acpSessionId.length > 0
      ) {
        return data as SessionAnchor;
      }
    }
  }
  return undefined;
}

/**
 * Highest turn already recorded for an ACP session. A fresh coordinator starts counting
 * at zero, so a resumed or restarted worker would re-mint `agy:<id>/1.1`; duplicate
 * response ids make a `/tree` rewind indistinguishable from the original transcript.
 */
export function highestTurnForAcpSession(
  messages: readonly Message[],
  acpSessionId: string,
): number {
  let highest = 0;
  for (const msg of messages) {
    if (msg?.role !== "assistant" || !msg.responseId) continue;
    const parsed = parseResponseId(msg.responseId);
    if (parsed?.acpSessionId === acpSessionId && parsed.turn > highest) {
      highest = parsed.turn;
    }
  }
  return highest;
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

function fingerprintMessageCount(fingerprint: string): number {
  return Number(fingerprint.split(":", 1)[0]);
}

const DIVERGENCE_DETAIL_MESSAGE_CAP = 40;

/** Content-free description of why a history check failed, for `session.diverged` logs. */
export interface DivergenceDetail {
  check: "no-assistant" | "session-mismatch" | "anchor-missing" | "prefix-fingerprint";
  messageCount: number;
  anchorIndex?: number;
  computedFingerprint?: string;
  lastResponseId?: string;
  messages: ReadonlyArray<{ role: string; counted: boolean; chars: number; hash: string; responseId?: string }>;
}

export type DivergenceCheck =
  | { status: "ok" }
  | { status: "diverged"; reason: string; detail: DivergenceDetail };

function diverged(
  reason: string,
  messages: readonly Message[],
  detail: Omit<DivergenceDetail, "messageCount" | "messages">,
): DivergenceCheck {
  return {
    status: "diverged",
    reason,
    detail: {
      ...detail,
      messageCount: messages.length,
      messages: describeMessages(messages).slice(-DIVERGENCE_DETAIL_MESSAGE_CAP),
    },
  };
}

const DIVERGED_HISTORY_REASON =
  "Pi conversation history diverged from the Antigravity ACP session (e.g. via /tree rewind or manual edit). Start a new session or use /fork from the latest turn instead of replaying history.";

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

  // No assistant messages left: either a genuinely new session, or the user
  // rewound past the anchor's committed slice.
  if (lastAssistantIdx < 0) {
    if (committedAnchor.lastResponseId) {
      return diverged(DIVERGED_HISTORY_REASON, messages, { check: "no-assistant" });
    }
    return { status: "ok" };
  }

  const lastAssistant = messages[lastAssistantIdx]!;
  if (lastAssistant.role === "assistant" && lastAssistant.responseId) {
    const parsed = parseResponseId(lastAssistant.responseId);
    if (parsed) {
      const matchesSession =
        parsed.acpSessionId === committedAnchor.acpSessionId ||
        (committedAnchor.forkedFromSessionId !== undefined &&
          parsed.acpSessionId === committedAnchor.forkedFromSessionId);
      if (!matchesSession) {
        return diverged(
          `Pi branch points to ACP session ${parsed.acpSessionId}, but active worker holds ${committedAnchor.acpSessionId}.`,
          messages,
          { check: "session-mismatch", lastResponseId: lastAssistant.responseId },
        );
      }
    }
  }

  // Legacy (v1, pre-0.1.4) anchors fingerprinted raw hook-transformed messages,
  // which is not comparable to the normalized v2 fingerprint. History integrity
  // cannot be verified against them, so accept the turn (session id already
  // checked above) and let the next committed slice upgrade the anchor. This
  // also unsticks sessions that 0.1.3 falsely flagged as diverged.
  if (committedAnchor.version !== CURRENT_ANCHOR_VERSION) {
    return { status: "ok" };
  }

  // Anchor-position check: the slice the anchor committed must still be present
  // and the prefix up through it must be intact. Anything AFTER the committed
  // slice (new user input, tool results, failed/aborted turns that were never
  // anchored, turns answered by another provider) is uncommitted input and can
  // never count as divergence.
  let anchorIdx = lastAssistantIdx;
  if (committedAnchor.lastResponseId) {
    anchorIdx = -1;
    for (let i = lastAssistantIdx; i >= 0; i--) {
      const msg = messages[i]!;
      if (msg.role === "assistant" && msg.responseId === committedAnchor.lastResponseId) {
        anchorIdx = i;
        break;
      }
    }
    if (anchorIdx < 0) {
      return diverged(DIVERGED_HISTORY_REASON, messages, {
        check: "anchor-missing",
        lastResponseId: lastAssistant.role === "assistant" ? lastAssistant.responseId : undefined,
      });
    }
  }

  const prefixFingerprint = fingerprintMessages(messages.slice(0, anchorIdx + 1));
  if (
    committedAnchor.lastMessageFingerprint &&
    prefixFingerprint !== committedAnchor.lastMessageFingerprint
  ) {
    // Pi compaction replaces older history with a summary but keeps the anchored
    // response (matched above by its exact responseId), so the prefix gets shorter.
    // The ACP session owns its own context and nothing is replayed to it, so a
    // shorter prefix with the anchor intact is compaction, not a rewind or edit.
    if (
      committedAnchor.lastResponseId &&
      fingerprintMessageCount(prefixFingerprint) < fingerprintMessageCount(committedAnchor.lastMessageFingerprint)
    ) {
      return { status: "ok" };
    }
    return diverged(DIVERGED_HISTORY_REASON, messages, {
      check: "prefix-fingerprint",
      anchorIndex: anchorIdx,
      computedFingerprint: prefixFingerprint,
    });
  }

  return { status: "ok" };
}
