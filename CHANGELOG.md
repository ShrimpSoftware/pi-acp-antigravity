# Changelog

All notable changes to `pi-acp-antigravity` are documented in this file.

## [Unreleased]

### Fixed
- **Under omo, the bridge saw an empty Pi toolset, so nothing worked.** `getCurrentTools()` looked for a `tools` array on a transcript message, but pi-ai declares the active toolset across system messages through `toolsAdded` / `toolsRemoved` - there is no `tools` field on `SystemMessage`. On any modern transcript the shim returned nothing and `context.tools` was not set either, so no Pi tools were bridged, the loopback MCP server had an empty catalog, and `toolPolicyPrompt` sent no policy (it is skipped when nothing is bridged). Antigravity was left with only its own tools, which is why `ulw` looked dead: the model received omo's directive but had no `todo`, `task` or `memory` tools to honour it with. The shim now replays `toolsAdded`/`toolsRemoved` like upstream, keeping the legacy `tools` array as a fallback.
- **Standing context blocks are found in the leading system message.** `contextBlocks` only searched `context.systemPrompt`, but on modern transcripts the system prompt *is* the leading system message, so omo's memory and agreements were never forwarded. Both sources (and system-message `sections`) are now searched.
- **A resumed ACP session kept its tool policy.** The policy rode only on `session/new`, so a session restored through `session/resume` - after an idle worker release or a reconnect - ran without it and drifted back to Antigravity's own tools.

## [0.2.0] - 2026-12-18

### Added
- **Antigravity now actually uses Pi's tools (`toolPolicyPrompt`).** Marking bridged tools "preferred" in their descriptions and in MCP `initialize.instructions` did not change which tool the model picked. The bridge now also sends a per-action tool policy through `_meta.antigravity.systemPrompt.append`, the official CLI's own prompt extension, naming the `call_mcp_tool(ServerName="pi-bridge", ToolName=...)` wrapper Antigravity uses to reach MCP tools. Verified live against `agy` 1.5.32 / `gemini-4-carbon`: asked to read a file, it called `pi_read`, Pi executed the read, and the answer came back from Pi's result. Guidance only - Antigravity keeps its own harness and every built-in tool, and still decides each call. Disable with `/agy set toolPolicyPrompt false`.
- **omo's standing context now reaches Antigravity (`contextBlocks`).** Pi's system prompt is never replayed to Antigravity, so everything omo appends to it - persona, standing agreements, memory projections, the skill list - never reached the model. Those delimited blocks are now lifted out of the prompt (matched as `<name>...</name>` or as a `<!-- name:<id>:begin -->...<!-- name:<id>:end -->` region, which is how senpi wraps its memory projection) and delivered as ordinary user content inside a `<pi-context>` block on the first prompt of an ACP session. Re-sent only when the content changes; the fingerprint is stored on the session anchor so a resume or fork does not repeat it. Pi's base prompt and tool documentation are still never sent, and per-turn injections such as omo's `ulw` directive were already arriving. Verified live: an injected agreement ("begin every reply with OMO-CTX-OK") was obeyed. Default blocks: `senpi-memory, self, agreements, memory, available_skills`; `none` disables it.
- **`toolMode` (`pi` | `hybrid` | `native`), defaulting to `pi`.** In `pi` mode Pi's own `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls` and subagent tools are bridged too, so your work runs inside your Pi session with your `.pi/permission-mode.json` rules, Pi's diffs and your configured subagent models. Antigravity still runs its own agent loop and keeps every built-in tool as a fallback; preference is expressed only through MCP tool descriptions and `initialize.instructions`, never by stripping its harness. `hybridMcp` remains as a deprecated alias (`false` = `native`, `true` = `hybrid`) so existing configs keep their current behaviour.

  Tool choice is steered by the `toolPolicyPrompt` policy above; without it, three other channels were measured and none worked. (1) Tool descriptions plus `initialize.instructions`: it used its built-in reader. (2) ACP `clientCapabilities.fs` / `terminal`: advertising all three produced zero `fs/*` requests. (3) `agy acp --ide-mcp-port`, its own "host IDE tools" channel: it connects and runs `server/discover`, `initialize` and `tools/list`, then never calls a tool, even when ours are named exactly like its built-ins.

