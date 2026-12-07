## Summary

<!-- Briefly explain what this PR changes and why. -->

- Related issue: #

## Type of Change

- [ ] Bug fix
- [ ] New feature (please link an approved issue first)
- [ ] Documentation / Skill improvement
- [ ] Security / CI / Tests

## AI & Agent Contribution Disclosure

Please select **one** option (required — see [CONTRIBUTING.md](../CONTRIBUTING.md#ai-assisted--autonomous-agent-contribution-policy)):

- [ ] **Human-written:** Written and verified without AI code generation.
- [ ] **AI-assisted (human-reviewed):** Generated/edited with an AI coding assistant (specify tool/harness: `___`), and a human reviewed, understands, and verified every line.
- [ ] **Autonomous agent PR (human-sponsored):** Opened by an automated agent for an approved issue `#___`, supervised by `@___`. *(Unsolicited, unreviewed autonomous PRs will be closed.)*

## Verification Checklist

- [ ] `npm run validate` passed
- [ ] `npm run check-version` passed
- [ ] `npm test` passed (no existing tests weakened or skipped)
- [ ] Preserves zero runtime npm dependencies (`Node.js >= 18.18` stdlib only)
- [ ] Preserves official local `agy` CLI execution (`shell: false`, no proxy / OAuth shim) and read-only / containment guards
- [ ] All modified JSON manifests are UTF-8 without BOM
- [ ] Tested on live `agy` CLI (if touching CLI flags, streaming, or launchers) — OS & `agy --version`: `___`
