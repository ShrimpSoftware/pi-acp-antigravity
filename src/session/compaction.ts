import type { Api, Model } from "@earendil-works/pi-ai";
import {
  compact,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";
import type { BridgeLogger } from "../diagnostics/logger.js";
import { PROVIDER_ID, type BridgeConfig } from "../types.js";

/**
 * Antigravity must not serve stateless auxiliary requests (ToS), so Pi's compaction
 * summary is written by a separate, user-chosen non-Antigravity model. This module
 * resolves that model, offers a first-run picker, and runs Pi's own `compact()` with it.
 */

export type CompactionModelCheck =
  | { ok: true; model: Model<Api> }
  | { ok: false; reason: string };

export function parseModelRef(ref: string): { provider: string; modelId: string } | undefined {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) return undefined;
  return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

export function checkCompactionModel(
  ctx: Pick<ExtensionContext, "modelRegistry">,
  ref: string,
): CompactionModelCheck {
  if (!ref) return { ok: false, reason: "No compaction model is configured." };
  const parsed = parseModelRef(ref);
  if (!parsed) {
    return { ok: false, reason: `Compaction model "${ref}" must look like provider/modelId.` };
  }
  if (parsed.provider === PROVIDER_ID) {
    return {
      ok: false,
      reason: "Compaction model cannot be an Antigravity model: Antigravity refuses stateless summary requests.",
    };
  }
  const model = ctx.modelRegistry.find(parsed.provider, parsed.modelId);
  if (!model) return { ok: false, reason: `Compaction model "${ref}" was not found in Pi's model registry.` };
  if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
    return { ok: false, reason: `Compaction model "${ref}" has no credentials configured in Pi.` };
  }
  return { ok: true, model };
}

export interface CompactionCandidate {
  ref: string;
  contextWindow?: number;
}

export function listCompactionCandidates(
  ctx: Pick<ExtensionContext, "modelRegistry">,
): CompactionCandidate[] {
  return ctx.modelRegistry
    .getAvailable()
    .filter((m) => m.provider !== PROVIDER_ID)
    .map((m) => ({ ref: `${m.provider}/${m.id}`, contextWindow: m.contextWindow }))
    .sort((a, b) => a.ref.localeCompare(b.ref));
}

function formatContextWindow(tokens: number | undefined): string | undefined {
  if (!tokens) return undefined;
  return tokens >= 1_000_000
    ? `${Number((tokens / 1_000_000).toFixed(1))}M ctx`
    : `${Math.round(tokens / 1000)}K ctx`;
}

function formatCompactionCandidate(candidate: CompactionCandidate, current?: string): string {
  const notes = [
    formatContextWindow(candidate.contextWindow),
    candidate.ref === current ? "current" : undefined,
  ].filter((note): note is string => note !== undefined);
  return notes.length > 0 ? `${candidate.ref}  (${notes.join(", ")})` : candidate.ref;
}

export async function pickCompactionModel(
  ctx: ExtensionContext,
  current?: string,
): Promise<string | undefined> {
  const candidates = listCompactionCandidates(ctx);
  if (candidates.length === 0) return undefined;
  const labels = candidates.map((candidate) => formatCompactionCandidate(candidate, current));
  const picked = await ctx.ui.select(
    "Pick a model to write compaction summaries (Antigravity can't, so a different provider is needed)",
    labels,
  );
  const index = picked === undefined ? -1 : labels.indexOf(picked);
  return index >= 0 ? candidates[index]!.ref : undefined;
}

export interface CompactionHookDeps {
  getConfig: () => BridgeConfig;
  saveCompactionModel: (ref: string) => void;
  logger: BridgeLogger;
}

function withoutNullHeaders(
  headers: Record<string, string | null> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  return Object.fromEntries(
    Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null),
  );
}

function report(
  ctx: ExtensionContext,
  deps: CompactionHookDeps,
  level: "info" | "warning" | "error",
  message: string,
): void {
  deps.logger.warn("compaction.hook", message);
  if (!ctx.hasUI) return;
  try {
    ctx.ui.notify(message, level);
  } catch {
    // ignore detached UI
  }
}

/**
 * `session_before_compact` handler. Only acts while an Antigravity model is active;
 * otherwise Pi compacts with the active model as usual. Never lets compaction fall
 * through to Pi's lossy checkpoint: if no usable summary model exists it cancels instead.
 */
export async function handleBeforeCompact(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  deps: CompactionHookDeps,
): Promise<SessionBeforeCompactResult | undefined> {
  if (ctx.model?.provider !== PROVIDER_ID) return undefined;
  try {
    return await compactWithConfiguredModel(event, ctx, deps);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    report(ctx, deps, "error", `Compaction failed: ${detail}. Context was left unchanged.`);
    return { cancel: true };
  }
}

async function compactWithConfiguredModel(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  deps: CompactionHookDeps,
): Promise<SessionBeforeCompactResult> {
  let check = checkCompactionModel(ctx, deps.getConfig().compactionModel);
  if (!check.ok && ctx.hasUI) {
    const picked = await pickCompactionModel(ctx);
    if (picked) {
      deps.saveCompactionModel(picked);
      check = checkCompactionModel(ctx, picked);
    }
  }
  if (!check.ok) {
    report(
      ctx,
      deps,
      "warning",
      `Compaction skipped: ${check.reason} Run /agy setup or /agy set compactionModel <provider/modelId>.`,
    );
    return { cancel: true };
  }

  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(check.model);
  if (!auth.ok) {
    report(ctx, deps, "warning", `Compaction skipped: ${auth.error}`);
    return { cancel: true };
  }

  try {
    const model = auth.baseUrl ? { ...check.model, baseUrl: auth.baseUrl } : check.model;
    const compaction = await compact(
      event.preparation,
      model,
      auth.apiKey,
      withoutNullHeaders(auth.headers),
      event.customInstructions,
      event.signal,
      undefined,
      undefined,
      auth.env,
    );
    return { compaction };
  } catch (err) {
    if (event.signal.aborted) return { cancel: true };
    const detail = err instanceof Error ? err.message : String(err);
    report(
      ctx,
      deps,
      "error",
      `Compaction with ${deps.getConfig().compactionModel} failed: ${detail}. Context was left unchanged.`,
    );
    return { cancel: true };
  }
}
