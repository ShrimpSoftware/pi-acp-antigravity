import { describe, expect, test } from "bun:test";
import type { ExtensionContext, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import type { BridgeLogger } from "../../src/diagnostics/logger.js";
import type { Context } from "@earendil-works/pi-ai";
import {
  checkCompactionModel,
  delegateAuxiliaryStream,
  handleBeforeCompact,
  listCompactionCandidates,
  parseModelRef,
  pickCompactionModel,
  toDelegatedOptions,
} from "../../src/session/compaction.js";
import { defaultConfig } from "../../src/config.js";
import { PROVIDER_ID } from "../../src/types.js";

const openaiModel = { provider: "openai", id: "gpt-x" };

function fakeRegistry(options: { authed?: boolean; streamSimple?: unknown } = {}) {
  const models = [openaiModel, { provider: PROVIDER_ID, id: "gemini-4-neon" }];
  return {
    find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
    hasConfiguredAuth: () => options.authed ?? true,
    getAvailable: () => models,
    ...(options.streamSimple === undefined ? {} : { streamSimple: options.streamSimple }),
  };
}

function fakeContext(options: {
  provider: string;
  hasUI: boolean;
  pick?: string;
  registry?: ReturnType<typeof fakeRegistry>;
}): ExtensionContext {
  return {
    model: { provider: options.provider },
    hasUI: options.hasUI,
    modelRegistry: options.registry ?? fakeRegistry(),
    ui: { select: async () => options.pick, notify: () => undefined },
  } as unknown as ExtensionContext;
}

const event = {
  preparation: {},
  signal: new AbortController().signal,
} as unknown as SessionBeforeCompactEvent;
const logger = { warn: () => undefined } as unknown as BridgeLogger;

function deps(ref: string, saved: string[] = []) {
  return {
    getConfig: () => ({ ...defaultConfig(), compactionModel: ref }),
    saveCompactionModel: (picked: string) => saved.push(picked),
    logger,
  };
}

describe("compaction model resolution", () => {
  test("parses provider/modelId and rejects malformed refs", () => {
    expect(parseModelRef("openai/gpt-x")).toEqual({ provider: "openai", modelId: "gpt-x" });
    expect(parseModelRef("openrouter/vendor/model")).toEqual({
      provider: "openrouter",
      modelId: "vendor/model",
    });
    expect(parseModelRef("nomodel")).toBeUndefined();
    expect(parseModelRef("/x")).toBeUndefined();
    expect(parseModelRef("x/")).toBeUndefined();
  });

  test("accepts a configured non-Antigravity model and rejects every unusable one", () => {
    const registry = fakeRegistry();
    expect(checkCompactionModel(registry, "openai/gpt-x").ok).toBe(true);
    expect(checkCompactionModel(registry, "").ok).toBe(false);
    expect(checkCompactionModel(registry, `${PROVIDER_ID}/gemini-4-neon`).ok).toBe(false);
    expect(checkCompactionModel(registry, "openai/missing").ok).toBe(false);
    expect(checkCompactionModel(undefined, "openai/gpt-x").ok).toBe(false);
    expect(checkCompactionModel(fakeRegistry({ authed: false }), "openai/gpt-x").ok).toBe(false);
  });

  test("candidates never include Antigravity models", () => {
    const ctx = fakeContext({ provider: PROVIDER_ID, hasUI: false });
    expect(listCompactionCandidates(ctx).map((candidate) => candidate.ref)).toEqual(["openai/gpt-x"]);
  });

  test("picker lists every usable model with its context size, marks the current one, and returns the bare ref", async () => {
    const models = [
      { provider: PROVIDER_ID, id: "gemini-4-neon", contextWindow: 1_000_000 },
      { provider: "openai", id: "gpt-x", contextWindow: 1_000_000 },
      { provider: "anthropic", id: "haiku", contextWindow: 200_000 },
    ];
    let offered: string[] = [];
    const ctx = {
      hasUI: true,
      modelRegistry: { getAvailable: () => models },
      ui: {
        select: async (_title: string, labels: string[]) => {
          offered = labels;
          return labels[1];
        },
      },
    } as unknown as ExtensionContext;

    const picked = await pickCompactionModel(ctx, "anthropic/haiku");
    expect(offered).toEqual(["anthropic/haiku  (200K ctx, current)", "openai/gpt-x  (1M ctx)"]);
    expect(picked).toBe("openai/gpt-x");
  });
});

describe("session_before_compact hook", () => {
  test("leaves compaction to Pi when the active model is not Antigravity", async () => {
    const ctx = fakeContext({ provider: "openai", hasUI: false });
    expect(await handleBeforeCompact(event, ctx, deps(""))).toBeUndefined();
  });

  test("cancels instead of falling back to a lossy checkpoint when headless with no model", async () => {
    const ctx = fakeContext({ provider: PROVIDER_ID, hasUI: false });
    expect(await handleBeforeCompact(event, ctx, deps(""))).toEqual({ cancel: true });
  });

  test("cancels instead of falling back to Antigravity when saving the picked model throws", async () => {
    const ctx = fakeContext({ provider: PROVIDER_ID, hasUI: true, pick: "openai/gpt-x" });
    const failingSave = {
      ...deps(""),
      saveCompactionModel: () => {
        throw new Error("EACCES");
      },
    };
    expect(await handleBeforeCompact(event, ctx, failingSave)).toEqual({ cancel: true });
  });

  test("first run asks the user to pick, saves the choice, and then lets Pi compact", async () => {
    const saved: string[] = [];
    const ctx = fakeContext({ provider: PROVIDER_ID, hasUI: true, pick: "openai/gpt-x" });
    const result = await handleBeforeCompact(event, ctx, deps("", saved));
    expect(saved).toEqual(["openai/gpt-x"]);
    expect(result).toBeUndefined();
  });

  test("steps aside once a usable summary model is configured", async () => {
    const ctx = fakeContext({ provider: PROVIDER_ID, hasUI: false });
    expect(await handleBeforeCompact(event, ctx, deps("openai/gpt-x"))).toBeUndefined();
  });

  test("cancels when the user dismisses the picker", async () => {
    const saved: string[] = [];
    const ctx = fakeContext({ provider: PROVIDER_ID, hasUI: true, pick: undefined });
    expect(await handleBeforeCompact(event, ctx, deps("", saved))).toEqual({ cancel: true });
    expect(saved).toEqual([]);
  });
});

describe("auxiliary request delegation", () => {
  const context = { messages: [] } as unknown as Context;

  test("forwards the host's request options to the model's own provider, minus Antigravity's auth", () => {
    const calls: Array<{ model: unknown; options?: Record<string, unknown> }> = [];
    const sentinel = { kind: "stream" };
    const registry = fakeRegistry({
      streamSimple: (model: unknown, _ctx: Context, options?: Record<string, unknown>) => {
        calls.push({ model, options });
        return sentinel;
      },
    });
    const signal = new AbortController().signal;
    const onPayload = () => undefined;

    // What senpi's createSummaryRequestOptions hands the provider.
    const result = delegateAuxiliaryStream(registry, "openai/gpt-x", context, {
      signal,
      sessionId: "0194a1b2-summary",
      cacheRetention: "none",
      onPayload,
      apiKey: "antigravity-key",
      headers: { "x-antigravity": "1" },
    } as never);

    expect(result).toEqual({ ok: true, stream: sentinel as never, ref: "openai/gpt-x" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe(openaiModel);
    // Routing/caching providers need these; opencode rejects a request without the session.
    expect(calls[0]!.options).toEqual({
      signal,
      sessionId: "0194a1b2-summary",
      cacheRetention: "none",
      onPayload,
    });
  });

  test("fits the size and reasoning options to the model that answers", () => {
    const small = { provider: "opencode-go", id: "flash", maxTokens: 8192, reasoning: false };
    expect(
      toDelegatedOptions({ maxTokens: 65536, reasoning: "high", sessionId: "s" } as never, small as never),
    ).toEqual({ maxTokens: 8192, sessionId: "s" });

    const big = { provider: "anthropic", id: "opus", maxTokens: 128000, reasoning: true };
    expect(toDelegatedOptions({ maxTokens: 16000, reasoning: "high" } as never, big as never)).toEqual({
      maxTokens: 16000,
      reasoning: "high",
    });

    expect(toDelegatedOptions(undefined, big as never)).toBeUndefined();
  });

  test("refuses to delegate back to Antigravity or to an unusable model", () => {
    const registry = fakeRegistry({ streamSimple: () => ({}) });
    expect(delegateAuxiliaryStream(registry, `${PROVIDER_ID}/gemini-4-neon`, context).ok).toBe(false);
    expect(delegateAuxiliaryStream(registry, "", context).ok).toBe(false);
    expect(delegateAuxiliaryStream(undefined, "openai/gpt-x", context).ok).toBe(false);
  });

  test("reports a host whose registry cannot stream, and a provider that throws", () => {
    const noStream = delegateAuxiliaryStream(fakeRegistry(), "openai/gpt-x", context);
    expect(noStream).toEqual({ ok: false, reason: "This Pi host does not expose modelRegistry.streamSimple()." });

    const throwing = fakeRegistry({
      streamSimple: () => {
        throw new Error("no credentials");
      },
    });
    expect(delegateAuxiliaryStream(throwing, "openai/gpt-x", context)).toEqual({
      ok: false,
      reason: "no credentials",
    });
  });
});
