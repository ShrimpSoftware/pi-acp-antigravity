import type {
  Api,
  AssistantMessageEventStream,
  Context,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type {
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";
import type { BridgeLogger } from "../diagnostics/logger.js";
import { PROVIDER_ID, type BridgeConfig } from "../types.js";

/**
 * Antigravity must not serve stateless auxiliary requests (ToS), so every summary
 * request Pi makes while an Antigravity model is active is answered by a separate,
 * user-chosen model (`compactionModel`).
 *
 * The hand-off happens at the provider seam (`BridgeSessionManager.stream`) via
 * `ModelRegistry.streamSimple()`, which authenticates at request time through the
 * model's *own* provider. Two things make that the only correct seam:
 *
 * 1. Subscription-backed models (Claude Code OAuth, opencode console, ...) have no
 *    plain HTTP API route. Resolving an API key and handing it to Pi's `compact()`
 *    forces that route and fails with "No API provider registered for api: <api>".
 * 2. `compact()`'s positional signature differs between upstream Pi and senpi (senpi
 *    inserts `extraBody`, shifting `streamFn`/`env`), so calling it positionally from
 *    an extension silently passes arguments into the wrong slots.
 *
 * This module therefore never generates a summary itself. It only resolves the model,
 * offers a first-run picker, and keeps compaction away from a lossy checkpoint.
 */

export type CompactionModelCheck =
  | { ok: true; model: Model<Api> }
  | { ok: false; reason: string };

/**
 * Structural subset of Pi's `ModelRegistry`. Declared with method syntax so the real
 * registry stays assignable, and `streamSimple` is optional because senpi exposes a
 * curated surface that may omit it.
 */
export interface CompactionModelRegistry {
  find(provider: string, modelId: string): Model<Api> | undefined;
  hasConfiguredAuth(model: Model<Api>): boolean;
  getAvailable(): Model<Api>[];
  streamSimple?(
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream;
}

/**
 * The host's request options, made fit for the model that actually answers.
 *
 * Everything the host chose for the request is forwarded as-is: the session id (some
 * providers route or cache on it - opencode rejects a request without its
 * `x-opencode-session` header), cache retention, payload and transport hooks,
 * telemetry, cwd, and anything a newer host adds. Only what was resolved for the
 * Antigravity model is changed:
 *
 * - `apiKey` / `headers` are the Antigravity provider's request auth. The registry
 *   resolves the target model's own credentials when these are absent; forwarding
 *   them would send the wrong auth to another provider.
 * - `maxTokens` was sized for the Antigravity model, so it is capped at the target's.
 * - `reasoning` is dropped for a target that has no reasoning support.
 */
export function toDelegatedOptions(
  options: SimpleStreamOptions | undefined,
  target: Model<Api>,
): SimpleStreamOptions | undefined {
  if (!options) return undefined;
  const { apiKey: _apiKey, headers: _headers, ...rest } = options;
  const forwarded: SimpleStreamOptions = { ...rest };
  if (typeof forwarded.maxTokens === "number" && target.maxTokens > 0) {
    forwarded.maxTokens = Math.min(forwarded.maxTokens, target.maxTokens);
  }
  if (!target.reasoning) delete forwarded.reasoning;
  return forwarded;
}

/**
 * senpi ends a run with an aborted message marked `abortSource: "compaction"` when it
 * stops only to compact; it resumes the run once the summary is written. Takes Pi's
 * `agent_end` event.
 */
export function endedForCompaction(event: unknown): boolean {
  const messages = (event as { messages?: unknown } | undefined)?.messages;
  if (!Array.isArray(messages)) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { role?: unknown; abortSource?: unknown } | undefined;
    if (message?.role === "assistant") return message.abortSource === "compaction";
  }
  return false;
}

export function parseModelRef(ref: string): { provider: string; modelId: string } | undefined {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) return undefined;
  return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

export function checkCompactionModel(
  registry: CompactionModelRegistry | undefined,
  ref: string,
): CompactionModelCheck {
  if (!registry) return { ok: false, reason: "Pi's model registry is not available to the bridge yet." };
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
  const model = registry.find(parsed.provider, parsed.modelId);
  if (!model) return { ok: false, reason: `Compaction model "${ref}" was not found in Pi's model registry.` };
  if (!registry.hasConfiguredAuth(model)) {
    return { ok: false, reason: `Compaction model "${ref}" has no credentials configured in Pi.` };
  }
  return { ok: true, model };
}

export type AuxiliaryDelegation =
  | { ok: true; stream: AssistantMessageEventStream; ref: string }
  | { ok: false; reason: string };

/**
 * Answers one auxiliary (stateless) request with the configured compaction model,
 * through its own provider and credentials. Covers every path Pi uses for summaries,
 * including the ones that never emit `session_before_compact` (branch summaries,
 * overflow recovery, title generation).
 */
export function delegateAuxiliaryStream(
  registry: CompactionModelRegistry | undefined,
  ref: string,
  context: Context,
  options?: SimpleStreamOptions,
): AuxiliaryDelegation {
  const check = checkCompactionModel(registry, ref);
  if (!check.ok) return { ok: false, reason: check.reason };
  if (typeof registry?.streamSimple !== "function") {
    return { ok: false, reason: "This Pi host does not expose modelRegistry.streamSimple()." };
  }
  try {
    const stream = registry.streamSimple(check.model, context, toDelegatedOptions(options, check.model));
    return { ok: true, stream, ref };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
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
 * `session_before_compact` pre-flight. Does nothing unless an Antigravity model is
 * active, so compaction for every other provider is left exactly as Pi runs it.
 *
 * For Antigravity it only checks that a usable summary model exists (offering the
 * picker once when there is UI) and cancels when there is none, which keeps Pi from
 * falling through to its lossy deterministic checkpoint. When one exists it steps
 * aside: Pi runs its normal compaction and the resulting summary request is delegated
 * by {@link delegateAuxiliaryStream} at the provider seam.
 */
export async function handleBeforeCompact(
  _event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  deps: CompactionHookDeps,
): Promise<SessionBeforeCompactResult | undefined> {
  if (ctx.model?.provider !== PROVIDER_ID) return undefined;
  try {
    let check = checkCompactionModel(ctx.modelRegistry, deps.getConfig().compactionModel);
    if (!check.ok && ctx.hasUI) {
      const picked = await pickCompactionModel(ctx);
      if (picked) {
        deps.saveCompactionModel(picked);
        check = checkCompactionModel(ctx.modelRegistry, picked);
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
    return undefined;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    report(ctx, deps, "error", `Compaction failed: ${detail}. Context was left unchanged.`);
    return { cancel: true };
  }
}
