import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { BridgeError } from "../types.js";

export type StreamKind = "main" | "auxiliary" | undefined;

export interface StreamPolicyDecision {
  allowed: boolean;
  reason?: string;
  error?: BridgeError;
}

/**
 * Keeps Antigravity out of stateless auxiliary work (compaction summaries, title
 * generation, recaps), which it must not serve.
 *
 * `streamKind` is the explicit signal, but it cannot be relied on alone: upstream Pi
 * never sets it, and senpi sets only `"main"`. Both hosts hand every summary request a
 * freshly generated `sessionId` (`options.sessionId ?? uuidv7()`), so a `sessionId` by
 * itself does not mean an interactive turn. When the host's real session id is known,
 * a mismatch identifies the request as auxiliary; when it is not, an absent
 * `streamKind` with some `sessionId` is allowed, because refusing would break every
 * main turn on a host that does not set it.
 */
export function evaluateStreamPolicy(
  options: (SimpleStreamOptions & { streamKind?: StreamKind }) | undefined,
  hostSessionId?: string,
  hostMarksMainTurns = false,
): StreamPolicyDecision {
  const kind = options?.streamKind;

  // On a host that stamps every interactive turn `streamKind: "main"` (senpi/omo), a
  // request without it is a summary. This needs nothing from the host's session id,
  // which an extension cannot always read under senpi - without it the id comparison
  // below is skipped and a summary would pass as a turn.
  if (hostMarksMainTurns && kind === undefined) {
    return {
      allowed: false,
      reason: "Host marks interactive turns streamKind='main'; this request carries none, so it is a summary",
      error: new BridgeError(
        "auxiliary_not_supported",
        "Antigravity ACP bridge does not serve stateless auxiliary requests (compaction summaries, title generation, recaps). Configure a separate API provider for auxiliary tasks.",
        { retryable: false, details: { streamKind: "absent", hostMarksMainTurns: true } },
      ),
    };
  }
  if (kind === "auxiliary") {
    return {
      allowed: false,
      reason: "Auxiliary Pi request blocked to stay compliant with Google Antigravity ToS",
      error: new BridgeError(
        "auxiliary_not_supported",
        "Antigravity ACP bridge does not serve stateless auxiliary requests (compaction summaries, title generation, recaps). Configure a separate API provider for auxiliary tasks.",
        { retryable: false, details: { streamKind: "auxiliary" } },
      ),
    };
  }

  if (kind === undefined && !options?.sessionId) {
    return {
      allowed: false,
      reason: "Stateless request without sessionId or streamKind='main' blocked",
      error: new BridgeError(
        "auxiliary_not_supported",
        "Antigravity ACP bridge requires an interactive session (streamKind='main' or sessionId). Stateless one-off calls are refused to stay within Antigravity ToS.",
        { retryable: false, details: { streamKind: "absent" } },
      ),
    };
  }

  if (kind !== "main" && hostSessionId && options?.sessionId && options.sessionId !== hostSessionId) {
    return {
      allowed: false,
      reason: "Request carries a one-off sessionId, so it is a summary rather than this session's turn",
      error: new BridgeError(
        "auxiliary_not_supported",
        "Antigravity ACP bridge does not serve stateless auxiliary requests (compaction summaries, title generation, recaps). Configure a separate API provider for auxiliary tasks.",
        { retryable: false, details: { streamKind: kind ?? "absent", sessionMismatch: true } },
      ),
    };
  }

  return { allowed: true };
}
