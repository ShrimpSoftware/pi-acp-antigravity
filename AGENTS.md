# AGENTS.md

## Releasing `pi-acp-antigravity`

Do these in order before tagging. Skipping a step ships stale docs or a broken publish.

1. **Pick a free version.** Run `npm view pi-acp-antigravity version` and `git tag`; never reuse a published version. `package.json` is the only file that carries the version.
2. **Update `CHANGELOG.md`.** Rename `[Unreleased]` to `[x.y.z] - YYYY-MM-DD`. Every user-visible change has an entry.
3. **Make `README.md` fully up to date. This is a release gate.** Audit it against the code, not from memory:
   - Every key in `CONFIG_OPTION_SPECS` (`src/config.ts`) has a row in the Configuration table with the right default, env var, and description. The "all N options" count matches, and the global-only list in the Security note matches `GLOBAL_ONLY_CONFIG_KEYS`.
   - Every `/agy` subcommand in `SUBCOMMANDS` (`src/diagnostics/doctor.ts`) is in the Slash Commands table.
   - New or changed behavior is documented: a feature section, the Highlights, and Troubleshooting when users can hit an error.
   - Naming matches the code: provider id `antigravity`, models `antigravity/<model>`. The config and log paths still use the legacy `antigravity-bridge` name on disk; do not rename them without a migration.
   - Quick check for missing option rows (prints the count, then any missing keys):
     `bun -e 'import {CONFIG_OPTION_SPECS as s} from "./src/config.ts"; const r=await Bun.file("README.md").text(); console.log(s.length, s.filter(x=>!r.includes("| `"+x.key+"` |")).map(x=>x.key))'`
4. **Run the gates:** `bun run typecheck && bun run build && bun run test`, then `npm pack --dry-run` and confirm the version it prints.
5. **Commit on `main`, tag `v<version>`, push both.** The tag triggers `.github/workflows/release.yml`, which publishes to npm over OIDC with provenance and creates the GitHub release.
6. **Verify from the Release job log** (`+ pi-acp-antigravity@<version>` and the Sigstore provenance line), then `npm view pi-acp-antigravity@<version> version` and `dist-tags`. The npm registry can lag more than 10 minutes after a publish, so a 404 right after is not a failure.

A docs-only change needs no release. The README on the npm page updates only with the next published version.
