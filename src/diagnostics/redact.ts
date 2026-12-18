const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // Bearer / Authorization headers
  { pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, replacement: "$1[REDACTED]" },
  { pattern: /\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, replacement: "$1[REDACTED]" },
  // Google API keys & OAuth tokens
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: "[REDACTED_GOOGLE_KEY]" },
  { pattern: /\bya29\.[0-9A-Za-z_-]{20,}\b/g, replacement: "[REDACTED_OAUTH_TOKEN]" },
  // OpenAI / Anthropic / GitHub / Stripe / Slack style keys
  { pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g, replacement: "[REDACTED_API_KEY]" },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: "[REDACTED_GH_TOKEN]" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: "[REDACTED_GH_TOKEN]" },
  // JWTs (three base64url segments)
  // Lookarounds, not \b: with \b a long run of "-eyJ" makes the engine retry every
  // position quadratically (128 KiB measured at ~1s with the event loop blocked).
  {
    pattern:
      /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g,
    replacement: "[REDACTED_JWT]",
  },
  // Generic secret assignments like token=..., api_key: "...", password=...
  {
    pattern: /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret|authorization)\s*([:=]\s*["']?)([^\s"',;}{]{8,})/gi,
    replacement: "$1$2[REDACTED]",
  },
];

// Strip ANSI escape sequences and unsafe C0 control chars while preserving \t, \n, \r
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export function stripControlChars(input: string): string {
  return input.replace(ANSI_ESCAPE, "").replace(CONTROL_CHARS, "");
}

export function redactSecrets(input: string): string {
  let out = input;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * `maxChars` is applied to the input as well: redaction is a full scan, so letting an
 * unbounded frame through means scanning megabytes before the result is trimmed anyway.
 */
export function sanitizeText(input: unknown, maxChars?: number): string {
  const text = asText(input);
  const bounded =
    maxChars !== undefined && text.length > maxChars * 4 ? text.slice(0, maxChars * 4) : text;
  const cleaned = redactSecrets(stripControlChars(bounded));
  if (maxChars !== undefined && cleaned.length > maxChars) {
    return `${cleaned.slice(0, Math.max(0, maxChars - 3))}...`;
  }
  return cleaned;
}

/** Frames from the agent are untrusted data, so every sanitizer entry point is total. */
function asText(input: unknown): string {
  if (typeof input === "string") return input;
  if (input === undefined || input === null) return "";
  if (typeof input === "number" || typeof input === "boolean") return String(input);
  try {
    return JSON.stringify(input) ?? "";
  } catch {
    return "";
  }
}

export function sanitizeOneLine(input: unknown, maxChars = 160): string {
  return sanitizeText(asText(input).replace(/\s+/g, " ").trim(), maxChars);
}

export function truncateUtf8(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean; originalBytes: number } {
  const originalBytes = Buffer.byteLength(text, "utf8");
  if (originalBytes <= maxBytes) {
    return { text, truncated: false, originalBytes };
  }
  const notice = `\n... [truncated ${originalBytes - maxBytes} bytes]`;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(notice, "utf8"));
  let buf = Buffer.from(text, "utf8").subarray(0, budget);
  // Avoid cutting in the middle of a multi-byte UTF-8 sequence
  while (buf.length > 0 && (buf[buf.length - 1]! & 0xc0) === 0x80) {
    buf = buf.subarray(0, buf.length - 1);
  }
  if (buf.length > 0) {
    const last = buf[buf.length - 1]!;
    if (last >= 0xc0) {
      buf = buf.subarray(0, buf.length - 1);
    }
  }
  return {
    text: buf.toString("utf8") + notice,
    truncated: true,
    originalBytes,
  };
}

export function redactUnknown(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[max-depth]";
  if (typeof value === "string") return sanitizeText(value, 2000);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactUnknown(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (/^(authorization|cookie|token|secret|password|api[_-]?key|refresh|access)$/i.test(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = redactUnknown(val, depth + 1);
    }
  }
  return out;
}
