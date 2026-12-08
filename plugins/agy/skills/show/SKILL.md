---
name: show
description: Show the stored final output for a finished Antigravity CLI (agy) run in this repository. Use when the user asks to see the full result of a completed agy review, critique, or delegated run, or invokes /agy:show.
argument-hint: '[run-id]'
allowed-tools: Bash(node:*)
---

Display the stored final output for a finished Antigravity run.

Raw arguments (if invoked via `/agy:show`):
`$ARGUMENTS`

Run with `Bash`:
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-bridge.mjs" show "$ARGUMENTS"
```

Present the full command output to the user. Do not summarize or condense it. Preserve all details including:
- Run ID and status
- The complete result payload, including verdict, summary, findings, details, artifacts, and next steps
- File paths and line numbers exactly as reported
- Any error messages or parse errors
- Follow-up commands such as `/agy:runs <id>` and `/agy:review`
