---
description: Transfer the current session or context into a new Antigravity conversation and optionally auto-open agy
argument-hint: "[--from <auto|claude|cursor|file|text>] [--source <path>] [--context <text>] [--open <none|new-window|after-exit|current|app>] [--model <model>] [--effort <low|medium|high|xhigh|max>] [--project <id-or-name>]"
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-bridge.mjs" import "$ARGUMENTS"`

Present the command output to the user exactly as returned. Preserve the Antigravity conversation ID, the `agy --conversation <id>` command, and any auto-open status line.
