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
- **Hybrid `1A` Loopback MCP (`127.0.0.1:0/mcp`)**
  Antigravity uses its fast built-in tools for files, edits, shell, search, and subagents while Pi automatically bridges your non-overlapping Pi extension tools (`todo`, `memory`, `eval`, custom MCP tools, etc.) over a per-session loopback Streamable HTTP MCP server with 256-bit `timingSafeEqual` Bearer auth, loopback `Host` checks, boundary JSON Schema self-healing, SSE `notifications/progress` keepalive, and a 165s pre-detach guard ahead of Antigravity's 180s MCP deadline.
- **Rock-Solid Parallel & Mixed Turns**
  A single-owner Buffered FIFO Outbox preserves concurrent native tools, parallel bridged Pi MCP calls, and mixed native + MCP turns across Pi slice boundaries — zero dropped sibling calls, zero deadlocks.
- **Strict ToS & 1x Quota Compliance**
  Spawns only the unmodified official `agy` CLI (`agy acp --process-per-session`). Never touches or stores OAuth tokens, never rotates accounts, never passes `--agent` (avoiding ~4x custom-agent quota burn), never sends `systemPrompt.append` or `excludeDefaultComponents`, and never replays conversation history.
- **Compaction That Works**
  Antigravity must not serve stateless summary requests, so Pi's compaction summary is written by a separate non-Antigravity model you choose once (`/agy setup`). Nothing is replayed to Antigravity, and without a usable summary model compaction is skipped rather than silently dropping history.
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
| `/agy config list` | List all 20 options with current values, overrides, and restart hints |
| `/agy set <key> <value> [--project]` | Set and persist any option globally (`~/.pi/agent/antigravity-bridge.json`) or per-project (`.pi/antigravity-bridge.json`); accepts camelCase or kebab-case keys |
| `/agy get <key>` | Inspect current value, default, type/range, env var, and description for an option |
| `/agy reset <key\|all> [--project]` | Reset one option or all options in scope back to defaults |
| `/agy mode <mode> [--project]` | Live-switch and persist execution mode (`default`, `accept-edits`, `auto`, `plan`) |
| `/agy restart` | Restart warm ACP workers immediately to apply spawn-time options |
| `/agy usage` | Formatted 5-hour and weekly Antigravity quota bars (0 turns consumed) |
| `/agy doctor` | Live health check for `agy` binary, ACP handshake/capabilities, loopback MCP auth, quota, compaction model, and logs |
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
| `hybridMcp` | `PI_AGY_HYBRID_MCP` | `true` | Enable Hybrid `1A` loopback MCP bridging for non-coding Pi tools |
| `mcpExcludeTools` | `PI_AGY_MCP_EXCLUDE` | `[]` | Extra Pi tool names excluded from Hybrid MCP (comma-separated, or `none`) |
| `mcpIncludeOnlyTools` | `PI_AGY_MCP_INCLUDE_ONLY` | `[]` | Optional allowlist of Pi tool names bridged via Hybrid MCP |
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

> **Security note:** Security-sensitive options (`agyBin`, `additionalDirs`, `logDir`, `headlessPermissionPolicy`, `mode`, and `compactionModel`) are **global-only** and are intentionally ignored if present in a repository's `.pi/antigravity-bridge.json`, preventing untrusted cloned repositories from executing arbitrary binaries, expanding filesystem access, weakening permission defaults, or redirecting your conversation to another model provider.

## Compaction

Pi compacts long sessions by asking a model to summarize older turns. Antigravity must not serve that kind of stateless request (it would break its ToS), so while an Antigravity model is active the bridge hands compaction to a model you choose:

- **One-time setup:** `/agy setup`, `/agy compaction` (browse the full model list with context sizes), or `/agy set compactionModel <provider>/<modelId>` (env: `PI_AGY_COMPACTION_MODEL`). The model must already be configured in Pi with working credentials and cannot be an Antigravity model. `/agy doctor` reports its status.
- **No model chosen yet:** the first compaction in an interactive UI asks you to pick one, saves it, and continues. Without a UI (headless RPC), compaction is cancelled with a clear message and your history is untouched.
- **If the summary fails:** compaction is cancelled and your context is left unchanged. It never falls back to Antigravity or to a lossy checkpoint.
- **Session continuity:** after compaction the same Antigravity session continues. Only new user input is sent, and the compacted history is never replayed.

The setting only applies while an Antigravity model is active; with any other model Pi compacts as usual.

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
- **"Tool running, no updates ... (still waiting)"**: Silence while a tool or subagent runs is expected and only reported every `watchdogBusyMs`. The turn is cancelled after 2h of total silence, if the worker exits, or after `watchdogIdleMs` of silence when no tool is running.
- **Deep diagnostics**: Set `PI_AGY_DEBUG=1` to inspect redacted NDJSON logs in `~/.pi/agent/antigravity-bridge/logs/YYYY-MM-DD.ndjson`.

---

Built by [shrimp.software](https://shrimp.software).
