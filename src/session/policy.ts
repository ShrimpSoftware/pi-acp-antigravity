import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { BridgeError } from "../types.js";

export type StreamKind = "main" | "auxiliary" | undefined;

export interface StreamPolicyDecision {
  allowed: boolean;
  reason?: string;
  error?: BridgeError;
}

/**
 * Enforces Google Antigravity ToS Section 6(b): Antigravity must not be used as a raw
 * stateless inference backend for auxiliary Pi requests (compaction summaries, title
 * generation, recaps, one-off toolless completions).
 *
 * Pi 1.8+ explicitly sets `options.streamKind = "main"` on primary agent-loop turns
 * and `"auxiliary"` on auxiliary requests. If `streamKind` is absent (older Pi hosts),
 * we allow only when a real `sessionId` is present and fail-closed otherwise.
 */
export function evaluateStreamPolicy(
  options: (SimpleStreamOptions & { streamKind?: StreamKind }) | undefined,
): StreamPolicyDecision {
  const kind = options?.streamKind;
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

  return { allowed: true };
}
