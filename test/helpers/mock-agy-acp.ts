import { PassThrough } from "node:stream";
import { BoundedNdjsonReader, encodeNdjsonFrame } from "../../src/acp/bounded-stream.js";
import type {
  AcpAvailableModel,
  AcpConfigOption,
  AcpCreateElicitationParams,
  AcpCreateElicitationResult,
  AcpInitializeResult,
  AcpMcpServerHttp,
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
  AcpSessionForkParams,
  AcpSessionNewParams,
  AcpSessionPromptParams,
  AcpSessionPromptResult,
  AcpSessionResumeParams,
  AcpSessionStateResult,
  AcpSessionUpdate,
  AcpSetConfigOptionParams,
  JsonRpcMessage,
  JsonRpcRequest,
  JsonRpcResponse,
} from "../../src/acp/protocol.js";
import { AcpClient, type AcpClientHandlers } from "../../src/acp/client.js";

export interface MockSessionRecord {
  sessionId: string;
  cwd: string;
  mcpServers: AcpMcpServerHttp[];
  model: string;
  thoughtLevel: string;
  mode: string;
  closed: boolean;
  parentSessionId?: string;
}

export interface MockPromptContext {
  session: MockSessionRecord;
  params: AcpSessionPromptParams;
  signal: AbortSignal;
  sendUpdate: (update: AcpSessionUpdate) => void;
  requestPermission: (params: Omit<AcpRequestPermissionParams, "sessionId">) => Promise<AcpRequestPermissionResult>;
  requestElicitation: (params: Omit<AcpCreateElicitationParams, "sessionId">) => Promise<AcpCreateElicitationResult>;
  callMcpTool: (toolName: string, args: Record<string, unknown>, options?: { progressToken?: string }) => Promise<unknown>;
  listMcpTools: () => Promise<unknown>;
}

export type MockPromptHandler = (ctx: MockPromptContext) => Promise<AcpSessionPromptResult>;

