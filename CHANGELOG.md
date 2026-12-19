# Changelog

All notable changes to `pi-acp-antigravity` are documented in this file.

## [0.2.6] - 2026-12-19

### Fixed
- **Compacting mid-run no longer kills the running turn and its subagents.** omo compacts a long run by stopping it with `CompactionAbortError` and resuming it once the summary is written. The bridge read that stop as the run ending - through its `agent_end` hook and through each slice's abort signal - and cancelled the Antigravity turn, stopping every native `agy` subagent it had started. A compaction pause is now recognised (the abort reason, or the aborted message's `abortSource: "compaction"`): the turn keeps running, its output buffers, and the resumed run continues it. The stall watchdog is held on its busy window during the pause so a long compaction cannot end the turn either. Because omo drops the aborted message from the resumed context, a Pi tool call or permission prompt still waiting in it is offered again. Escape and other aborts still cancel as before.
- **Compaction and branch summaries are no longer forwarded to Antigravity.** When a compaction kept no assistant message, omo's summary was sent on as if the user had written it, although Antigravity keeps the full history itself.

## [0.2.5] - 2026-12-19

### Fixed
- **Nothing that arrives mid-turn cancels the turn any more.** 0.2.4 only held back omo's memory notes; task-completion notices (plain text) and background-shell notices (`<system-reminder>`) still counted as steering, and each one cancelled the Antigravity turn, stopping every native `agy` subagent it had started. Recognising these by their text cannot work: Pi turns every harness message into a plain user message before the provider sees it. The rule now matches how Pi treats any other model, where a message sent mid-turn is read at the next tool step: queued content rides on the main agent's next Pi tool result, inside a `<pi-queued-messages>` block, and if the turn ends first it goes out as a follow-up prompt in the same Pi run, since Pi will not ask again for a message it already has. Calls from a native `agy` subagent are recognised by their own `antigravity.google/conversation_id` and never receive it, and content with an image waits for the follow-up prompt. This covers text you type too; Escape still stops a turn at once, and messages queued on a turn that is stopped are sent with the next prompt. The mid-turn cancel-and-restart path is gone.
- **A failed turn can no longer run its queued tool calls later.** When a turn ended with an error, MCP tool calls still waiting in the outbox survived it, and a later continuation could execute calls whose requests had already been rejected.
- **A closed session can no longer start a turn.** Closing a session while its turn was settling could still send a prompt afterwards, leaving a turn nobody owned.
- **Concurrent requests for one session share a single Antigravity worker.** Two streams arriving together for the same session could each spawn a worker; the second now waits for the first.
- **Standing context is re-sent after an early failure.** A turn that failed before its result was recorded could mark the context as delivered, so the next turn went out without it. What a turn carries is now committed only when that turn lands.
- **One caller giving up no longer aborts a shared quota check for everyone.** Concurrent `/agy usage` and status reads share one fetch; aborting one of them used to abort the fetch for all.
- **A finished tool card no longer flips back to running** when a late progress update arrives after its final status.
- **The stall watchdog can no longer run two timers at once**, which could report a stall twice or cancel a healthy turn.

## [0.2.4] - 2026-12-19

### Fixed
- **A background memory note no longer kills the running turn.** Anything arriving as user content while an Antigravity turn ran was treated as the user steering, and steering cancels the ACP turn because the protocol cannot add to a running one. omo's memory advisor (kibitzer) delivers `<recalled-memory>` notes exactly then, so one note cancelled the whole turn: every native `agy` subagent it had started was stopped, a pending permission (for example a `pi_task` call) was resolved as cancelled, which `agy` reports as "user denied permission", and the model was left to explain a stop nobody asked for. Background notes now wait and are sent with the next prompt; if that prompt fails they are kept for the one after. Text you type, loop guards and reminders still steer, since those must reach the model at once.
- **Steering that cancels a turn is now logged** (`turn.steering_cancel`, warn level), so a stopped turn can be traced to its cause.

## [0.2.3] - 2026-12-18

### Fixed
- **The compaction model now receives the host's full request options.** The delegated summary was sent with only an abort signal, so everything the host chose for the request was dropped. opencode rejected it outright (`MissingSessionID: Request is missing x-opencode-session`, since Pi derives that header from `options.sessionId`), and every other provider silently lost its session routing, cache retention, output limit, reasoning level and payload hooks. The host's options are now forwarded as-is, apart from three adjustments: the Antigravity provider's `apiKey` and `headers` are removed so the compaction model's own credentials are resolved, `maxTokens` is capped at that model's limit, and `reasoning` is dropped for a model without reasoning support. This works for any provider without provider-specific handling.

## [0.2.2] - 2026-12-18

### Added
- **`/agy doctor` reports whether the host's session id is readable.** Fork detection depends on it, so an unreadable id now shows as a warning instead of silently disabling it. Summary routing no longer needs it.

