# AGENTS.md — Repository Contract for Coding Agents

This file defines mandatory rules for AI coding agents (Claude Code, Codex, Antigravity `agy`, Cursor, Grok Build, Windsurf, OpenCode, etc.) working in `CLYEH/agy-harnessless`.

## Repository Map

- `plugins/agy/scripts/agy-bridge.mjs` — Main CLI entrypoint (exposed as `bin.agy-bridge` in `package.json`).
- `plugins/agy/scripts/lib/` — Modular runtime (`agy.mjs`, `state.mjs`, `process.mjs`, `git.mjs`, `session-transfer.mjs`, `launcher.mjs`, `render.mjs`, `args.mjs`, etc.).
- `plugins/agy/commands/` & `plugins/agy/skills/` & `plugins/agy/agents/` & `plugins/agy/hooks/` — Claude Code plugin surface.
- `plugins/agy/codex-skills/` — Portable Agent Skills surface for Codex and any `SKILL.md` harness (must NOT rely on `CLAUDE_PLUGIN_ROOT`).
- `.claude-plugin/marketplace.json` & `plugins/agy/.claude-plugin/plugin.json` — Claude Code manifests.
- `.agents/plugins/marketplace.json` & `plugins/agy/.codex-plugin/plugin.json` — OpenAI Codex manifests.
- `scripts/validate.mjs` & `scripts/bump-version.mjs` — Manifest/syntax validation and synchronized version bumping.
- `tests/` — Hermetic Node test suite (`node:test`, fake `agy` fixture in `tests/fake-agy-fixture.mjs`).

## Hard Rules (Never Violate)

1. **Zero npm dependencies:** Use Node.js (`>= 18.18`) built-in modules only. Never add packages to `package.json`.
2. **Official `agy` CLI only:** Spawn the unmodified local `agy` binary with `shell: false`. Never add OAuth scraping, proxies, brokers, or credential shims.
3. **Preserve safety invariants:**
   - Never weaken read-only protections (`--settings` deny-list, `--mode plan --sandbox`, prompt preamble, `git status` diff audit).
   - Never relax `import --source` trusted-root containment checks.
   - Never pass untrusted conversation IDs or user strings into shell commands without strict validation (`shell: false`).
   - Prompts larger than `MAX_ARGV_PROMPT_CHARS` (8,000 chars) must stream via `--input-format stream-json --output-format stream-json` on stdin to avoid Windows `ENAMETOOLONG`.
4. **Manifest encoding & surface boundaries:**
   - All `.json` manifests MUST be UTF-8 **without BOM** (Codex's Rust parser rejects BOM).
   - Keep `plugins/agy/codex-skills/` isolated from `plugins/agy/skills/`.
   - Keep Claude Code surfaces (`plugins/agy/commands/*`, `plugins/agy/agents/*`, `plugins/agy/skills/*`, `plugins/agy/scripts/agy-bridge.mjs`) compliant with `tests/commands.test.mjs`.
5. **Cross-platform support:** Code must work on Windows, macOS, and Linux (watch out for PowerShell BOM, Windows Store AppExecLink reparse points like `wt.exe`, MSYS path conversion, and POSIX zombie PIDs).
6. **No test tampering:** Never delete, skip, or weaken existing assertions to force a green build.
7. **PR-first workflow (never direct-push `main`):** For all routine development, bug fixes, refactors, and documentation updates, create a dedicated branch, open a Pull Request, and wait for all GitHub Actions CI checks to pass before merging. Never push directly to `main` or bypass branch protection unless explicitly instructed for an emergency release.

## Mandatory Verification Before Finishing

Run all three commands from the repository root and report exact results honestly:

```bash
npm run validate
npm run check-version
npm test
```

## Pull Request Etiquette for Autonomous Agents

- Do **not** open unsolicited PRs without a maintainer-approved issue.
- Keep diffs minimal, scoped, and free of unrelated formatting or prose rewrites.
- Fill out `.github/pull_request_template.md` completely, including honest AI/agent disclosure and exact verification commands executed.
- Never include local session transcripts, personal machine paths, or secrets in commits or PR descriptions.
