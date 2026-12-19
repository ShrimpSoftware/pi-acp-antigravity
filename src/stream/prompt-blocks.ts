import type { Message, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { AcpContentBlock } from "../acp/protocol.js";

/**
 * Converts a single Pi `UserMessage` (text + multimodal images) into ACP `ContentBlock[]`.
 * Hard ToS invariant: NEVER embeds Pi system prompts or replays full chat history.
 */
export function userMessageToAcpBlocks(message: UserMessage): AcpContentBlock[] {
  if (typeof message.content === "string") {
    return [{ type: "text", text: message.content }];
  }

  const blocks: AcpContentBlock[] = [];
  for (const part of message.content) {
    if (part.type === "text") {
      if (part.text.length > 0) {
        blocks.push({ type: "text", text: part.text });
      }
    } else if (part.type === "image") {
      blocks.push({
        type: "image",
        data: part.data,
        mimeType: part.mimeType,
      });
    }
  }

  return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
}

export interface TailExtraction {
  /** Tool results appended after the last assistant message (for resolving parked MCP calls). */
  toolResults: ToolResultMessage[];
  /** User messages appended after the last assistant message (new prompt or live steering). */
  trailingUsers: UserMessage[];
  /** Index of the last assistant message in `messages`, or -1 if none. */
  lastAssistantIndex: number;
}

/**
 * Inspects the tail of Pi's message list after the most recent assistant message.
 * - Normal new turn: `toolResults = []`, `trailingUsers = [latestUser]`.
 * - Tool continuation slice: `toolResults = [r1, r2, ...]`, `trailingUsers = []`.
 * - Mid-turn steering slice: `toolResults = [r1, ...]`, `trailingUsers = [steerUser]`.
 */
/**
 * Recaps the host writes of history it no longer sends verbatim (compaction and branch
 * summaries). Antigravity keeps the full history server-side, so forwarding one only
 * repeats what it has - as a message the model would take for the user's.
 */
const HOST_SUMMARY_PREFIXES = [
  "The conversation history before this point was compacted into the following summary:",
  "The following is a summary of a branch that this conversation came back from:",
];

function isHostSummary(message: UserMessage): boolean {
  const content = message.content;
  const first =
    typeof content === "string"
      ? content
      : content.find((part) => part.type === "text")?.text ?? "";
  const start = first.trimStart();
  return HOST_SUMMARY_PREFIXES.some((prefix) => start.startsWith(prefix));
}

export function extractContextTail(messages: readonly Message[]): TailExtraction {
  let lastAssistantIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") {
      lastAssistantIndex = i;
      break;
    }
  }

  const toolResults: ToolResultMessage[] = [];
  const trailingUsers: UserMessage[] = [];

  for (let i = lastAssistantIndex + 1; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;
    if (msg.role === "toolResult") {
      toolResults.push(msg);
    } else if (msg.role === "user" && !isHostSummary(msg)) {
      trailingUsers.push(msg);
    }
  }

  return { toolResults, trailingUsers, lastAssistantIndex };
}

export function mergeUserMessagesToAcpBlocks(users: readonly UserMessage[]): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = [];
  for (const user of users) {
    blocks.push(...userMessageToAcpBlocks(user));
  }
  return blocks;
}
