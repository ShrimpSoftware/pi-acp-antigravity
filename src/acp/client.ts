import type { Readable, Writable } from "node:stream";
import type { BridgeLogger } from "../diagnostics/logger.js";
import { BridgeError } from "../types.js";
import { BoundedNdjsonReader, DEFAULT_MAX_FRAME_BYTES, encodeNdjsonFrame } from "./bounded-stream.js";
import type {
  AcpCreateElicitationParams,
  AcpCreateElicitationResult,
  AcpInitializeParams,
  AcpInitializeResult,
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
  AcpSessionCancelParams,
  AcpSessionCloseParams,
  AcpSessionForkParams,
  AcpSessionNewParams,
  AcpSessionNotification,
  AcpSessionPromptParams,
  AcpSessionPromptResult,
  AcpSessionResumeParams,
  AcpSessionStateResult,
  AcpSetConfigOptionParams,
  AcpSetConfigOptionResult,
  JsonRpcMessage,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
} from "./protocol.js";

export interface AcpClientHandlers {
  onSessionUpdate?: (notification: AcpSessionNotification) => void;
  onRequestPermission?: (
    params: AcpRequestPermissionParams,
  ) => Promise<AcpRequestPermissionResult> | AcpRequestPermissionResult;
  onCreateElicitation?: (
    params: AcpCreateElicitationParams,
  ) => Promise<AcpCreateElicitationResult> | AcpCreateElicitationResult;
  onTransportError?: (error: BridgeError) => void;
  onClose?: (error?: BridgeError) => void;
}

interface PendingRpcCall {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup?: () => void;
}

export interface AcpClientOptions {
  input: Readable;
  output: Writable;
  maxFrameBytes?: number;
  logger?: BridgeLogger;
  handlers?: AcpClientHandlers;
}

/**
 * Zero-dependency, strictly typed JSON-RPC 2.0 ACP v1 client.
 * Works identically over `agy acp --process-per-session` stdio or in-memory test streams.
 */
export class AcpClient {
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpcCall>();
  private readonly reader: BoundedNdjsonReader;
  private readonly maxFrameBytes: number;
  private readonly handlers: AcpClientHandlers;
  private readonly logger?: BridgeLogger;
  private closed = false;
  private closeError?: BridgeError;

