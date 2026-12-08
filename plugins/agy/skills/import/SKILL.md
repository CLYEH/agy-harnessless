---
name: import
description: Transfer the current session or context into a new read-only Antigravity CLI (agy) conversation and optionally auto-open agy in a terminal window. Use when the user asks to import or hand off the current conversation into agy, continue this session in Antigravity, include tool history in the handoff, or invokes /agy:import.
argument-hint: "[--from <auto|claude|cursor|file|text>] [--source <path>] [--context <text>] [--include-tools] [--open <none|new-window|after-exit|current>] [--model <model>] [--effort <low|medium|high|xhigh|max>] [--project <id-or-name>]"
allowed-tools: Bash(node:*)
---

Transfer the current session or context into a fresh read-only Antigravity (`agy`) conversation via the bridge.

Raw arguments (if invoked via `/agy:import`):
`$ARGUMENTS`

Run with `Bash`:
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-bridge.mjs" import "$ARGUMENTS"
```

When invoked from natural language (no slash arguments):
- Map the user's intent to flags cleanly:
  - Pass `--include-tools` only when the user explicitly asks to include tool calls / tool outputs in the transferred history (off by default).
  - Pass `--open new-window` if the user wants a new terminal window opened immediately, `--open after-exit` if they want `agy` to open automatically after closing the current session, `--open current` if they want this session closed and this same terminal switched to `agy`, or omit `--open` (`none`) otherwise.
  - After `--open current` reports that this session closes and the terminal switches to agy, make that the last action of your turn: reply with one short line and end the turn.
  - Pass `--model`, `--effort`, or `--project` only when explicitly requested.

Output rules:
- Present the command output to the user verbatim.
- Preserve the Antigravity conversation ID, the exact `agy --conversation <id>` command, and any auto-open status line.
