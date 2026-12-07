---
description: Transfer the current Claude Code session into a new Antigravity conversation
argument-hint: "[--source <claude-jsonl>] [--model <model>] [--effort <low|medium|high|xhigh|max>]"
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-bridge.mjs" import "$ARGUMENTS"`

Present the command output to the user exactly as returned. Preserve the Antigravity conversation ID and the `agy --conversation <id>` command.
