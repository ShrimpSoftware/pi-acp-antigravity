const RETRY_SPAM_PATTERNS: readonly RegExp[] = [
  /API error\s*\(attempt\s+\d+\)[^]*?(?:RESOURCE_EXHAUSTED|code\s+429|rate[_ ]?limit|quota)/i,
  /RESOURCE_EXHAUSTED\s*\(\s*code\s*429\s*\)/i,
  /\b429\b[^.\n]{0,120}\b(?:RESOURCE_EXHAUSTED|quota exhausted|rate limit exceeded)\b/i,
  /\bRetrying\b[^.\n]{0,120}\b(?:429|RESOURCE_EXHAUSTED)\b/i,
];

const POTENTIAL_PREFIX_RE = /(?:API error|RESOURCE_EXHAUSTED|Retrying\b|\b429\b)/i;

export interface RetryGuardResult {
  /** Safe text that can be flushed downstream immediately. */
  safeText: string;
  /** Non-undefined once 429 retry-spam is detected. */
  detectedReason?: string;
}

/**
 * Streaming inline 429 / RESOURCE_EXHAUSTED retry-spam interceptor.
 * Buffers only the trailing partial line when a potential error signature begins,
 * so normal prose streams with zero perceptible latency while 429 retry loops are
 * intercepted before reaching the user's chat transcript.
 */
export class QuotaRetryGuard {
  private buffer = "";
  private tripped = false;
  private reason?: string;

  get isTripped(): boolean {
    return this.tripped;
  }

  get detectedReason(): string | undefined {
    return this.reason;
  }

  feed(delta: string): RetryGuardResult {
    if (this.tripped) {
      return { safeText: "", detectedReason: this.reason };
    }
    if (!delta) return { safeText: "" };

    const combined = this.buffer + delta;
    const match = this.matchRetrySpam(combined);
    if (match) {
      this.tripped = true;
      this.reason = match;
      this.buffer = "";
      return { safeText: "", detectedReason: match };
    }

    // If the combined text contains no suspect prefix at all, flush immediately!
    const lastNewline = combined.lastIndexOf("\n");
    const tail = lastNewline >= 0 ? combined.slice(lastNewline + 1) : combined;
    const head = lastNewline >= 0 ? combined.slice(0, lastNewline + 1) : "";

    if (!POTENTIAL_PREFIX_RE.test(tail)) {
      this.buffer = "";
      return { safeText: combined };
    }

    // Keep only the suspect trailing line (capped at 512 chars so a benign long line never stalls).
    if (tail.length > 512) {
      this.buffer = "";
      return { safeText: combined };
    }

    this.buffer = tail;
    return { safeText: head };
  }

  inspectStderrLine(line: string): string | undefined {
    if (this.tripped) return this.reason;
    const match = this.matchRetrySpam(line);
    if (match) {
      this.tripped = true;
      this.reason = match;
      this.buffer = "";
      return match;
    }
    return undefined;
  }

  flush(): string {
    if (this.tripped) {
      this.buffer = "";
      return "";
    }
    const out = this.buffer;
    this.buffer = "";
    return out;
  }

  reset(): void {
    this.buffer = "";
    this.tripped = false;
    this.reason = undefined;
  }

  private matchRetrySpam(text: string): string | undefined {
    for (const pattern of RETRY_SPAM_PATTERNS) {
      const m = text.match(pattern);
      if (m) {
        return m[0].replace(/\s+/g, " ").trim().slice(0, 240);
      }
    }
    return undefined;
  }
}
