# pi-acp-antigravity

**Google Antigravity for [Pi](https://github.com/mariozechner/pi-mono) — so native you forget it is bridged.**

A zero-dependency, ToS-compliant Hybrid ACP provider for Pi that works seamlessly everywhere Pi runs: in the **terminal TUI** and across **RPC-powered UIs & Pi forks**.

By [shrimp.software](https://shrimp.software)

---

## Highlights

- **Feels 100% Native in TUI & RPC UIs**
  Native Antigravity reads, edits, shell runs, searches, and subagents surface as real, typed Pi tool cards (`agy_read`, `agy_edit`, `agy_write`, `agy_bash`, `agy_search`, `agy_subagent`, `agy_mcp`, `agy_tool`, `agy_permission`, `agy_question`) complete with Pi's `renderDiff`, syntax-highlighted `highlightCode`, line ranges, and structured `details.diff` payloads for RPC UIs.
- **Zero Thinking-Stream Pollution**
  Only genuine model reasoning deltas (`agent_thought_chunk`) ever touch Pi's thinking stream. Tool activity and plans stay in structured tool calls and widgets — never dumped as prose into thinking blocks, eliminating repetition-detector false positives.
- **Pi-Native Tooling by Default (`toolMode: "pi"`)**
  Your Pi tools run your work. Reads, writes, edits, shell commands, searches, subagents, and every extension tool (`todo`, `memory`, `eval`, custom MCP tools, ...) are offered to Antigravity over a per-session loopback Streamable HTTP MCP server and execute inside your Pi session — your permission rules, your diffs, your subagent models. Verified live: asked to read a file, Antigravity called `pi_read` and Pi executed it. Antigravity still runs its own agent loop and keeps its built-in tools as a fallback. Hardened with 256-bit `timingSafeEqual` Bearer auth, loopback `Host` checks, boundary JSON Schema self-healing, SSE `notifications/progress` keepalive, and a 165s pre-detach guard ahead of Antigravity's 180s MCP deadline. Switch with [`toolMode`](#tool-modes) (`pi`, `hybrid`, `native`).
- **Rock-Solid Parallel & Mixed Turns**
  A single-owner Buffered FIFO Outbox preserves concurrent native tools, parallel bridged Pi MCP calls, and mixed native + MCP turns across Pi slice boundaries — zero dropped sibling calls, zero deadlocks.
- **Strict ToS & 1x Quota Compliance**
  Spawns only the unmodified official `agy` CLI (`agy acp --process-per-session`). Never touches or stores OAuth tokens, never rotates or pools accounts, never modifies or bypasses the Antigravity runtime, and never uses it as a raw model proxy: Antigravity runs its own agent loop and decides every tool call. Pi's conversation history and system prompt are never replayed. Tool guidance rides on `_meta.antigravity.systemPrompt.append`, the CLI's own prompt extension, which the [Antigravity Additional Terms](https://antigravity.google/terms) permit as a "supported prompt extension" alongside MCP servers, skills, rules and hooks. `--agent` and `excludeDefaultComponents` are still avoided - permitted, but `--agent` costs ~4x quota and stripping default components is not needed.
- **Your omo Context Comes Along**
  Antigravity runs its own harness, so Pi's system prompt is never replayed to it (ToS) — which used to mean your persona, standing agreements, memory projections and skill list simply never reached the model. The bridge now lifts those delimited blocks out of Pi's prompt and delivers them as ordinary user content once per ACP session, re-sent only when they change. Verified live: an agreement saying "begin every reply with OMO-CTX-OK" was obeyed. Pi's base prompt and tool documentation are never included. Tune with [`contextBlocks`](#standing-context-memory-agreements-skills).
- **Compaction That Works**
  Antigravity must not serve stateless summary requests, so every summary request is answered by a separate non-Antigravity model you choose once (`/agy setup`) — through that model's *own* provider, so subscription logins (Claude Code OAuth, opencode console, ...) work and no API key is forced. Nothing is replayed to Antigravity, compaction for every other provider is left untouched, and without a usable summary model compaction is skipped rather than silently dropping history.
- **Full Native Session Lifecycle**
  Warm per-session workers, native `session/resume`, native `session/fork` with automatic post-fork `model`/`thought_level`/`mode` re-sync, mid-turn live steering, strict history divergence refusal, 429 retry-spam kill switch, live quota status (`AGY 5h:XX% wk:XX%`), and interactive TUI permission prompts and fail-closed headless RPC permission handling (`auto` mode approves instead, after project deny rules).
- **Zero Runtime Dependencies**
  Pure Node.js 22+ built-ins (`dependencies: {}`).

---

## Quick Start

### 1. Prerequisites

- Node.js `>= 22.0.0` (or Bun) and Pi (`@earendil-works/pi-coding-agent >= 1.6.0`)
- Official Google Antigravity CLI (`agy`) installed in `PATH` and signed in:
  ```bash
  agy login
  ```

### 2. Install in Pi

Install directly from npm (works in Pi TUI and `pi --mode rpc`):

```bash
pi install npm:pi-acp-antigravity
```

Or build and load from a local checkout:

```bash
bun install
bun run build
pi -e /path/to/pi-acp-antigravity
```

### 3. Pick a Model

Select the **`antigravity`** provider in Pi (shown as *Antigravity (ACP)*). Models appear as `antigravity/<model>`, for example `antigravity/gemini-4-neon`, `antigravity/gemini-4-carbon`, `antigravity/claude-opus-5-5`, `antigravity/claude-sonnet-5-5`, or `antigravity/gemini-pro-orchestrator-*`.

Mirror tools activate automatically while Antigravity is selected and strip cleanly the instant you switch to any other provider.

### 4. Set Up Compaction

Antigravity can't write Pi's compaction summaries (see [Compaction](#compaction)), so pick a different model once:

```text
/agy setup
```

`/agy setup` runs the health checks, then lists your other configured models and saves your choice. You can also set it directly with `/agy set compactionModel <provider>/<modelId>`.

---

## Slash Commands

Every setting can be inspected, changed, persisted (globally or per-project), and reset directly via `/agy` commands — with interactive TUI pickers and tab-completion:

| Command | Description |
| --- | --- |
| `/agy status` | Active mode, account tier, warm worker sessions, and bridged MCP tool count |
| `/agy config` | Interactive option picker in TUI (or full config list in headless RPC) |
| `/agy config list` | List all 23 options with current values, overrides, and restart hints |
| `/agy set <key> <value> [--project]` | Set and persist any option globally (`~/.pi/agent/antigravity-bridge.json`) or per-project (`.pi/antigravity-bridge.json`); accepts camelCase or kebab-case keys |
| `/agy get <key>` | Inspect current value, default, type/range, env var, and description for an option |
| `/agy reset <key\|all> [--project]` | Reset one option or all options in scope back to defaults |
| `/agy mode <mode> [--project]` | Live-switch and persist execution mode (`default`, `accept-edits`, `auto`, `plan`) |
| `/agy restart` | Restart warm ACP workers immediately to apply spawn-time options |
| `/agy usage` | Formatted 5-hour and weekly Antigravity quota bars (0 turns consumed) |
| `/agy doctor` | Live health check for `agy` binary, ACP handshake/capabilities, loopback MCP auth, quota, compaction model, tool mode and bridged tools, whether the host session id is readable, and logs |
| `/agy setup` | Runs the doctor checks, then walks you through picking the non-Antigravity model that writes compaction summaries |
| `/agy compaction [provider/modelId]` | Shows every usable non-Antigravity model with its context size (your current choice marked) and saves your pick; with a model id it validates and saves it directly |
| `/agy login` | Launch official `agy login` authentication |

---

## Configuration

Every option below can be changed via `/agy set <key> <value> [--project]`, JSON config files, or environment variables.

Precedence: **Environment variables (`PI_AGY_*`) > `.pi/antigravity-bridge.json` > `~/.pi/agent/antigravity-bridge.json` > defaults**.

| Option Key (`/agy set`) | Env Variable | Default | Description |
| --- | --- | --- | --- |
| `mode` | `PI_AGY_MODE` | `"auto"` | ACP execution mode (`default`, `accept-edits`, `auto`, `plan`); in `auto` the bridge also approves permission requests Antigravity still raises, after project deny rules |
| `headlessPermissionPolicy` | `PI_AGY_HEADLESS_PERMISSION` | `"fail-closed"` | Headless RPC permission policy (`fail-closed` or `allow-safe`) |
| `toolMode` | `PI_AGY_TOOL_MODE` | `"pi"` | (global-only) Which tools Antigravity is offered: `pi` (Pi's own file/shell/search/subagent tools too, marked preferred), `hybrid` (only Pi extension tools), `native` (no MCP bridge). See [Tool Modes](#tool-modes) |
| `hybridMcp` | `PI_AGY_HYBRID_MCP` | `true` | (global-only) **Deprecated** alias for `toolMode`: `false` means `native`, `true` means `hybrid`. Set `toolMode` instead |
| `toolPolicyPrompt` | `PI_AGY_TOOL_POLICY_PROMPT` | `true` | (global-only) Tell Antigravity which host it runs in and which bridged tool answers which action, via the CLI's supported `systemPrompt.append` prompt extension |
| `contextBlocks` | `PI_AGY_CONTEXT_BLOCKS` | `senpi-memory, self, agreements, memory, available_skills` | (global-only) System-prompt blocks re-sent as user content once per ACP session (comma-separated, or `none` to disable). See [Standing Context](#standing-context-memory-agreements-skills) |
| `mcpExcludeTools` | `PI_AGY_MCP_EXCLUDE` | `[]` | (global-only) Pi tool names never bridged. Checked before the allowlist, so an allowlist cannot re-admit them |
| `mcpIncludeOnlyTools` | `PI_AGY_MCP_INCLUDE_ONLY` | `[]` | (global-only) Optional allowlist of Pi tool names bridged via MCP |
| `agyBin` | `PI_AGY_BIN` | `"agy"` | Path or binary name for official Antigravity CLI |
| `additionalDirs` | `PI_AGY_ADD_DIRS` | `[]` | Extra workspace directories passed via `--add-dir` |
| `disableTelemetry` | `PI_AGY_DISABLE_TELEMETRY` | `false` | Pass `--disable-telemetry` to `agy acp` workers |
| `debug` | `PI_AGY_DEBUG` | `false` | Write redacted NDJSON debug traces to disk |
| `logDir` | `PI_AGY_LOG_DIR` | `~/.pi/agent/antigravity-bridge/logs` | Directory for redacted NDJSON bridge logs |
| `toolBatchDebounceMs` | `PI_AGY_BATCH_DEBOUNCE_MS` | `12` | Parallel tool-call coalescing debounce window (ms, `0..500`) |
| `toolBatchMaxMs` | `PI_AGY_BATCH_MAX_MS` | `40` | Maximum parallel tool-call coalescing ceiling (ms, `0..2000`) |
| `watchdogIdleMs` | `PI_AGY_WATCHDOG_IDLE_MS` | `90000` | Stall watchdog timeout while waiting for model output (ms) |
| `watchdogBusyMs` | `PI_AGY_WATCHDOG_BUSY_MS` | `600000` | Silence window while tools, subagents, permissions, or MCP calls run before reporting "still waiting"; the turn is cancelled after 2h of total silence (ms) |
| `compactionModel` | `PI_AGY_COMPACTION_MODEL` | _(unset)_ | `provider/modelId` of a non-Antigravity model that writes compaction summaries (global-only; Antigravity refuses stateless summary requests). Set it with `/agy setup` |
| `mcpPreDetachMs` | `PI_AGY_MCP_PRE_DETACH_MS` | `165000` | Pre-detach guard ahead of Antigravity's 180s hard MCP deadline (ms) |
| `mcpProgressIntervalMs` | `PI_AGY_MCP_PROGRESS_MS` | `15000` | SSE `notifications/progress` keepalive interval for parked MCP calls (ms) |
| `idleReleaseMs` | `PI_AGY_IDLE_RELEASE_MS` | `1800000` | Idle worker release window (ms, skipped while background subagents run) |
| `maxFrameBytes` | `PI_AGY_MAX_FRAME_BYTES` | `33554432` | Maximum inbound ACP NDJSON frame size in bytes (32 MiB) |
| `maxMirrorOutputBytes` | `PI_AGY_MAX_MIRROR_BYTES` | `20480` | Maximum mirrored tool output bytes stored per Pi tool result (20 KiB) |

Example commands:

```text
/agy set mode accept-edits
/agy set headlessPermissionPolicy allow-safe
/agy set mcpExcludeTools eval,memory --project
/agy set debug true
/agy reset debug
```

> **Security note:** Security-sensitive options (`agyBin`, `additionalDirs`, `logDir`, `headlessPermissionPolicy`, `mode`, `compactionModel`, `toolMode`, `hybridMcp`, `toolPolicyPrompt`, `contextBlocks`, `mcpExcludeTools`, and `mcpIncludeOnlyTools`) are **global-only** and are intentionally ignored if present in a repository's `.pi/antigravity-bridge.json`. That prevents untrusted cloned repositories from executing arbitrary binaries, expanding filesystem access, weakening permission defaults, redirecting your conversation to another model provider, pushing work back onto Antigravity's native tools (which run before Pi's permission hooks), naming extra blocks to lift out of your system prompt, or re-admitting a bridged tool you excluded.

## Standing Context (memory, agreements, skills)

Antigravity runs its own agent harness, and this bridge never replays Pi's system prompt to it. That keeps it ToS-compliant and on the 1x quota path, but it also means everything omo adds to Pi's system prompt — your persona, standing agreements, memory projections, the skill list — would never reach the model.

So the bridge lifts those blocks back out and sends them through the one channel Antigravity does accept: ordinary user content.

- **What is sent:** only the blocks named in `contextBlocks`, matched as `<name> ... </name>` or as a `<!-- name:<id>:begin --> ... <!-- name:<id>:end -->` region (senpi wraps its memory projection that way). A block already contained in a wider one is sent once.
- **What is never sent:** Pi's base system prompt and its tool documentation, which describes tools Antigravity does not have. The ToS invariant is unchanged: no system prompt, no history replay.
- **When:** on the first prompt of an ACP session, wrapped in a `<pi-context>` block that tells the model these are standing instructions. It is re-sent only when the content changes; Antigravity keeps it in its own server-side history, and the fingerprint rides along on the session anchor so a resume or fork does not repeat it.
- **Tuning:** add your own block names with `/agy set contextBlocks a,b,c`, or disable the whole feature with `/agy set contextBlocks none`.
- **The `ulw` directive:** omo sends the full `<ultrawork-mode>` directive once, then only a reminder that it "remains binding". A fresh or forked Antigravity session never saw the original, so the bridge tracks which directives each session has received and carries the latest one in once, wrapped in `<pi-carried-directive>`. It is not repeated in that session, not duplicated on the turn that first switches ulw on, and survives a resume or native fork through the session anchor.

## Tool Modes

Antigravity always runs its own agent loop and decides every tool call. `toolMode` only changes **which tools it is offered**; nothing is ever removed from its harness, so it can always fall back to its built-ins.

| `toolMode` | What Antigravity is offered | What you get |
| --- | --- | --- |
| `pi` *(default)* | All of Pi's active tools, including `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls` and subagents, plus its own built-ins | Work runs in your Pi session: your `.pi/permission-mode.json` rules, Pi's diffs and renderers, your configured subagent models, and a consistent transcript |
| `hybrid` | Only Pi's extension tools (`todo`, `memory`, `eval`, custom MCP tools); files, shell, search and subagents stay native | Antigravity's fast built-in file and shell path, with your extension tools still reachable |
| `native` | Nothing; no MCP server is started | Plain Antigravity behaviour, mirrored into Pi as `agy_*` tool cards |

### How `pi` mode actually routes the work

Antigravity invokes MCP tools through its own `call_mcp_tool(ServerName, ToolName)` wrapper, so the bridge tells it, per action, which bridged tool to use. The same policy names the host it runs in, read from the host's `<APP>_CODING_AGENT_DIR` variable: under omo it says "omo, a fork of the Pi coding agent" with config under `~/.omo/agent`, so the model does not go looking in `~/.pi/agent`. That instruction travels on `_meta.antigravity.systemPrompt.append` ([`toolPolicyPrompt`](#configuration)) — the CLI's own prompt extension, which the [Antigravity Additional Terms](https://antigravity.google/terms) list among the permitted "supported customization and extension mechanisms". The same preference is repeated in the MCP server's `initialize.instructions`.

This is what makes the difference. Measured against `agy` 1.5.32 / `gemini-4-carbon`, asked to read a file:

| Steering | Result |
| --- | --- |
| Tool descriptions + `initialize.instructions` only | Used its built-in reader |
| ACP `clientCapabilities.fs` + `terminal` | Ignored — advertising all three produced **zero** `fs/*` requests |
| `--ide-mcp-port` (its "host IDE tools" channel) | Connects and lists tools, then never calls one |
| **`systemPrompt.append` tool policy** | **Called `pi_read`; Pi executed it and returned the answer** |

It remains guidance rather than enforcement — Antigravity keeps its own tools and may still pick one, in which case the call renders as an `agy_*` card with Pi's diffs. Set `/agy set toolPolicyPrompt false` to send no policy at all.

**Permissions:** a `call_mcp_tool` invocation raises an Antigravity permission request first. In the default `mode: auto` the bridge approves it after your project deny rules; in other modes you answer it in Pi's UI. A request that arrives while Pi is still running the turn's tool cards - typically Antigravity asking to run one of its own commands outside its sandbox - is answered with the same rules directly, without a card, because no Pi reply is open to show one.

**Long-running commands:** Antigravity's own shell runs inside its sandbox, which cannot reach things like a phone over `xcrun devicectl`, so builds and installs belong in your shell too. When the bridged `bash` can run a command in the background (omo's can: `run_in_background`, and a call still running after about a minute detaches by itself), the tool policy sends builds, test suites and device installs to `pi_bash` in the background. Antigravity then carries on or ends its turn, and the command's completion notice wakes it with the result - no polling. If `bash` is not bridged or cannot background a command (`hybrid`/`native` mode, an excluded tool, or a host without that option), long commands go to Antigravity's own background shell as before, because a bridged call is pre-detached after `mcpPreDetachMs` (165s) to stay ahead of Antigravity's hard 180s MCP deadline. Raise that window with `/agy set mcpPreDetachMs <ms>` (max 175000).

Narrow any mode further with `mcpExcludeTools`, or pin an exact set with `mcpIncludeOnlyTools`. Changing `toolMode` needs `/agy restart` to apply to warm workers.

## Compaction

Pi compacts long sessions by asking a model to summarize older turns. Antigravity must not serve that kind of stateless request (it would break its ToS), so while an Antigravity model is active the bridge hands compaction to a model you choose:

- **One-time setup:** `/agy setup`, `/agy compaction` (browse the full model list with context sizes), or `/agy set compactionModel <provider>/<modelId>` (env: `PI_AGY_COMPACTION_MODEL`). The model must already be configured in Pi with working credentials and cannot be an Antigravity model. `/agy doctor` reports its status.
- **No model chosen yet:** the first compaction in an interactive UI asks you to pick one, saves it, and continues. Without a UI (headless RPC), compaction is cancelled with a clear message and your history is untouched.
- **How a summary request is recognised:** omo (any senpi-based host) marks every interactive turn `streamKind: "main"` and never marks a summary, so a request without it goes to your compaction model. Upstream Pi never sets `streamKind`; there a request whose session id differs from the session's own is treated as a summary.
- **How the summary is written:** the request goes to your chosen model through its own Pi provider with request-time authentication, so subscription-backed logins work exactly as they do elsewhere in Pi and no API-key route is forced. The host's request options travel with it unchanged (session id, cache retention, payload hooks), so providers that route on the session, such as opencode, accept it. Only Antigravity's own auth is removed, `maxTokens` is capped at the summary model's limit, and `reasoning` is dropped if that model has none. This also covers the summary paths that never announce themselves (branch summaries, overflow recovery).
- **If the summary fails:** compaction is cancelled and your context is left unchanged. It never falls back to Antigravity or to a lossy checkpoint.
- **Session continuity:** after compaction the same Antigravity session continues. Only new user input is sent; the compacted history and the summary itself are never replayed.
- **Compacting mid-run:** when omo pauses a running turn to compact, the Antigravity turn and any native `agy` subagents keep working, and the resumed run picks up their output. A Pi tool call or permission prompt that was waiting when the pause hit is offered again.

The setting only applies while an Antigravity model is active; with any other model the bridge steps aside entirely and Pi compacts as usual.

## Project Permission Rules

A repository can ship `.pi/permission-mode.json` with `denyRead` and `denyWrite` lists of paths or globs (`*`, `**`, `?`; a plain path matches that file or directory). Before a permission request is auto-approved or shown to you, the bridge rejects it if it touches a denied path: reads and searches are checked against `denyRead`, edits, writes, deletes, and moves against `denyWrite`, and every token of a shell command against both. Rejections show a warning in the UI.

These rules are a best-effort guardrail, not a sandbox: a shell command can still reach a denied path indirectly. They also only apply to actions that reach a permission request. In `mode: auto` Antigravity runs native tools without asking, so the bridge warns once when `auto` is active in a project that defines deny rules. Use `/agy mode default` to have them enforced.

In `auto` mode the bridge also approves (once) any permission request Antigravity still raises, such as leaving its sandbox for a command, with or without a UI. The deny rules are checked first, so a matching rule still rejects the request. In the other modes, requests are prompted in the UI, or follow `headlessPermissionPolicy` when there is none.

---

## Development & Verification

```bash
bun run typecheck   # Strict TypeScript check
bun run build       # Emit dist/ ESM + declaration files
bun run test        # Unit, integration, and repetition-guard suites
bun run test:live   # Opt-in live smoke test against local `agy` (PI_AGY_LIVE_TEST=1)
```

## Troubleshooting

- **`agy` not found or not authenticated**: Run `/agy doctor` and sign in with `agy login`.
- **Quota / 429 errors**: Inline 429 retry loops are intercepted immediately, cancelled cleanly via `session/cancel`, and surfaced as a non-retryable `quota_exhausted` diagnostic. Run `/agy usage` to inspect remaining 5h and weekly buckets.
- **Session diverged after `/tree` rewind**: Because Antigravity owns server-side history and this bridge refuses silent history replay, start a new session or use `/fork` from the latest turn. Pi compaction does not trigger this.
- **Permission request cancelled** (for example an unsandboxed command): outside `auto` mode, a request with no UI to answer it is cancelled under `headlessPermissionPolicy: fail-closed`, and `allow-safe` only approves read-only requests. Answer the prompt in a UI, or switch to `/agy mode auto`, which approves it after your project's deny rules.
- **Compaction skipped**: No usable non-Antigravity summary model is set. Run `/agy setup`; your history was left unchanged.
- **Compaction failed with "history diverged"**: the summary request reached Antigravity instead of your compaction model. Update to the latest version; on upstream Pi, run `/agy doctor` and check that the host session id is readable.
- **`ulw` reminder without `ULTRAWORK MODE ENABLED!`**: the Antigravity session never received the directive. Current versions carry it in automatically; with `PI_AGY_DEBUG=1`, look for a `turn.directives_carried` entry.
- **A bridged Pi tool was cut off after ~165s**: MCP calls are pre-detached ahead of Antigravity's 180s deadline. With omo, long commands should go to `pi_bash` in the background; otherwise run them through Antigravity's own background shell, or raise `mcpPreDetachMs`.
- **An `agy_bash` card stays `pending` and nothing runs**: before 0.2.8 this was a deadlock - Antigravity asked for permission to run the command outside its sandbox while Pi was still waiting on that card, so the request was never shown. Update; the request is now answered directly.
- **A build or device install hangs in an `agy_bash` card**: that is Antigravity's sandboxed shell, which may not reach your device or network. In `pi` mode with omo, the tool policy sends such commands to `pi_bash` in the background instead; in `hybrid`/`native` mode they stay in the sandbox.
- **Antigravity used its own tool instead of a Pi one**: the tool policy is guidance, not enforcement, and Antigravity's built-ins are never removed. Check that `toolPolicyPrompt` is `true` and that the tool is actually bridged (`/agy status`); web search and image generation stay native by design. See [Tool Modes](#tool-modes).
- **My memory, agreements or skills are not being followed**: check `/agy get contextBlocks` and that those blocks exist in Pi's prompt under the names listed. Set `PI_AGY_DEBUG=1` and look for a `turn.context_blocks` entry naming the delivered blocks.
- **A message I sent mid-turn was not acted on straight away**: Antigravity cannot add a message to a running turn, and cancelling the turn would also stop its native `agy` subagents. So anything that arrives mid-turn, whether you typed it or omo sent it (task completions, background shell notices, memory notes, loop-guard warnings), waits: it rides on the main agent's next Pi tool result, or, if the turn ends first, goes out as a follow-up prompt in the same run. A subagent's tool calls never receive it. Press Escape to stop a turn immediately.
- **"Tool running, no updates ... (still waiting)"**: Silence while a tool or subagent runs is expected and only reported every `watchdogBusyMs`. The turn is cancelled after 2h of total silence, if the worker exits, or after `watchdogIdleMs` of silence when no tool is running. A turn that has started native `agy` subagents counts as busy until it ends, since the main agent waits for them in silence.
- **Deep diagnostics**: Set `PI_AGY_DEBUG=1` to inspect redacted NDJSON logs in `~/.pi/agent/antigravity-bridge/logs/YYYY-MM-DD.ndjson`.

---

Built by [shrimp.software](https://shrimp.software).
