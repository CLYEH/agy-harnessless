---
name: check
description: Check whether the local Antigravity CLI (agy) is installed, authenticated, and ready for the bridge, or inspect account quota usage and available models. Use when the user asks to check agy readiness, auth status, setup, or invokes /agy:check.
argument-hint: ''
allowed-tools: Bash(node:*), AskUserQuestion
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-bridge.mjs" check --json $ARGUMENTS
```

If the result says agy is unavailable:
- Do not invent an install path. Tell the user to install the Antigravity CLI from `https://github.com/google-antigravity/antigravity-cli` and ensure `agy` is on PATH (or set `AGY_BINARY`).
- Then rerun `/agy:check` after they install it.

If agy is already installed:
- Do not ask about installation.

Output rules:
- Present the final check output to the user.
- Preserve every item in `nextSteps` verbatim (including Node-on-PATH or Windows `.cmd`/`.bat` shim warnings when reported).
- If agy is installed but not authenticated, preserve the guidance to authenticate (run `agy` interactively once and complete login; SSH sessions print an authorization URL. Then verify with `agy models`).
