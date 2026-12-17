import {
  appendAssistantMessageDiagnostic,
  createAssistantMessageDiagnostic,
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type JsonObject,
  type Model,
  type StopReason,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { BridgeError } from "../types.js";

export interface PiEventWriterOptions {
  model: Model<Api>;
  responseId?: string;
  providerThinkingLevel?: string;
}

/**
 * Strictly manages one Pi `AssistantMessageEventStream` slice.
 * Hard invariant: `thinking()` is ONLY ever called with real `agent_thought_chunk`
 * deltas from Antigravity - NEVER with synthetic tool logs or plan prose.
 */
export class PiEventWriter {
  readonly stream: AssistantMessageEventStream;
  readonly message: AssistantMessage;

  private started = false;
  private closed = false;
  private openBlock: { type: "thinking" | "text"; index: number } | undefined;

  constructor(options: PiEventWriterOptions) {
    this.stream = createAssistantMessageEventStream();
    this.message = {
      role: "assistant",
      content: [],
      api: options.model.api,
      provider: options.model.provider,
      model: options.model.id,
      ...(options.responseId ? { responseId: options.responseId } : {}),
      ...(options.providerThinkingLevel ? { providerThinkingLevel: options.providerThinkingLevel } : {}),
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "pending",
      timestamp: Date.now(),
    };
  }

  get isFinished(): boolean {
    return this.closed;
  }

  get hasContent(): boolean {
    return this.message.content.length > 0;
  }

  setResponseId(responseId: string): void {
    this.message.responseId = responseId;
  }

  setProviderThinkingLevel(level: string | undefined): void {
    if (level) {
      this.message.providerThinkingLevel = level;
    }
  }

  updateUsage(partial: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
  }): void {
    if (partial.input !== undefined) this.message.usage.input = partial.input;
    if (partial.output !== undefined) this.message.usage.output = partial.output;
    if (partial.cacheRead !== undefined) this.message.usage.cacheRead = partial.cacheRead;
    if (partial.cacheWrite !== undefined) this.message.usage.cacheWrite = partial.cacheWrite;
    if (partial.totalTokens !== undefined) {
      this.message.usage.totalTokens = partial.totalTokens;
    } else {
      this.message.usage.totalTokens =
        this.message.usage.input +
        this.message.usage.output +
        this.message.usage.cacheRead +
        this.message.usage.cacheWrite;
    }
  }

  ensureStarted(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.stream.push({ type: "start", partial: this.message });
  }

  thinking(delta: string): void {
    if (this.closed || delta.length === 0) return;
    this.ensureStarted();
    if (this.openBlock && this.openBlock.type !== "thinking") {
      this.closeOpenBlock();
    }
    if (!this.openBlock) {
      const index = this.message.content.length;
      const block: ThinkingContent = { type: "thinking", thinking: "" };
      this.message.content.push(block);
      this.openBlock = { type: "thinking", index };
      this.stream.push({ type: "thinking_start", contentIndex: index, partial: this.message });
    }
    const block = this.message.content[this.openBlock.index] as ThinkingContent;
    block.thinking += delta;
    this.stream.push({
      type: "thinking_delta",
      contentIndex: this.openBlock.index,
      delta,
      partial: this.message,
    });
  }

  text(delta: string): void {
    if (this.closed || delta.length === 0) return;
    this.ensureStarted();
    if (this.openBlock && this.openBlock.type !== "text") {
      this.closeOpenBlock();
    }
    if (!this.openBlock) {
      const index = this.message.content.length;
      const block: TextContent = { type: "text", text: "" };
      this.message.content.push(block);
      this.openBlock = { type: "text", index };
      this.stream.push({ type: "text_start", contentIndex: index, partial: this.message });
    }
    const block = this.message.content[this.openBlock.index] as TextContent;
    block.text += delta;
    this.stream.push({
      type: "text_delta",
      contentIndex: this.openBlock.index,
      delta,
      partial: this.message,
    });
  }

  toolCall(id: string, name: string, args: Record<string, unknown>): void {
    if (this.closed) return;
    this.ensureStarted();
    this.closeOpenBlock();
    const index = this.message.content.length;
    const jsonArgs = JSON.parse(JSON.stringify(args ?? {})) as JsonObject;
    const call: ToolCall = {
      type: "toolCall",
      id,
      name,
      arguments: jsonArgs,
    };
    this.message.content.push(call);
    this.stream.push({ type: "toolcall_start", contentIndex: index, partial: this.message });
    this.stream.push({
      type: "toolcall_delta",
      contentIndex: index,
      delta: JSON.stringify(jsonArgs),
      partial: this.message,
    });
    this.stream.push({
      type: "toolcall_end",
      contentIndex: index,
      toolCall: call,
      partial: this.message,
    });
  }

  addDiagnostic(type: string, error: unknown, details?: JsonObject): void {
    appendAssistantMessageDiagnostic(
      this.message,
      createAssistantMessageDiagnostic(type, error, details),
    );
  }

  done(reason: "stop" | "length" | "toolUse", rawStopReason?: string): void {
    if (this.closed) return;
    this.ensureStarted();
    this.closeOpenBlock();
    this.closed = true;
    this.message.stopReason = reason;
    if (rawStopReason) this.message.rawStopReason = rawStopReason;
    this.stream.push({ type: "done", reason, message: this.message });
    this.stream.end();
  }

  fail(error: unknown, aborted = false): void {
    if (this.closed) return;
    this.closeOpenBlock();
    this.closed = true;
    const isBridgeErr = error instanceof BridgeError;
    const isAbort = aborted || (isBridgeErr && error.code === "aborted");
    const reason: Extract<StopReason, "error" | "aborted"> = isAbort ? "aborted" : "error";
    const errMsg = error instanceof Error ? error.message : String(error);

    this.message.stopReason = reason;
    this.message.errorMessage = errMsg;
    if (isBridgeErr) {
      this.addDiagnostic(error.code, error, {
        retryable: error.retryable,
        ...(error.details ? (error.details as JsonObject) : {}),
      });
    } else if (!isAbort) {
      this.addDiagnostic("bridge_error", error);
    }

    this.stream.push({ type: "error", reason, error: this.message });
    this.stream.end();
  }

  private closeOpenBlock(): void {
    if (!this.openBlock) return;
    const { type, index } = this.openBlock;
    this.openBlock = undefined;
    if (type === "thinking") {
      const block = this.message.content[index] as ThinkingContent;
      this.stream.push({
        type: "thinking_end",
        contentIndex: index,
        content: block.thinking,
        partial: this.message,
      });
    } else {
      const block = this.message.content[index] as TextContent;
      this.stream.push({
        type: "text_end",
        contentIndex: index,
        content: block.text,
        partial: this.message,
      });
    }
  }
}