const DEFAULT_AVAILABLE_MODELS: AcpAvailableModel[] = [
  { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
  { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
  { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
  { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
  { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
  { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
  { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
  { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
  { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
  { modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
  { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
];

function thoughtOptionsForModel(model: string): Array<{ value: string; name: string }> {
  if (model.startsWith("gemini-pro-orchestrator")) return [];
  if (model === "gemini-4-neon" || model === "gemini-4-hydrogen") {
    return [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra" },
    ];
  }
  return [
    { value: "low", name: "Low" },
    { value: "medium", name: "Medium" },
    { value: "high", name: "High" },
  ];
}

function buildConfigOptions(session: MockSessionRecord): AcpConfigOption[] {
  const options: AcpConfigOption[] = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: session.model,
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
      ],
    },
  ];
  const thoughts = thoughtOptionsForModel(session.model);
  if (thoughts.length > 0) {
    options.push({
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: thoughts.some((t) => t.value === session.thoughtLevel)
        ? session.thoughtLevel
        : "high",
      options: thoughts,
    });
  }
  options.push({
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: session.mode,
    options: [
      { value: "default", name: "Default" },
      { value: "accept-edits", name: "Accept edits" },
      { value: "auto", name: "Auto" },
      { value: "plan", name: "Plan" },
    ],
  });
  return options;
}

function contextSizeForModel(model: string): number {
  return model.startsWith("claude-") ? 1_000_000 : 1_048_576;
}

/**
 * In-memory scripted mock `agy acp --process-per-session` server faithful to `agy 1.5.32`.
 * Reproduces real `agy 1.5.32` behaviors including `session/fork` resetting config defaults,
 * `usage_update` context window announcements, HTTP Streamable MCP calls, permissions, and cancel.
 */
export class MockAgyAcpServer {
  readonly clientToServer = new PassThrough();
  readonly serverToClient = new PassThrough();
  readonly sessions = new Map<string, MockSessionRecord>();
  readonly receivedMethods: Array<{ method: string; params: unknown }> = [];

  private nextSessionSeq = 1;
  private nextServerReqId = 10_000;
  private readonly pendingServerRequests = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private readonly activePromptAborts = new Map<string, AbortController>();
  private promptHandler: MockPromptHandler;
  private readonly reader: BoundedNdjsonReader;
  private authErrorOnInitialize = false;

  constructor(options: { onPrompt?: MockPromptHandler; authErrorOnInitialize?: boolean } = {}) {
    this.promptHandler =
      options.onPrompt ??
      (async ({ sendUpdate }) => {
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ok" },
        });
        return { stopReason: "end_turn" };
      });
    this.authErrorOnInitialize = options.authErrorOnInitialize ?? false;

    this.reader = new BoundedNdjsonReader({
      onMessage: (msg) => this.handleClientMessage(msg),
      onError: () => undefined,
    });
    this.clientToServer.on("data", (chunk: Buffer) => this.reader.push(chunk));
  }

  setPromptHandler(handler: MockPromptHandler): void {
    this.promptHandler = handler;
  }

  createClient(handlers?: AcpClientHandlers): AcpClient {
    return new AcpClient({
      input: this.serverToClient,
      output: this.clientToServer,
      handlers,
    });
  }

  emitRawLine(line: string): void {
    this.serverToClient.write(`${line}\n`);
  }

  crash(): void {
    this.serverToClient.end();
  }

  private send(message: JsonRpcMessage): void {
    this.serverToClient.write(encodeNdjsonFrame(message));
  }

  private sendServerRequest<T>(method: string, params: unknown): Promise<T> {
    const id = this.nextServerReqId++;
    return new Promise<T>((resolve, reject) => {
      this.pendingServerRequests.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private buildSessionState(session: MockSessionRecord): AcpSessionStateResult {
    return {
      sessionId: session.sessionId,
      models: {
        availableModels: DEFAULT_AVAILABLE_MODELS,
        currentModelId: session.model.startsWith("gemini-pro-orchestrator")
          ? session.model
          : `${session.model}-${session.thoughtLevel}`,
      },
      modes: {
        currentModeId: session.mode,
        availableModes: [
          { id: "default", name: "Default" },
          { id: "accept-edits", name: "Accept edits" },
          { id: "auto", name: "Auto" },
          { id: "plan", name: "Plan" },
        ],
      },
      configOptions: buildConfigOptions(session),
      _meta: {
        antigravity: {
          tier: { id: "g1-ultra-tier", name: "Google AI Ultra", upgradeUri: "" },
        },
      },
    };
  }

  private handleClientMessage(message: JsonRpcMessage): void {
    // Response to server-initiated request
    if ("id" in message && !("method" in message)) {
      const resp = message as JsonRpcResponse;
      if (typeof resp.id !== "number") return;
      const pending = this.pendingServerRequests.get(resp.id);
      if (!pending) return;
      this.pendingServerRequests.delete(resp.id);
      if (resp.error) pending.reject(new Error(resp.error.message));
      else pending.resolve(resp.result);
      return;
    }

    if (!("method" in message)) return;
    const method = message.method;
    const params = message.params;
    this.receivedMethods.push({ method, params });

    if (method === "session/cancel") {
      const sid = (params as { sessionId?: string } | undefined)?.sessionId;
      if (sid) this.activePromptAborts.get(sid)?.abort();
      return;
    }

    if (!("id" in message)) return;
    const req = message as JsonRpcRequest;
    void this.handleClientRequest(req);
  }

  private async handleClientRequest(req: JsonRpcRequest): Promise<void> {
    try {
      switch (req.method) {
        case "initialize": {
          if (this.authErrorOnInitialize) {
            this.send({
              jsonrpc: "2.0",
              id: req.id,
              error: { code: -32001, message: "Authentication required" },
            });
            return;
          }
          const result: AcpInitializeResult = {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true, audio: true, embeddedContext: true },
              sessionCapabilities: {
                resume: {},
                close: {},
                load: {},
                list: {},
                additionalDirectories: {},
                fork: {},
              },
              mcpCapabilities: { http: true },
              auth: { logout: {} },
              _meta: { antigravity: { tier: true, autoReview: true, turnUsage: true } },
            },
            agentInfo: { name: "Antigravity ACP Server", version: "1.6.0-mock" },
            authMethods: [{ id: "oauth-personal", name: "Continue with Google" }],
          };
          this.send({ jsonrpc: "2.0", id: req.id, result });
          return;
        }

        case "session/new": {
          const p = req.params as AcpSessionNewParams;
          const sessionId = `mock-session-${this.nextSessionSeq++}`;
          const session: MockSessionRecord = {
            sessionId,
            cwd: p.cwd,
            mcpServers: p.mcpServers ?? [],
            model: "gemini-4-neon",
            thoughtLevel: "high",
            mode: "default",
            closed: false,
          };
          this.sessions.set(sessionId, session);
          this.send({ jsonrpc: "2.0", id: req.id, result: this.buildSessionState(session) });
          this.send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "usage_update",
                used: 0,
                size: contextSizeForModel(session.model),
              },
            },
          });
          return;
        }

        case "session/resume": {
          const p = req.params as AcpSessionResumeParams;
          const existing = this.sessions.get(p.sessionId);
          if (!existing) {
            this.send({
              jsonrpc: "2.0",
              id: req.id,
              error: { code: -32002, message: `Unknown session: ${p.sessionId}` },
            });
            return;
          }
          existing.closed = false;
          existing.cwd = p.cwd;
          existing.mcpServers = p.mcpServers ?? existing.mcpServers;
          this.send({ jsonrpc: "2.0", id: req.id, result: this.buildSessionState(existing) });
          return;
        }

        case "session/fork": {
          const p = req.params as AcpSessionForkParams;
          const parent = this.sessions.get(p.sessionId);
          if (!parent) {
            this.send({
              jsonrpc: "2.0",
              id: req.id,
              error: { code: -32002, message: `Unknown session to fork: ${p.sessionId}` },
            });
            return;
          }
          // Faithfully mirrors real agy 1.5.32 behavior: fork resets model/thoughtLevel/mode to defaults!
          const sessionId = `mock-session-${this.nextSessionSeq++}`;
          const forked: MockSessionRecord = {
            sessionId,
            cwd: p.cwd,
            mcpServers: p.mcpServers ?? [],
            model: "gemini-4-neon",
            thoughtLevel: "high",
            mode: "default",
            closed: false,
            parentSessionId: parent.sessionId,
          };
          this.sessions.set(sessionId, forked);
          this.send({ jsonrpc: "2.0", id: req.id, result: this.buildSessionState(forked) });
          return;
        }

        case "session/close": {
          const p = req.params as { sessionId: string };
          const existing = this.sessions.get(p.sessionId);
          if (existing) existing.closed = true;
          this.send({ jsonrpc: "2.0", id: req.id, result: {} });
          return;
        }

        case "session/set_config_option": {
          const p = req.params as AcpSetConfigOptionParams;
          const session = this.sessions.get(p.sessionId);
          if (!session) {
            this.send({
              jsonrpc: "2.0",
              id: req.id,
              error: { code: -32002, message: `Unknown session: ${p.sessionId}` },
            });
            return;
          }
          if (p.configId === "model") session.model = p.value;
          else if (p.configId === "thought_level") session.thoughtLevel = p.value;
          else if (p.configId === "mode") session.mode = p.value;
          const configOptions = buildConfigOptions(session);
          this.send({ jsonrpc: "2.0", id: req.id, result: { configOptions } });
          this.send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: session.sessionId,
              update: { sessionUpdate: "config_option_update", configOptions },
            },
          });
          if (p.configId === "model") {
            this.send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: session.sessionId,
                update: {
                  sessionUpdate: "usage_update",
                  used: 0,
                  size: contextSizeForModel(session.model),
                },
              },
            });
          }
          return;
        }

        case "session/prompt": {
          const p = req.params as AcpSessionPromptParams;
          const session = this.sessions.get(p.sessionId);
          if (!session) {
            this.send({
              jsonrpc: "2.0",
              id: req.id,
              error: { code: -32002, message: `Unknown session: ${p.sessionId}` },
            });
            return;
          }
          const abortController = new AbortController();
          this.activePromptAborts.set(session.sessionId, abortController);
          try {
            const result = await this.promptHandler({
              session,
              params: p,
              signal: abortController.signal,
              sendUpdate: (update) => {
                this.send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: { sessionId: session.sessionId, update },
                });
              },
              requestPermission: (perm) =>
                this.sendServerRequest<AcpRequestPermissionResult>("session/request_permission", {
                  ...perm,
                  sessionId: session.sessionId,
                }),
              requestElicitation: (elicit) =>
                this.sendServerRequest<AcpCreateElicitationResult>("elicitation/create", {
                  ...elicit,
                  sessionId: session.sessionId,
                }),
              listMcpTools: () => this.mcpJsonRpc(session, "tools/list", {}),
              callMcpTool: (toolName, args, opts) =>
                this.mcpJsonRpc(session, "tools/call", {
                  name: toolName,
                  arguments: args,
                  ...(opts?.progressToken ? { _meta: { progressToken: opts.progressToken } } : {}),
                }),
            });
            this.send({ jsonrpc: "2.0", id: req.id, result });
          } finally {
            this.activePromptAborts.delete(session.sessionId);
          }
          return;
        }

        default: {
          this.send({
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32601, message: `Method not found: ${req.method}` },
          });
        }
      }
    } catch (err) {
      this.send({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  private async mcpJsonRpc(
    session: MockSessionRecord,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    const server = session.mcpServers[0];
    if (!server) throw new Error("No MCP server attached to mock session");
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    for (const h of server.headers ?? []) {
      headers[h.name] = h.value;
    }
    const res = await fetch(server.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
    });
    if (!res.ok) {
      throw new Error(`MCP HTTP ${res.status}: ${await res.text()}`);
    }
    const contentType = res.headers.get("content-type") ?? "";
    const text = await res.text();
    if (contentType.includes("text/event-stream")) {
      // Parse SSE events and return the final JSON-RPC response payload
      const dataLines = text
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .filter(Boolean);
      for (let i = dataLines.length - 1; i >= 0; i--) {
        const parsed = JSON.parse(dataLines[i]!) as JsonRpcResponse;
        if ("id" in parsed && (parsed.result !== undefined || parsed.error !== undefined)) {
          if (parsed.error) throw new Error(parsed.error.message);
          return parsed.result;
        }
      }
      throw new Error("No JSON-RPC response in SSE stream");
    }
    const parsed = JSON.parse(text) as JsonRpcResponse;
    if (parsed.error) throw new Error(parsed.error.message);
    return parsed.result;
  }
}