### Fixed
- **Compaction under omo no longer reaches Antigravity (0.2.1 did not fix it there).** 0.2.1 told a summary request apart from a turn by comparing its `sessionId` with the host's own session id. senpi does give summaries a fresh id, and the failing processes had loaded 0.2.1, yet the summary still reached Antigravity and was rejected by the divergence check, ending in the lossy checkpoint. The comparison is skipped whenever the host's session id cannot be read, which is the likely cause but is not yet confirmed on a live omo session. The rule no longer depends on the session id: senpi stamps every interactive turn `streamKind: "main"` and never sets it on a summary, so on a senpi engine a request without `streamKind` is auxiliary and goes to the compaction model. Upstream Pi, which never sets `streamKind`, keeps the session-id comparison.
- **Antigravity now knows which host it runs in.** The tool policy said "You are running inside the user's Pi coding agent", so under omo the model went looking for `~/.pi/agent/omo.json` and `~/.pi/agent/settings.json` - where nothing lives. The bridge now reads the host's own `<APP>_CODING_AGENT_DIR` variable (Pi's convention; omo sets `OMO_CODING_AGENT_DIR`) and tells the model the real host and directory, e.g. "omo, a fork of the Pi coding agent ... under `~/.omo/agent` - not `~/.pi/agent`".
- **`ulw` works in a forked or fresh Antigravity session.** omo sends the full ultrawork directive once, then on re-mention only a reminder that "the ultrawork directive above remains binding". A fork, or a worker that could not resume, starts an Antigravity session that never received the directive, so the reminder pointed at nothing and the model carried on without it. The bridge now tracks which directives each Antigravity session has actually received and carries the latest `<ultrawork-mode>` from the transcript into a session that has not - once, never duplicating a directive already in the current turn. The record rides on the session anchor, so a genuine resume does not repeat it, and a native fork inherits it. Verified live: a fresh session given only the reminder opened with `ULTRAWORK MODE ENABLED!`.
- **The latest copy of a context block wins.** Block extraction took the first match, so a block later replaced in the system prompt was delivered in its stale form.

## [0.2.1] - 2026-12-18

### Security
- **Project deny rules are considerably harder to slip past.** A rules file that exists but does not parse now denies instead of silently granting everything, and `.pi/permission-mode.json` always denies writes to itself. Patterns naming no directory (`.env*`, `*.pem`) are matched against the basename at any depth, a leading `~/` is expanded, and matching is case-insensitive on macOS and Windows. Command scanning splits on shell punctuation and keeps flag values, so `cat .env; echo ok`, `cat<.env`, `(cat .env)` and `grep -f.env` no longer hide the path. Kinds the matcher did not recognise (absent, `other`, `fetch`) skipped the rules entirely and are now checked against both lists, and `terminal`/`shell` are treated as commands. This remains a best-effort guardrail, not a sandbox.
- **A malformed agent frame can no longer take the host down.** The `session/update` dispatch was unguarded and three sanitizer call sites assumed strings, so a frame carrying a non-string `status`, `title`, `kind`, plan `content`, or a `locations` entry without a `path` threw a `TypeError` out of the stream reader - fatal in Pi's interactive mode, and a wedged transport elsewhere. The dispatch now logs and continues, and the sanitizers, `normalizeStatus` and `classifyMirrorToolName` accept any shape.
- **Secret redaction no longer blocks the event loop on hostile output.** The JWT pattern used `\b`, which backtracks quadratically: a tool returning a long run of `-eyJ` measured 18 ms at 16 KiB, 274 ms at 64 KiB and 1.04 s at 128 KiB, with truncation only applied afterwards. The pattern uses lookarounds now, and `sanitizeText` bounds its input before scanning.
- **An untrusted repository can no longer re-admit an excluded tool.** `mcpExcludeTools` and `mcpIncludeOnlyTools` were project-scoped, so a cloned repo could allowlist a tool excluded globally. Both are global-only now. Independently, the classifier consulted the denylist only when no allowlist was set; it is checked first in every mode, so an allowlist can narrow what is bridged but never widen it.
- **An untrusted repository can no longer weaken the toolset or read your system prompt.** `toolMode`, `hybridMcp`, `toolPolicyPrompt` and `contextBlocks` were project-scoped, so a cloned repo's `.pi/antigravity-bridge.json` could set `toolMode: "native"` - pushing work onto Antigravity's own tools, which in `auto` mode run before Pi's permission hooks - or name extra blocks for the bridge to lift out of the system prompt and send to Antigravity. All four are now global-only, and `applyLayer` ignores them in the project layer (the spec flag alone only blocks `/agy set --project`).

