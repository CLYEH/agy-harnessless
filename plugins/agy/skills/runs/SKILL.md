---
name: runs
description: Show active and recent Antigravity CLI (agy) background runs for this repository, or inspect/wait on a specific run ID. Use when the user asks for agy job progress, running background reviews, or invokes /agy:runs.
argument-hint: '[run-id] [--wait] [--timeout-ms <ms>] [--all]'
allowed-tools: Bash(node:*)
---

Inspect active and recent Antigravity runs through the bridge.

Raw arguments (if invoked via `/agy:runs`):
`$ARGUMENTS`

Run with `Bash`:
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-bridge.mjs" runs "$ARGUMENTS"
```

If no run ID was passed:
- Render the command output as a single Markdown table for the current and past runs in this session.
- Keep it compact. Do not include progress blocks or extra prose outside the table.
- Preserve the actionable fields from the command output, including run ID, kind, status, phase, elapsed or duration, summary, and follow-up commands.

If a run ID was passed:
- Present the full command output to the user.
- Do not summarize or condense it.
