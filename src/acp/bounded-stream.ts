import { BridgeError } from "../types.js";
import type { JsonRpcMessage } from "./protocol.js";

export const DEFAULT_MAX_FRAME_BYTES = 32 * 1024 * 1024;
const NEWLINE_BYTE = 0x0a;
const CR_BYTE = 0x0d;

export interface NdjsonReaderOptions {
  maxFrameBytes?: number;
  onMessage: (message: JsonRpcMessage) => void;
  onNonJsonLine?: (line: string) => void;
  onError: (error: BridgeError) => void;
}

/**
 * Hard-bounded NDJSON frame parser for ACP stdio streams.
 * Prevents unbounded memory growth from malformed or oversized frames,
 * decodes UTF-8 strictly, and isolates benign non-JSON startup banners
 * while rejecting corrupted JSON-RPC frames.
 */
export class BoundedNdjsonReader {
  private readonly maxFrameBytes: number;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private pending: Buffer = Buffer.alloc(0);
  private failed = false;

  constructor(private readonly options: NdjsonReaderOptions) {
    const maxBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024) {
      throw new RangeError("maxFrameBytes must be a safe integer >= 1024");
    }
    this.maxFrameBytes = maxBytes;
  }

  push(chunk: Buffer | Uint8Array): void {
    if (this.failed || chunk.byteLength === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.pending = this.pending.length === 0 ? buf : Buffer.concat([this.pending, buf]);

    let offset = 0;
    let newlineIndex: number;
    while ((newlineIndex = this.pending.indexOf(NEWLINE_BYTE, offset)) !== -1) {
      let frameEnd = newlineIndex;
      if (frameEnd > offset && this.pending[frameEnd - 1] === CR_BYTE) {
        frameEnd -= 1;
      }
      const frame = this.pending.subarray(offset, frameEnd);
      offset = newlineIndex + 1;
      if (frame.byteLength > this.maxFrameBytes) {
        this.fail(
          new BridgeError(
            "frame_too_large",
            `Inbound ACP frame (${frame.byteLength} bytes) exceeds limit of ${this.maxFrameBytes} bytes`,
          ),
        );
        return;
      }
      if (!this.processFrame(frame)) return;
    }

    const remaining = this.pending.byteLength - offset;
    if (remaining > this.maxFrameBytes) {
      this.fail(
        new BridgeError(
          "frame_too_large",
          `Unfinished ACP frame (${remaining} bytes) exceeds limit of ${this.maxFrameBytes} bytes`,
        ),
      );
      return;
    }
    if (offset > 0) {
      this.pending = remaining === 0 ? Buffer.alloc(0) : Buffer.from(this.pending.subarray(offset));
    }
  }

  flush(): void {
    if (this.failed || this.pending.byteLength === 0) return;
    let end = this.pending.byteLength;
    if (end > 0 && this.pending[end - 1] === CR_BYTE) {
      end -= 1;
    }
    const frame = this.pending.subarray(0, end);
    this.pending = Buffer.alloc(0);
    if (frame.byteLength > this.maxFrameBytes) {
      this.fail(
        new BridgeError(
          "frame_too_large",
          `Trailing ACP frame (${frame.byteLength} bytes) exceeds limit of ${this.maxFrameBytes} bytes`,
        ),
      );
      return;
    }
    this.processFrame(frame);
  }

  private processFrame(frame: Buffer): boolean {
    if (frame.byteLength === 0) return true;
    let text: string;
    try {
      text = this.decoder.decode(frame);
    } catch (cause) {
      this.fail(new BridgeError("protocol_error", "Invalid UTF-8 in ACP stdout frame", { cause }));
      return false;
    }
    const trimmed = text.trim();
    if (!trimmed) return true;

    // Benign CLI/startup banners that don't start with `{` are routed to debug logging
    // instead of crashing the connection.
    if (!trimmed.startsWith("{")) {
      this.options.onNonJsonLine?.(trimmed);
      return true;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (cause) {
      this.fail(
        new BridgeError("protocol_error", `Malformed JSON-RPC frame from agy acp: ${trimmed.slice(0, 160)}`, {
          cause,
        }),
      );
      return false;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.fail(new BridgeError("protocol_error", "ACP frame is not a JSON-RPC object"));
      return false;
    }

    const record = parsed as Record<string, unknown>;
    if (record.jsonrpc !== "2.0") {
      this.fail(
        new BridgeError(
          "protocol_error",
          `Unexpected JSON-RPC version in ACP frame: ${String(record.jsonrpc)}`,
        ),
      );
      return false;
    }

    this.options.onMessage(parsed as JsonRpcMessage);
    return true;
  }

  private fail(error: BridgeError): void {
    if (this.failed) return;
    this.failed = true;
    this.pending = Buffer.alloc(0);
    this.options.onError(error);
  }
}

export function encodeNdjsonFrame(
  message: JsonRpcMessage,
  maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
): Buffer {
  const payload = `${JSON.stringify(message)}\n`;
  const bytes = Buffer.from(payload, "utf8");
  if (bytes.byteLength > maxFrameBytes) {
    throw new BridgeError(
      "frame_too_large",
      `Outbound ACP frame (${bytes.byteLength} bytes) exceeds limit of ${maxFrameBytes} bytes`,
    );
  }
  return bytes;
}
