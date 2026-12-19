import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AcpMcpServerHttp } from "../acp/protocol.js";
import type { BridgeLogger } from "../diagnostics/logger.js";
import { MCP_BRIDGE_SERVER_NAME } from "../types.js";
import type { ProjectedBridgeTool } from "./classifier.js";
import { formatValidationError, validateToolArgs } from "./schema.js";

export interface McpToolResultBlock {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface McpCallToolResult {
  content: McpToolResultBlock[];
  isError?: boolean;
}

export interface McpToolInvocation {
  readonly callId: string;
  readonly mcpName: string;
  readonly piName: string;
  readonly arguments: Record<string, unknown>;
  readonly epoch: number;
  readonly signal: AbortSignal;
  /**
   * `_meta["antigravity.google/conversation_id"]`: the conversation that made the call.
   * A native agy subagent has its own, distinct from the ACP session it was started in.
   */
  readonly conversationId?: string;
}

export interface HybridMcpServerOptions {
  preDetachMs: number;
  progressIntervalMs: number;
  logger?: BridgeLogger;
  /** MCP `initialize.instructions`: how the host should prefer these tools. */
  instructions?: string;
  onToolCall: (invocation: McpToolInvocation) => Promise<McpCallToolResult>;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const ALLOWED_HOSTS = /^127\.0\.0\.1(?::\d+)?$|^localhost(?::\d+)?$|^\[::1\](?::\d+)?$/i;

function timingSafeBearerMatch(header: string | undefined, expected: Buffer): boolean {
  if (!header) return false;
  const actual = Buffer.from(header, "utf8");
  return actual.byteLength === expected.byteLength && crypto.timingSafeEqual(actual, expected);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("MCP request body exceeds 4 MiB limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = chunks.length === 1 ? chunks[0]!.toString("utf8") : Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function makeToolError(text: string): McpCallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/**
 * Zero-dependency loopback Streamable HTTP MCP server for Hybrid (`1A`) Pi tool bridging.
 *
 * Security & Reliability Guarantees:
 * - Strictly bound to `127.0.0.1:0` (ephemeral OS port).
 * - Per-instance 256-bit random Bearer token verified via `crypto.timingSafeEqual`.
 * - Rejects non-loopback `Host` headers (prevents DNS-rebinding attacks).
 * - Validates incoming `tools/call` arguments against the original Pi JSON Schema at the
 *   boundary so Antigravity self-heals invalid arguments inside the same ACP turn.
 * - Announcement Waiter epoch rejects stale/crosstalk calls when no turn is accepting tools.
 * - Streams `notifications/progress` over SSE when `_meta.progressToken` is supplied.
 * - Enforces a 165s pre-detach guard ahead of Antigravity's 180s hard MCP deadline so
 *   long-running tools never kill the ACP turn.
 */
export class HybridMcpServer {
  private readonly server: http.Server;
  private readonly bearerToken: string;
  private readonly expectedAuthHeader: Buffer;
  private readonly logger?: BridgeLogger;
  private port = 0;
  private started = false;
  private closed = false;
  private toolsByMcpName = new Map<string, ProjectedBridgeTool>();
  private orderedTools: ProjectedBridgeTool[] = [];
  private activeEpoch = 0;
  private acceptingCalls = false;

  constructor(private readonly options: HybridMcpServerOptions) {
    this.logger = options.logger;
    this.bearerToken = crypto.randomBytes(32).toString("hex");
    this.expectedAuthHeader = Buffer.from(`Bearer ${this.bearerToken}`, "utf8");
    this.server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  get isStarted(): boolean {
    return this.started && !this.closed;
  }

  get currentEpoch(): number {
    return this.activeEpoch;
  }

  setTools(tools: readonly ProjectedBridgeTool[]): void {
    this.orderedTools = [...tools];
    this.toolsByMcpName = new Map(tools.map((t) => [t.mcpName, t]));
  }

  /**
   * Announcement Waiter: opens a new turn epoch so only calls arriving during an active
   * announced turn are dispatched into the TurnCoordinator.
   */
  beginTurnEpoch(): number {
    this.activeEpoch += 1;
    this.acceptingCalls = true;
    return this.activeEpoch;
  }

  endTurnEpoch(epoch: number): void {
    if (this.activeEpoch === epoch) {
      this.acceptingCalls = false;
    }
  }

  toAcpServerConfig(): AcpMcpServerHttp {
    return {
      type: "http",
      name: MCP_BRIDGE_SERVER_NAME,
      url: this.url,
      headers: [{ name: "Authorization", value: `Bearer ${this.bearerToken}` }],
    };
  }

  async start(): Promise<void> {
    if (this.started) return;
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off("error", onError);
        const addr = this.server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Failed to resolve loopback MCP server port"));
          return;
        }
        this.port = addr.port;
        this.started = true;
        this.server.unref();
        this.logger?.debug("mcp.started", `Loopback MCP server listening on 127.0.0.1:${this.port}`);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(0, "127.0.0.1");
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.acceptingCalls = false;
    if (!this.started) return;
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = req.headers.host;
    if (!host || !ALLOWED_HOSTS.test(host)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden host" }));
      return;
    }

    if (!timingSafeBearerMatch(req.headers.authorization, this.expectedAuthHeader)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    const reqPath = (req.url ?? "/").split("?")[0];
    if (reqPath !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    // Streamable HTTP GET / DELETE compatibility
    if (req.method === "GET") {
      res.writeHead(405, { allow: "POST, DELETE" });
      res.end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST, DELETE" });
      res.end();
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : "Invalid JSON" },
        }),
      );
      return;
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid JSON-RPC request" },
        }),
      );
      return;
    }

    const rpc = body as { id?: number | string | null; method?: string; params?: unknown };

