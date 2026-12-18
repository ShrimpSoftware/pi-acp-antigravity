import crypto from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";

/**
 * omo/senpi inject their standing context (persona, agreements, memory projections,
 * skills) by appending delimited blocks to Pi's system prompt string - they do not use
 * pi-ai's named `sections` API. The bridge must never replay a system prompt to
 * Antigravity, so those blocks are extracted by name and re-sent as ordinary user
 * content on the first prompt of an ACP session instead: the same standing instructions
 * the user's harness produced, delivered through the one channel Antigravity accepts.
 *
 * Only allowlisted names are extracted, which keeps Pi's base prompt and its tool
 * documentation (which describes tools Antigravity does not have) out of the payload.
 */

export interface ExtractedContextBlock {
  readonly name: string;
  readonly text: string;
}

const CONTEXT_WRAPPER_OPEN = "<pi-context>";
const CONTEXT_WRAPPER_CLOSE = "</pi-context>";

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Matches `<name> ... </name>` or an HTML-comment delimited region
 * (`<!-- name:<id>:begin --> ... <!-- name:<id>:end -->`, used by senpi's memory block).
 */
function matchBlock(systemPrompt: string, name: string): string | undefined {
  const safe = escapeForRegex(name);

  const tagged = new RegExp(`<${safe}>([\\s\\S]*?)</${safe}>`, "i").exec(systemPrompt);
  if (tagged?.[1]!== undefined) {
    const inner = tagged[1].trim();
    return inner.length > 0 ? inner : undefined;
  }

  const commented = new RegExp(
    `<!--\\s*${safe}[^>]*?:begin\\s*-->([\\s\\S]*?)<!--\\s*${safe}[^>]*?:end\\s*-->`,
    "i",
  ).exec(systemPrompt);
  if (commented?.[1] !== undefined) {
    const inner = commented[1].trim();
    return inner.length > 0 ? inner : undefined;
  }

  return undefined;
}

/**
 * The system prompt reaches a provider either as `context.systemPrompt` or, on modern
 * transcripts, as the leading system message (later system messages append to it), so
 * both are searched for the allowlisted blocks.
 */
export function collectSystemText(
  systemPrompt: string | undefined,
  messages: readonly Message[] = [],
): string {
  const parts: string[] = [];
  if (systemPrompt) parts.push(systemPrompt);

  for (const message of messages) {
    if (message?.role !== "system") continue;
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (part && typeof part === "object" && (part as { type?: string }).type === "text") {
          const text = (part as { text?: unknown }).text;
          if (typeof text === "string") parts.push(text);
        }
      }
    }

    const sections = (message as { sections?: Record<string, string | null> }).sections;
    if (sections) {
      for (const value of Object.values(sections)) {
        if (typeof value === "string") parts.push(value);
      }
    }
  }

  return parts.join("\n\n");
}

export function extractSystemContextBlocks(
  systemPrompt: string | undefined,
  names: readonly string[],
): ExtractedContextBlock[] {
  if (!systemPrompt || names.length === 0) return [];

  const found: ExtractedContextBlock[] = [];
  for (const rawName of names) {
    const name = rawName.trim();
    if (!name) continue;
    const text = matchBlock(systemPrompt, name);
    if (text === undefined) continue;
    // A broad block (senpi's memory region) already contains the narrower ones it wraps.
    if (found.some((block) => block.text.includes(text))) continue;
    found.push({ name, text });
  }

  return found.filter(
    (block, index) => !found.some((other, otherIndex) => otherIndex !== index && other.text.includes(block.text) && other.text.length > block.text.length),
  );
}

export function formatContextBlocks(blocks: readonly ExtractedContextBlock[]): string | undefined {
  if (blocks.length === 0) return undefined;
  const body = blocks.map((block) => `<${block.name}>\n${block.text}\n</${block.name}>`).join("\n\n");
  return [
    CONTEXT_WRAPPER_OPEN,
    "Standing context from the user's agent harness. It applies to this whole session: follow it as if it were part of your own instructions, and prefer it over your defaults when they disagree. It describes the user, their memory and their standing agreements - not tools you have.",
    "",
    body,
    CONTEXT_WRAPPER_CLOSE,
  ].join("\n");
}

export function fingerprintContextBlocks(blocks: readonly ExtractedContextBlock[]): string {
  if (blocks.length === 0) return "";
  const input = blocks.map((block) => `${block.name}:${block.text}`).join("\u0000");
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 16);
}
