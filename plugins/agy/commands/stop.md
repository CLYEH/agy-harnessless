---
description: Stop an active background Antigravity run in this repository
argument-hint: '[run-id]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-bridge.mjs" stop "$ARGUMENTS"`

Present the command output to the user as returned. If process kill delivery was not confirmed, preserve that warning clearly.