  constructor(private readonly options: AcpClientOptions) {
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.handlers = options.handlers ?? {};
    this.logger = options.logger;

    this.reader = new BoundedNdjsonReader({
      maxFrameBytes: this.maxFrameBytes,
      onMessage: (message) => this.handleIncoming(message),
      onNonJsonLine: (line) => {
        this.logger?.debug("acp.stdout.non_json", line.slice(0, 240));
      },
      onError: (error) => {
        this.logger?.error("acp.transport_error", error.message, { code: error.code });
        this.handlers.onTransportError?.(error);
        this.closeWithError(error);
      },
    });

    this.options.input.on("data", this.onData);
    this.options.input.on("end", this.onEnd);
    this.options.input.on("error", this.onStreamError);
    this.options.output.on("error", this.onStreamError);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  setHandlers(partial: Partial<AcpClientHandlers>): void {
    Object.assign(this.handlers, partial);
  }

  async initialize(
    clientInfo: { name: string; version: string },
    signal?: AbortSignal,
  ): Promise<AcpInitializeResult> {
    const params: AcpInitializeParams = {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo,
    };
    return this.request<AcpInitializeResult>("initialize", params, signal);
  }

  async sessionNew(params: AcpSessionNewParams, signal?: AbortSignal): Promise<AcpSessionStateResult> {
    return this.request<AcpSessionStateResult>("session/new", params, signal);
  }

  async sessionResume(params: AcpSessionResumeParams, signal?: AbortSignal): Promise<AcpSessionStateResult> {
    return this.request<AcpSessionStateResult>("session/resume", params, signal);
  }

  async sessionFork(params: AcpSessionForkParams, signal?: AbortSignal): Promise<AcpSessionStateResult> {
    return this.request<AcpSessionStateResult>("session/fork", params, signal);
  }

  async sessionClose(params: AcpSessionCloseParams, signal?: AbortSignal): Promise<void> {
    await this.request<unknown>("session/close", params, signal);
  }

  async setConfigOption(
    params: AcpSetConfigOptionParams,
    signal?: AbortSignal,
  ): Promise<AcpSetConfigOptionResult> {
    return this.request<AcpSetConfigOptionResult>("session/set_config_option", params, signal);
  }

  async prompt(params: AcpSessionPromptParams, signal?: AbortSignal): Promise<AcpSessionPromptResult> {
    return this.request<AcpSessionPromptResult>("session/prompt", params, signal);
  }

  cancel(params: AcpSessionCancelParams): void {
    if (this.closed) return;
    this.notify("session/cancel", params);
  }

  request<T>(method: string, params?: unknown, signal?: AbortSignal): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        this.closeError ?? new BridgeError("worker_exited", `ACP client is closed (${method})`),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(new BridgeError("aborted", `ACP request aborted (${method})`));
    }

    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<T>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      const entry: PendingRpcCall = {
        method,
        resolve: (value) => {
          cleanup();
          resolve(value as T);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        cleanup,
      };
      this.pending.set(id, entry);

      if (signal) {
        onAbort = () => {
          if (this.pending.delete(id)) {
            entry.reject(new BridgeError("aborted", `ACP request aborted (${method})`));
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      try {
        this.writeMessage(payload);
        this.logger?.debug("acp.tx.request", method, { id });
      } catch (err) {
        this.pending.delete(id);
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    const payload: JsonRpcNotification = {
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    };
    this.writeMessage(payload);
    this.logger?.debug("acp.tx.notify", method);
  }

  close(reason?: BridgeError): void {
    this.closeWithError(reason);
  }

  private writeMessage(message: JsonRpcMessage): void {
    if (this.closed) {
      throw this.closeError ?? new BridgeError("worker_exited", "ACP transport is closed");
    }
    const bytes = encodeNdjsonFrame(message, this.maxFrameBytes);
    this.options.output.write(bytes);
  }

  private handleIncoming(message: JsonRpcMessage): void {
    // 1. Response to an outbound request
    if ("id" in message && !("method" in message)) {
      const response = message as JsonRpcResponse;
      if (typeof response.id !== "number") return;
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);

      if (response.error) {
        this.logger?.warn("acp.rx.error", `${pending.method}: ${response.error.message}`, {
          code: response.error.code,
        });
        pending.reject(classifyJsonRpcError(pending.method, response.error));
      } else {
        this.logger?.debug("acp.rx.response", pending.method, { id: response.id });
        pending.resolve(response.result);
      }
      return;
    }

    // 2. Server-to-client RPC request (expects response)
    if ("id" in message && "method" in message) {
      const req = message as JsonRpcRequest;
      void this.handleServerRequest(req);
      return;
    }

    // 3. Server-to-client notification
    if ("method" in message) {
      const note = message as JsonRpcNotification;
      if (note.method === "session/update" && note.params && typeof note.params === "object") {
        // A frame whose shape we did not expect must not escape into the stream reader:
        // an uncaught throw here kills the host process and wedges the transport.
        try {
          this.handlers.onSessionUpdate?.(note.params as AcpSessionNotification);
        } catch (err) {
          this.logger?.warn(
            "acp.session_update_failed",
            err instanceof Error ? err.message : String(err),
          );
        }
      } else {
        this.logger?.debug("acp.rx.notify", note.method);
      }
    }
  }

  private async handleServerRequest(req: JsonRpcRequest): Promise<void> {
    this.logger?.debug("acp.rx.server_request", req.method, { id: req.id });
    try {
      if (req.method === "session/request_permission") {
        const result: AcpRequestPermissionResult = this.handlers.onRequestPermission
          ? await this.handlers.onRequestPermission(req.params as AcpRequestPermissionParams)
          : { outcome: { outcome: "cancelled" } };
        this.sendResponse(req.id, result);
        return;
      }

      if (req.method === "elicitation/create") {
        const result: AcpCreateElicitationResult = this.handlers.onCreateElicitation
          ? await this.handlers.onCreateElicitation(req.params as AcpCreateElicitationParams)
          : { action: "cancel" };
        this.sendResponse(req.id, result);
        return;
      }

      this.sendErrorResponse(req.id, -32601, `Unsupported client method: ${req.method}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger?.error("acp.server_request_failed", `${req.method}: ${msg}`);
      this.sendErrorResponse(req.id, -32000, msg);
    }
  }

  private sendResponse(id: number | string, result: unknown): void {
    if (this.closed) return;
    try {
      this.writeMessage({ jsonrpc: "2.0", id, result });
    } catch {
      // ignore if transport already closed
    }
  }

  private sendErrorResponse(id: number | string, code: number, message: string): void {
    if (this.closed) return;
    try {
      this.writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
    } catch {
      // ignore
    }
  }

  private readonly onData = (chunk: Buffer | Uint8Array): void => {
    this.reader.push(chunk);
  };

  private readonly onEnd = (): void => {
    this.reader.flush();
    this.closeWithError(
      new BridgeError("worker_exited", "Antigravity ACP stdio stream closed unexpectedly", {
        retryable: true,
      }),
    );
  };

  private readonly onStreamError = (err: Error): void => {
    this.closeWithError(
      new BridgeError("worker_exited", `Antigravity ACP stdio error: ${err.message}`, {
        cause: err,
        retryable: true,
      }),
    );
  };

  private closeWithError(error?: BridgeError): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error;

    this.options.input.off("data", this.onData);
    this.options.input.off("end", this.onEnd);
    this.options.input.off("error", this.onStreamError);
    this.options.output.off("error", this.onStreamError);

    const rejectErr =
      error ?? new BridgeError("worker_exited", "Antigravity ACP client closed");
    for (const [, entry] of this.pending) {
      entry.reject(rejectErr);
    }
    this.pending.clear();
    this.handlers.onClose?.(error);
  }
}

function classifyJsonRpcError(
  method: string,
  error: { code: number; message: string; data?: unknown },
): BridgeError {
  const msg = error.message || "Unknown ACP error";
  const lower = msg.toLowerCase();

  if (
    lower.includes("unauthenticated") ||
    lower.includes("not logged in") ||
    lower.includes("login required") ||
    lower.includes("authentication required") ||
    lower.includes("auth required") ||
    error.code === -32001
  ) {
    return new BridgeError(
      "auth_required",
      `Antigravity authentication required (${msg}). Run 'agy login' or '/agy login'.`,
      { retryable: false, details: { method, rpcCode: error.code } },
    );
  }

  if (
    lower.includes("resource_exhausted") ||
    lower.includes("quota") ||
    lower.includes("rate limit") ||
    lower.includes("429")
  ) {
    return new BridgeError("quota_exhausted", `Antigravity quota exhausted: ${msg}`, {
      retryable: false,
      details: { method, rpcCode: error.code },
    });
  }

  if (lower.includes("cancelled") || lower.includes("canceled") || lower.includes("aborted")) {
    return new BridgeError("aborted", msg, {
      retryable: false,
      details: { method, rpcCode: error.code },
    });
  }

  return new BridgeError("protocol_error", `ACP ${method} failed (${error.code}): ${msg}`, {
    retryable: false,
    details: { method, rpcCode: error.code, data: error.data },
  });
}
