---
description: Delegate investigation, an explicit fix request, multimodal media work, or follow-up work to the Antigravity delegate subagent
argument-hint: "[--background|--wait] [--conversation <id>|--resume|--fresh] [--model <model>] [--effort <low|medium|high|xhigh|max>] [--add-dir <dir>...] [--json-schema <schema>] [--agent <name>] [--remote-agent] [--project <id>] [--cwd <dir>] [what Antigravity should investigate, solve, or continue]"
allowed-tools: Bash(node:*), AskUserQuestion, Agent
---

Invoke the `agy:agy-delegate` subagent via the `Agent` tool (`subagent_type: "agy:agy-delegate"`), forwarding the raw user request as the prompt.
`agy:agy-delegate` is a subagent, not a skill — do not call `Skill(agy:agy-delegate)` (no such skill) or `Skill(agy:delegate)` (that re-enters this command and hangs the session). The command runs inline so the `Agent` tool stays in scope; forked general-purpose subagents do not expose it.
The final user-visible response must be Antigravity's output verbatim.

Raw user request:
$ARGUMENTS

Execution mode:

- If the request includes `--background`, run the `agy:agy-delegate` subagent in the background.
- If the request includes `--wait`, run the `agy:agy-delegate` subagent in the foreground.
- If neither flag is present, default to foreground.
- Prefer bridge `--background` for long or open-ended work so the run records both `bridgePid` (Node worker) and `agentPid` (agy child).
- Keep `--background` or `--wait` in the prompt forwarded to `agy:agy-delegate` so the subagent can choose foreground vs bridge `--background` (the subagent strips them from the natural-language task text).
- `--model`, `--effort`, `--conversation`, `--cwd`, repeatable `--add-dir <dir>`, `--json-schema <schema>`, `--agent <name>`, `--remote-agent`, and `--project <id>` are runtime-selection flags. Preserve them for the forwarded `run` call, and do not treat them as part of the natural-language task text.
- If the request includes `--conversation <id>`, do not ask whether to continue and do not call `run-resume-candidate`. Forward `--conversation <id>` directly to the subagent.
- If the user asks to search for or resume a specific local Antigravity conversation without providing an ID, search first via:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-bridge.mjs" conversations --query "<keywords>"
```

  (retry with `--deep` if title search finds nothing). If multiple conversations match, ask the user which ID to resume, then forward `--conversation <id>` (and `--cwd <dir>` if targeting another workspace) to the subagent.
- If the request includes `--resume`, do not ask whether to continue. The user already chose.
- If the request includes `--fresh`, do not ask whether to continue. The user already chose.
- Otherwise, before starting Antigravity, check for a resumable delegate thread from this Claude session by running:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-bridge.mjs" run-resume-candidate --json
```

- If that helper reports `available: true`, use `AskUserQuestion` exactly once to ask whether to continue the current Antigravity thread or start a new one.
- The two choices must be:
  - `Continue current Antigravity thread`
  - `Start a new Antigravity thread`
- If the user is clearly giving a follow-up instruction such as "continue", "keep going", "resume", "apply the top fix", or "dig deeper", put `Continue current Antigravity thread (Recommended)` first.
- Otherwise put `Start a new Antigravity thread (Recommended)` first.
- If the user chooses continue, add `--resume` before routing to the subagent.
- If the user chooses a new thread, add `--fresh` before routing to the subagent.
- If the helper reports `available: false`, do not ask. Route normally.

Operating rules:

- The subagent is a thin forwarder only. It should use one `Bash` call to invoke `node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-bridge.mjs" run ...` and return that command's stdout as-is.
- Return the Antigravity bridge stdout verbatim to the user.
- Do not paraphrase, summarize, rewrite, or add commentary before or after it.
- Do not ask the subagent to inspect files, monitor progress, poll `/agy:runs`, fetch `/agy:show`, call `/agy:stop`, summarize output, or do follow-up work of its own.
- Leave `--effort` unset unless the user explicitly asks for a specific reasoning effort.
- Leave the model unset unless the user explicitly asks for one.
- Leave `--resume` and `--fresh` in the forwarded request. The subagent handles that routing when it builds the `run` command (`--resume` becomes `--resume-last`, which continues the last stored conversation via `agy --conversation <id>`; the subagent's default `--write` becomes `agy --dangerously-skip-permissions`).
- If the helper reports that agy is missing or unauthenticated, stop and tell the user to run `/agy:check`.
- If the user did not supply a request, ask what Antigravity should investigate or fix.
