# Contributing to `agy-harnessless`

Thank you for helping improve `agy-harnessless`! Because this project bridges AI coding harnesses, we actively welcome contributions from both humans and AI-assisted developers — while enforcing strict standards against unverified or low-effort automated PRs.

---

## Non-Negotiable Project Invariants

Every pull request must preserve these core design rules:

1. **Zero runtime dependencies:** Plain Node.js (`>= 18.18`) stdlib only. Do not add `dependencies` or `devDependencies` to `package.json`.
2. **Official `agy` CLI only (ToS-safe):** Always invoke the unmodified local `agy` binary directly with `shell: false`. Never add OAuth token scraping, credential shims, model/API proxies, multi-account quota pooling, or hidden telemetry.
3. **Read-only safety boundaries:** Read-only commands (`review`, `critique`, `import`, and `run` without `--write`) must keep the four-layer guard (`--settings` write-tool deny-list on `agy 1.5+`, `--mode plan --sandbox`, read-only prompt framing, and pre/post `git status --porcelain` diff check).
4. **Trusted-directory containment:** `import --source` must only read files inside trusted agent session directories or the active workspace — never turn it into an arbitrary filesystem reader.
5. **Cross-platform & multi-harness parity:** Changes must work across Windows, macOS, and Linux, write all JSON manifests as **UTF-8 without BOM**, and keep Claude Code (`plugins/agy/skills/`, `plugins/agy/commands/`) cleanly isolated from Codex / universal Agent Skills (`plugins/agy/codex-skills/`).

---

## AI-Assisted & Autonomous Agent Contribution Policy

We welcome AI-assisted development (Claude Code, Codex, Antigravity `agy`, Cursor, Grok Build, etc.), subject to strict accountability and quality rules:

### 1. Human Accountability ("You Own Every Line")
- A human contributor must review, understand, and take responsibility for every line in the pull request.
- If a maintainer asks *why* a change works or *what* edge cases it handles, the PR author must be able to answer directly rather than pasting unverified model output.

### 2. Mandatory Disclosure
- Disclose AI/agent involvement in the PR template:
  - **Human-written**
  - **AI-assisted, human-reviewed & verified** (note the harness/tool used)
  - **Autonomous agent PR (human-sponsored)** (must link to an approved issue and name the supervising human)

### 3. Policy on Autonomous / Bot PRs (Anti-Slop Rule)
- **No unsolicited drive-by agent PRs:** Fully autonomous agents opening PRs without a prior maintainer-approved issue (or submitting cosmetic/speculative changes, mass refactors, or unverified patches) will be **closed without review**.
- **No fake green builds:** Never weaken assertions, delete failing tests, add `skip` markers, or bypass linters/validators to make CI pass.
- **No scope creep:** Keep diffs focused on one issue or feature. Do not bundle unrelated formatting, README hype rewrites, or refactors into a targeted fix.
- **Honest verification reporting:** Only claim checks passed if you actually ran them on the final commit. Never fabricate command output or live `agy` test results.

### 4. Privacy & Secrets Hygiene
- Never commit personal transcripts, local home paths, API keys, CSRF tokens, or OAuth credentials (even inside test fixtures — use synthetic data only).

---

## Before Opening a Pull Request

1. **For new features or architectural changes**, open a [Feature Request](.github/ISSUE_TEMPLATE/feature_request.yml) first so we can align on design before you invest time.
2. **Read [`AGENTS.md`](./AGENTS.md)** if you are using a coding agent in this repository.
3. **Run all local checks** and confirm they pass cleanly:
   ```bash
   npm run validate
   npm run check-version
   npm test
   ```
4. **Add or update tests** under `tests/` for every behavioral change or bug fix.
5. **If you modify `agy` CLI flags, streaming parsing, or OS launchers**, verify once against a real local `agy` binary and note the `agy --version` and OS in your PR description.

## Release & Versioning Notes

- Do not manually edit version strings in individual manifests; maintainers bump all release manifests together with `node scripts/bump-version.mjs <version>`.
- All contributions are licensed under the repository's [Apache-2.0 License](./LICENSE).