### Changed
- **The ToS stance is now stated from the terms, not from caution.** Earlier versions promised to "never send `systemPrompt.append`", treating it as forbidden alongside `excludeDefaultComponents` and `--agent`. The [Antigravity Additional Terms](https://antigravity.google/terms) prohibit using OAuth credentials outside the official runtime, modifying or bypassing the runtime, repurposing the harness as a raw model proxy for an external agent loop, and pooling entitlements - while explicitly permitting "configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)". `systemPrompt.append` is such an extension. `--agent` is permitted too; the bridge still avoids it because it costs ~4x quota, and still never sends `excludeDefaultComponents`, never replays Pi's prompt or history, and never lets Pi drive Antigravity's loop.

### Fixed
- **Compaction with a subscription model (`claude-sdk-oauth`, opencode console, ...) no longer fails with "No API provider registered for api: &lt;api&gt;".** The hook resolved an API key and handed it to Pi's `compact()`, which forces the plain HTTP API route that subscription logins do not have. Summary requests are now answered through the chosen model's *own* provider via `ModelRegistry.streamSimple()` with request-time authentication, at the provider seam. That also covers the summary paths that never emit `session_before_compact` (branch summaries, overflow recovery), and it drops the positional `compact()` call, whose argument order differs between upstream Pi and senpi (senpi inserts `extraBody`, so the bridge's `env` argument landed in senpi's `streamFn` slot).
- **The compaction hook can no longer interfere with another provider's compaction.** It is now a pre-flight only: with a non-Antigravity model active it returns immediately, and for Antigravity it merely verifies a usable summary model exists (offering the picker once when there is UI) and cancels when there is none. The bridge never generates a summary itself, so passive compaction on Claude, opencode and others runs exactly as Pi runs it.

## [0.1.7] - 2026-12-18

### Added
- **`/agy compaction`** shows every usable non-Antigravity model with its context size (current choice marked) and saves your pick. `/agy compaction <provider/modelId>` validates and saves a model directly.

### Changed
- **`session.diverged` log entries now explain themselves.** They record which check failed (`no-assistant`, `session-mismatch`, `anchor-missing`, or `prefix-fingerprint`), the computed fingerprint, and a content-free breakdown of the messages the bridge saw (role, whether it counted toward the fingerprint, size, short hash), so a false divergence, for example after a fork, can be traced to the exact extra or changed message.

## [0.1.6] - 2026-12-18

### Fixed
- **`mode: auto` now approves permission requests Antigravity still raises.** Even in auto mode agy asks before leaving its sandbox (for example `xcrun devicectl device install app`), and the bridge ignored the mode and cancelled the request when there was no UI. In `auto` the bridge now selects `allow_once` after checking the project deny rules; other modes are unchanged.

## [0.1.5] - 2026-12-18

### Added
- **Project permission rules are checked (best-effort).** `.pi/permission-mode.json` `denyRead` / `denyWrite` patterns are checked before a permission request is auto-approved or prompted. Shell commands can still reach denied paths indirectly, so this is a guardrail, not a sandbox. Because `mode='auto'` runs native tools before Pi permission hooks, the bridge warns once when that mode is active in a project that defines deny rules.
- **Compaction works with Antigravity.** Antigravity refuses stateless summary requests (ToS), so compaction used to fail and fall back to a lossy checkpoint. A `session_before_compact` hook now writes the summary with a separate non-Antigravity model (`compactionModel`, global-only) via Pi's own `compact()`. With none configured it asks you to pick one (or cancels cleanly when headless) instead of dropping history. `/agy setup` runs the doctor checks and the picker; `/agy doctor` reports the compaction model.

### Fixed
- **False `session_diverged` after compaction.** A shorter prefix with the anchored response intact is now accepted as compaction; edits, rewinds, and a missing anchored response are still refused.
- **Healthy long-running tools and subagents are no longer cancelled after 10 minutes of silence.** `watchdogBusyMs` now only reports "still waiting"; the turn is cancelled after 2h of total silence or when the worker exits.

## [0.1.4] - 2026-12-17

### Fixed
- **Upgrading no longer breaks existing sessions (anchor migration).** Anchors are now schema-versioned (`version: 2`). Pre-0.1.4 anchors used an incompatible fingerprint (raw hook-transformed messages, tool results included), so resumed sessions with tool results - and sessions 0.1.3 had falsely stuck - were permanently rejected. Legacy anchors are now accepted once (session-id check still enforced) and upgraded on the next committed slice.
- **Native `session/fork` actually runs on the forked ACP session.** The turn coordinator kept prompting the pre-fork session id, so post-fork turns went to the old session and the second post-fork turn reported `session_diverged`. The coordinator now follows the forked session id for prompts, cancels, responseIds, and update filtering.
- **Escape pressed during the mid-steering settle window no longer kills the next turn.** Two holes closed: `startTurn` now begins a new prompt epoch on entry so a stale `cancelled` resolution from the superseded prompt can never poison a later turn, and both `startTurn`'s early return and `abortActiveTurn` clear the outbox - previously, text Antigravity streamed while Pi was between slices survived the aborted steering and made the next message a phantom `continueSlice` that replayed the stale text as a normal `stop` reply without ever reaching ACP.
- **A stale cancelled prompt no longer poisons the next turn.** After Escape/abort, the previous turn's `runAcpPrompt` continuation could resolve `cancelled` AFTER the next turn had already started (which resets `this.aborted`), and would fail the new turn's live writer with `aborted` ("Antigravity cancelled turn"). `TurnCoordinator` now tags each prompt with a monotonic epoch and ignores completions from any epoch other than the live turn's.
- **False `session_diverged` provider error on every normal follow-up turn.** Pi request-time `context` hooks (omo/senpi, steering reminders) ephemerally inject `<omo-senpi-task>`, `<environment_context>`, `<system-reminder>` wrappers into earlier user messages, inject transient `LOOP GUARD` reminder messages mid-turn, and prune old `toolResult`s between turns. The anchor fingerprint was computed over the transformed message list, so the next turn always mismatched and the session was permanently stuck with `Provider error: Pi conversation history diverged ...`. `fingerprintMessages` now strips ephemeral extension wrappers, skips purely synthetic reminder messages, and ignores prunable tool results.
- **Aborted/failed turns no longer poison the session anchor.** A slice that ends `aborted`/`error` is never committed to the anchor, and `checkHistoryDivergence` now verifies the anchor's exact committed slice (`lastResponseId`) plus the prefix up through it, so an unanchored failed turn sitting in history never falsely reports divergence - while `/tree` rewinds, cross-session switches, and edits to the committed prefix are still refused.
- **First turn after native `session/fork` no longer reports divergence.** Forked anchors record `forkedFromSessionId`, so the pre-fork assistant messages (which keep the old ACP session id in their `responseId`) validate cleanly until the first post-fork slice commits.
- Added structured `session.diverged` warning logs with expected fingerprint/responseId to make genuine divergence diagnosable.

### Tests
- Unit coverage for ephemeral-wrapper normalization, pruned tool results, trailing failed turns, rewind-to-zero, committed-prefix edits, and legacy v1 anchor acceptance.
- Integration tests 16-21 reproduce the reported omo/senpi `LOOP GUARD` flow, abort-then-continue, the 0.1.3 anchor upgrade path, Escape inside the steering window, Escape during a mirror tool (aborted follow-up slice), and the post-fork continuation end-to-end against the mock ACP harness.

### Notes
- Mixed-provider sessions: if another provider answered turns between Antigravity turns, 0.1.4 now continues silently instead of refusing with `session_diverged` (those turns are uncommitted input; nothing is replayed to Antigravity, and Antigravity never sees them).

## [0.1.3] - 2026-12-17

### Changed
- Model provider namespace changed from `antigravity-bridge` to `antigravity`, so models now appear as `antigravity/<model>` (e.g. `antigravity/gemini-4-neon`) in the model picker and status line.

## [0.1.2] - 2026-12-17

### Fixed
- **omo (senpi) compatibility: extension failed to load with `Export named 'formatReadLineRange' not found in module '@earendil-works/pi-coding-agent'`.** senpi resolves extension imports of `@earendil-works/pi-coding-agent` / `@earendil-works/pi-ai` through a virtual module map that omits a handful of upstream helpers. Moved the two affected helpers (`formatReadLineRange`, `getCurrentTools`) to dependency-free local equivalents (`src/tools/pi-compat.ts`) so the extension loads identically on pi standalone, pi RPC, and omo.
- **`SessionManager.getBranch()` returns a Promise under omo.** `getPersistedAnchor` now accepts sync-or-Promise branch results and awaits them, so anchor persistence works on both pi (sync) and omo (async) without tripping the legacy-sync warning.

### Tests
- Added `test/regression/omo-compat.test.ts`: scans the emitted `dist/` and fails if any named import is introduced that senpi's virtual module map does not provide, preventing recurrence of the omo load failure.

## [0.1.1] - 2026-12-17

### Security
- Hardened project-scoped config loading (`.pi/antigravity-bridge.json`) so untrusted repositories cannot override security-sensitive keys (`agyBin`, `additionalDirs`, `logDir`, `headlessPermissionPolicy`, and `mode`). These keys are now enforced as global-only (`~/.pi/agent/antigravity-bridge.json` or `PI_AGY_*` environment variables).
- Blocked `/agy set ... --project` and `saveConfigOption({ scope: "project" })` from writing global-only keys, filtered them from the `--project` interactive config picker, and added a `/agy doctor` warning when a workspace `.pi/antigravity-bridge.json` contains ignored global-only keys.

### Packaging
- Added `"pi-package"` to `package.json` `keywords` for automatic indexing on `pi.dev/packages`.
- Added `CHANGELOG.md` to published package files.

## [0.1.0] - 2026-12-17

### Added
- Initial release of `pi-acp-antigravity`, a zero-dependency Hybrid ACP bridge connecting Pi (terminal TUI and RPC UIs) to Google Antigravity (`agy acp --process-per-session`).
- Native mirror tool rendering (`agy_tool`), hardened loopback Hybrid MCP server (`127.0.0.1:0`, 256-bit `timingSafeEqual` Bearer auth, DNS-rebinding protection, pre-detach guard), thinking-stream isolation, and quota/429 retry guard.
- Full CLI configuration via `/agy` (`status`, `config`, `set`, `get`, `reset`, `mode`, `restart`, `usage`, `doctor`, `login`).