    // Notification (no id) -> 202 Accepted
    if (rpc.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    const id = rpc.id;
    const method = rpc.method ?? "";
    const params = (rpc.params && typeof rpc.params === "object"
      ? rpc.params
      : {}) as Record<string, unknown>;

    if (method === "initialize") {
      const protocolVersion =
        typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-03-26";
      this.sendJsonRpcResult(res, id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: MCP_BRIDGE_SERVER_NAME,
          version: "0.1.0",
        },
        ...(this.options.instructions ? { instructions: this.options.instructions } : {}),
      });
      return;
    }

    if (method === "ping") {
      this.sendJsonRpcResult(res, id, {});
      return;
    }

    if (method === "tools/list") {
      this.sendJsonRpcResult(res, id, {
        tools: this.orderedTools.map((t) => ({
          name: t.mcpName,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });
      return;
    }

    if (method === "tools/call") {
      await this.handleToolsCall(req, res, id, params);
      return;
    }

    this.sendJsonRpcError(res, id, -32601, `Method not found: ${method}`);
  }

  private async handleToolsCall(
    req: IncomingMessage,
    res: ServerResponse,
    id: number | string | null,
    params: Record<string, unknown>,
  ): Promise<void> {
    const mcpName = typeof params.name === "string" ? params.name : "";
    const tool = this.toolsByMcpName.get(mcpName);
    if (!tool) {
      this.sendJsonRpcResult(res, id, makeToolError(`Unknown Pi bridge tool: "${mcpName}"`));
      return;
    }

    const rawArgs = params.arguments === undefined ? {} : params.arguments;
    if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
      this.sendJsonRpcResult(
        res,
        id,
        makeToolError(`Arguments for ${mcpName} must be a JSON object.`),
      );
      return;
    }
    const args = rawArgs as Record<string, unknown>;

    // Boundary schema pre-validation so Antigravity self-heals inside the same turn
    const issues = validateToolArgs(tool.originalSchema, args);
    if (issues.length > 0) {
      this.sendJsonRpcResult(
        res,
        id,
        makeToolError(formatValidationError(mcpName, tool.inputSchema, issues)),
      );
      return;
    }

    // Announcement Waiter check: reject stale/crosstalk calls outside an active turn
    if (!this.acceptingCalls || this.closed) {
      this.sendJsonRpcResult(
        res,
        id,
        makeToolError(
          `Pi bridge is not accepting tool calls right now (stale turn epoch). Retry in an active turn.`,
        ),
      );
      return;
    }

    const epoch = this.activeEpoch;
    const abortController = new AbortController();
    const onReqClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    req.once("close", onReqClose);

    const meta =
      params._meta && typeof params._meta === "object"
        ? (params._meta as Record<string, unknown>)
        : undefined;
    const progressToken = meta?.progressToken;
    const wantsSse =
      (req.headers.accept ?? "").includes("text/event-stream") &&
      (typeof progressToken === "string" || typeof progressToken === "number");

    let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
    let preDetachTimer: ReturnType<typeof setTimeout> | undefined;

    if (wantsSse) {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      let seq = 0;
      const sendProgress = () => {
        if (res.writableEnded || abortController.signal.aborted) return;
        const note = {
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: {
            progressToken,
            progress: ++seq,
            message: `Executing Pi tool ${tool.piName}`,
          },
        };
        res.write(`event: message\ndata: ${JSON.stringify(note)}\n\n`);
      };
      sendProgress();
      keepaliveTimer = setInterval(sendProgress, this.options.progressIntervalMs);
      keepaliveTimer.unref?.();
    }

    const callId = `mcp_${crypto.randomUUID()}`;

    try {
      const conversationId = meta?.["antigravity.google/conversation_id"];
      const invocationPromise = this.options.onToolCall({
        callId,
        mcpName: tool.mcpName,
        piName: tool.piName,
        arguments: args,
        epoch,
        signal: abortController.signal,
        ...(typeof conversationId === "string" && conversationId ? { conversationId } : {}),
      });

      const preDetachPromise = new Promise<McpCallToolResult>((resolve) => {
        preDetachTimer = setTimeout(() => {
          this.logger?.warn(
            "mcp.pre_detach",
            `Pi tool ${tool.piName} exceeded ${this.options.preDetachMs}ms pre-detach guard`,
            { callId, piName: tool.piName },
          );
          resolve(
            makeToolError(
              `Pi tool "${tool.piName}" was not completed within ${Math.round(this.options.preDetachMs / 1000)}s and has been detached ahead of Antigravity's 180s MCP timeout. It will not run, and no result will be returned for this call. Re-issue it, or run long work in the background.`,
            ),
          );
          queueMicrotask(() => abortController.abort());
          // Nobody can receive this call's result any more, so release the invocation:
          // the coordinator drops it if Pi has not started it yet.
          abortController.abort();
        }, this.options.preDetachMs);
        preDetachTimer.unref?.();
      });

      const result = await Promise.race([invocationPromise, preDetachPromise]);

      if (!res.writableEnded) {
        if (wantsSse) {
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
          res.end();
        } else {
          this.sendJsonRpcResult(res, id, result);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errResult = makeToolError(`Pi tool "${tool.piName}" failed: ${msg}`);
      if (!res.writableEnded) {
        if (wantsSse) {
          res.write(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: errResult })}\n\n`,
          );
          res.end();
        } else {
          this.sendJsonRpcResult(res, id, errResult);
        }
      }
    } finally {
      req.off("close", onReqClose);
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      if (preDetachTimer) clearTimeout(preDetachTimer);
    }
  }

  private sendJsonRpcResult(res: ServerResponse, id: number | string | null, result: unknown): void {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  private sendJsonRpcError(
    res: ServerResponse,
    id: number | string | null,
    code: number,
    message: string,
  ): void {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
  }
}
