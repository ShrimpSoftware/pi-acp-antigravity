# Changelog

All notable changes to `pi-acp-antigravity` are documented in this file.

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