### Fixed
- **Under omo, the bridge saw an empty Pi toolset, so nothing worked.** `getCurrentTools()` looked for a `tools` array on a transcript message, but pi-ai declares the active toolset across system messages through `toolsAdded` / `toolsRemoved` - there is no `tools` field on `SystemMessage`. On any modern transcript the shim returned nothing and `context.tools` was not set either, so no Pi tools were bridged, the loopback MCP server had an empty catalog, and `toolPolicyPrompt` sent no policy (it is skipped when nothing is bridged). Antigravity was left with only its own tools, which is why `ulw` looked dead: the model received omo's directive but had no `todo`, `task` or `memory` tools to honour it with. The shim now replays `toolsAdded`/`toolsRemoved` like upstream, keeping the legacy `tools` array as a fallback.
- **Standing context blocks are found in the leading system message.** `contextBlocks` only searched `context.systemPrompt`, but on modern transcripts the system prompt *is* the leading system message, so omo's memory and agreements were never forwarded. Both sources (and system-message `sections`) are now searched.
- **Compaction and summary requests no longer reach Antigravity as if they were your turn.** The policy treated any request carrying a `sessionId` as interactive, but both hosts hand summary requests a freshly generated one (`options.sessionId ?? uuidv7()`; senpi overrides it outright) and neither reliably sets `streamKind` - upstream Pi never does. A summary therefore either failed with `Pi conversation history diverged...` or quietly opened a second ACP session and sent your transcript to Antigravity for summarising. When the host's own session id is known, a request whose `sessionId` does not match it is treated as auxiliary and answered by the configured compaction model instead.
- **An Antigravity turn no longer keeps running after Pi's run ends.** The abort listener lived only for the duration of a streaming slice, and neither host re-enters the provider after an abort, so pressing Escape during a tool batch left the ACP turn running server-side; its output then surfaced against the next prompt. An `agent_end` hook now cancels any ACP turn still open.
- **A worker exiting mid-write no longer takes the host down.** Writing a large prompt to a worker that has just died raises `EPIPE` on stdin with no listener attached, which is an uncaught exception. The spawned process's streams now have error handlers; the turn's own error path still reports the dead worker.
- **A failed turn no longer loses the standing context for the rest of the session.** The delivered-context fingerprint was recorded before the prompt was sent, so a turn that errored or was aborted still marked the blocks as delivered and they were never re-sent. The fingerprint is now promoted only when the slice commits, alongside the anchor.
- **A toolset that changes mid-session re-states the tool policy.** The policy rides on `session/new`, so an extension loading or unloading afterwards left Antigravity following a stale list of tool names. The bridge now re-sends it on the next turn when the bridged catalog's fingerprint changes.
- **A request answered by the compaction model instead of Antigravity now leaves a trace.** The delegation was logged at `info`, which is debug-gated, so a silent provider switch was invisible in the default log. It is a warning now.
- **A new prompt is never answered from an orphaned turn's leftover output.** The bridge continued any turn with buffered content, so after an abandoned turn the next prompt was answered with the previous turn's text - and was never sent to Antigravity at all. A continuation now requires the ACP turn to still be live; otherwise the stale turn is discarded and the prompt starts a new one.
- **A watchdog timeout no longer poisons the following turn.** After the watchdog cancelled a turn, agy's `cancelled` reply settled it a second time, so the next prompt returned `aborted: Antigravity cancelled turn` without being sent. Both settle paths now check that the turn is still active.
- **Response ids stay unique across worker restarts.** The turn counter restarted at zero on every new worker, re-minting ids like `agy:<session>/1.1`. Divergence detection compares those ids, so a `/tree` rewind after a restart validated against a duplicate and Antigravity answered with the rewound turns still in its history. The counter is now seeded from the highest turn already in the transcript.
- **A fork or copied transcript no longer resumes another session's Antigravity worker.** `session_before_fork` runs before the forked Pi session exists, so the forked anchor lands in the original session and the fork inherits an older anchor that still validates - continuing the very conversation it forked away from. Anchors now record the Pi session that owns them and are ignored, for both resume and divergence, when they belong to another one.
- **A detached MCP call cannot run later and overwrite newer work.** After the pre-detach guard answered a call, the tool could still be waiting in the outbox and execute minutes later, writing a result nobody was waiting for - overwriting a file Antigravity had since written itself. The guard now releases the invocation, the queued call is dropped, and the message says the tool will not run.
- **An aborted subagent no longer blocks worker cleanup for the session.** The mirror registry settled on abort but the tasks widget did not, so `hasActiveBackgroundWork()` stayed true forever and the idle reaper never released a warm `agy` worker. Open tasks now settle wherever the registry settles.
- **A resumed ACP session kept its tool policy.** The policy rode only on `session/new`, so a session restored through `session/resume` - after an idle worker release or a reconnect - ran without it and drifted back to Antigravity's own tools.

## [0.2.0] - 2026-12-18

### Added
- **`/agy doctor` reports what Antigravity is actually offered.** A line for the tool mode, whether the policy is on, how many Pi tools were bridged and how many stayed native, plus the configured context blocks. A `pi`-mode session with zero bridged tools is now called out as a warning, which is the signature of Pi's toolset not reaching the bridge.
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
