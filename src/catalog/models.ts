import type { Api, Model, ThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { AcpAvailableModel, AcpConfigOption, AcpSessionStateResult } from "../acp/protocol.js";
import { API_ID, PROVIDER_ID } from "../types.js";

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max|minimal)$/i;

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function defaultContextWindowForModel(modelId: string): number {
  if (modelId.startsWith("claude-")) return 1_000_000;
  return 1_048_576;
}

function defaultMaxTokensForModel(modelId: string): number {
  if (modelId.startsWith("claude-")) return 64_000;
  return 65_536;
}

function buildThinkingLevelMap(supportedEfforts: ReadonlySet<string>): ThinkingLevelMap | undefined {
  if (supportedEfforts.size === 0) return undefined;
  const pick = (preferred: readonly string[]): string | null => {
    for (const candidate of preferred) {
      if (supportedEfforts.has(candidate)) return candidate;
    }
    return null;
  };
  return {
    off: null,
    minimal: null,
    low: pick(["low"]),
    medium: pick(["medium"]),
    high: pick(["high"]),
    xhigh: pick(["xhigh"]),
    max: pick(["max", "xhigh", "high"]),
  };
}

function groupAvailableModelEfforts(
  availableModels: readonly AcpAvailableModel[],
): Map<string, { name: string; efforts: Set<string> }> {
  const grouped = new Map<string, { name: string; efforts: Set<string> }>();
  for (const item of availableModels) {
    const match = item.modelId.match(EFFORT_SUFFIX_RE);
    const baseId = match ? item.modelId.slice(0, match.index) : item.modelId;
    const effort = match?.[1]?.toLowerCase();
    const cleanName = item.name.replace(/\s*\((Low|Medium|High|XHigh|Max|Minimal)\)\s*$/i, "").trim();
    let entry = grouped.get(baseId);
    if (!entry) {
      entry = { name: cleanName || baseId, efforts: new Set<string>() };
      grouped.set(baseId, entry);
    }
    if (effort) {
      entry.efforts.add(effort);
    }
  }
  return grouped;
}

function findConfigOption(
  options: readonly AcpConfigOption[] | undefined,
  id: string,
): AcpConfigOption | undefined {
  return options?.find((opt) => opt.id === id || opt.category === id);
}

/**
 * Converts `agy acp` session state (`configOptions` + `models.availableModels`) into a clean,
 * deduplicated Pi `Model<Api>[]` catalog with exact per-model `thinkingLevelMap` support.
 */
export function buildPiModelsFromAcpSession(
  state: AcpSessionStateResult,
  contextOverrides?: ReadonlyMap<string, number>,
): Model<Api>[] {
  const available = state.models?.availableModels ?? [];
  const grouped = groupAvailableModelEfforts(available);
  const modelConfig = findConfigOption(state.configOptions, "model");
  const currentModelBase = modelConfig?.currentValue;
  const currentThoughtConfig = findConfigOption(state.configOptions, "thought_level");

  // If `configOptions` gave explicit thought_level options for the current model, merge them in.
  if (currentModelBase && currentThoughtConfig && currentThoughtConfig.options.length > 0) {
    const entry = grouped.get(currentModelBase);
    if (entry) {
      for (const opt of currentThoughtConfig.options) {
        if (opt.value) entry.efforts.add(opt.value.toLowerCase());
      }
    }
  }

  // Prefer the authoritative order from `configOptions[id="model"]` when present.
  const orderedIds: Array<{ id: string; name: string }> = [];
  const seen = new Set<string>();
  if (modelConfig?.options?.length) {
    for (const opt of modelConfig.options) {
      if (!opt.value || seen.has(opt.value)) continue;
      seen.add(opt.value);
      orderedIds.push({ id: opt.value, name: opt.name || opt.value });
    }
  }
  for (const [id, info] of grouped) {
    if (seen.has(id)) continue;
    seen.add(id);
    orderedIds.push({ id, name: info.name });
  }

  return orderedIds.map(({ id, name }) => {
    const efforts = grouped.get(id)?.efforts ?? new Set<string>();
    const thinkingLevelMap = buildThinkingLevelMap(efforts);
    const reasoning = efforts.size > 0;
    return {
      id,
      name,
      api: API_ID as Api,
      provider: PROVIDER_ID,
      baseUrl: "acp://agy",
      reasoning,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      input: ["text", "image"],
      cost: ZERO_COST,
      contextWindow: contextOverrides?.get(id) ?? defaultContextWindowForModel(id),
      maxTokens: defaultMaxTokensForModel(id),
    };
  });
}

/**
 * Resolves a Pi `ThinkingLevel` to the exact ACP `thought_level` value supported by `model`,
 * or `undefined` if the model does not support thinking levels.
 */
export function resolveAcpThoughtLevel(
  model: Pick<Model<Api>, "reasoning" | "thinkingLevelMap">,
  requested?: ThinkingLevel,
): string | undefined {
  if (!model.reasoning) return undefined;
  const map = model.thinkingLevelMap;
  if (!map) return requested ?? "high";

  if (requested) {
    const mapped = map[requested];
    if (typeof mapped === "string" && mapped.length > 0) return mapped;
  }
  // Fallback order if caller requested an unsupported level (e.g. `minimal` or `xhigh` on Claude)
  const fallbackOrder: readonly (keyof ThinkingLevelMap)[] =
    requested === "minimal"
      ? ["low", "medium", "high"]
      : requested === "max" || requested === "xhigh"
        ? ["xhigh", "high", "medium", "low"]
        : ["high", "medium", "low"];
  for (const key of fallbackOrder) {
    const candidate = map[key];
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return undefined;
}

/**
 * Minimal offline fallback catalog used only if `refreshModels` has never succeeded yet.
 */
export function fallbackCatalogModels(): Model<Api>[] {
  const geminiThinking = buildThinkingLevelMap(new Set(["low", "medium", "high", "xhigh"]));
  const standardThinking = buildThinkingLevelMap(new Set(["low", "medium", "high"]));
  return [
    {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      api: API_ID as Api,
      provider: PROVIDER_ID,
      baseUrl: "acp://agy",
      reasoning: true,
      thinkingLevelMap: geminiThinking,
      input: ["text", "image"],
      cost: ZERO_COST,
      contextWindow: 1_048_576,
      maxTokens: 65_536,
    },
    {
      id: "gemini-4-carbon",
      name: "Gemini 4 Carbon",
      api: API_ID as Api,
      provider: PROVIDER_ID,
      baseUrl: "acp://agy",
      reasoning: true,
      thinkingLevelMap: standardThinking,
      input: ["text", "image"],
      cost: ZERO_COST,
      contextWindow: 1_048_576,
      maxTokens: 65_536,
    },
    {
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      api: API_ID as Api,
      provider: PROVIDER_ID,
      baseUrl: "acp://agy",
      reasoning: true,
      thinkingLevelMap: standardThinking,
      input: ["text", "image"],
      cost: ZERO_COST,
      contextWindow: 1_000_000,
      maxTokens: 64_000,
    },
    {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      api: API_ID as Api,
      provider: PROVIDER_ID,
      baseUrl: "acp://agy",
      reasoning: true,
      thinkingLevelMap: standardThinking,
      input: ["text", "image"],
      cost: ZERO_COST,
      contextWindow: 1_000_000,
      maxTokens: 64_000,
    },
  ];
}
