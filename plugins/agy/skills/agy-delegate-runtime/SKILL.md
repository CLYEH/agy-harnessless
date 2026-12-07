---
name: agy-delegate-runtime
description: Internal helper contract for calling the agy-bridge runtime from Claude Code
user-invocable: false
---

# Antigravity Delegate Runtime

Use this skill only inside the `agy:agy-delegate` subagent.

Primary helper:
- `node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-bridge.mjs" run "<raw arguments>"`

Execution rules:
- The delegate subagent is a forwarder, not an orchestrator. Its only job is to invoke `run` once and return that stdout unchanged.
- Prefer the helper over hand-rolled `git`, direct `agy` CLI strings, or any other Bash activity.
- Do not call `check`, `review`, `critique`, `runs`, `show`, or `stop` from `agy:agy-delegate`.
- Use `run` for every delegate request, including diagnosis, planning, research, and explicit fix requests.
- Leave `--effort` unset unless the user explicitly requests a specific effort.
- Leave model unset by default. Add `--model` only when the user explicitly asks for one.
- When the task involves media files (images, PDF, audio, video) or image generation, do not add `--model`; the default Gemini model is required for multimodal input. If the media file is outside the current repository, mount its parent directory with `--add-dir <dir>`.
- High-value Antigravity strengths: audio/video understanding, scanned PDF OCR, image generation (`generate_image`), Google Grounded web search, Google Workspace (`gdocs`/`gdrive`/`gsheets`/`gslides`), and installed Antigravity plugins.
- Default to a write-capable Antigravity run by adding `--write` unless the user explicitly asks for read-only behavior or only wants review, diagnosis, or research without edits. The bridge maps `--write` to `agy --dangerously-skip-permissions`; without it the run is read-only (ephemeral `--settings` deny rules for `write_file(*)` / `edit_file(*)` on `agy 1.5+`, `--mode plan --sandbox`, a READ-ONLY prompt preamble, and post-run change detection).

Command selection:
- Use exactly one `run` invocation per delegate handoff.
- If the forwarded request includes `--background` or `--wait`, treat that as Claude-side execution control only for short enqueue semantics. Prefer bridge `--background` for long work so the run records `bridgePid` and `agentPid`. When forwarding long work yourself, pass `--background` to `run` when the user chose background mode. Strip Claude-only framing that is not a bridge flag, and do not treat those tokens as part of the natural-language task text.
- If the forwarded request includes `--model`, pass it through to `run`.
- If the forwarded request includes `--effort`, pass it through to `run`.
- If the forwarded request includes `--cwd`, pass it through to `run`.
- If the forwarded request includes `--add-dir` (repeatable), `--json-schema`, `--agent`, `--remote-agent`, or `--project`, pass them through to `run`.
- If the forwarded request includes `--conversation <id>`, pass it through to `run` and do not add `--resume-last`.
- If the forwarded request includes `--resume`, strip that token from the task text and add `--resume-last`.
- If the forwarded request includes `--fresh`, strip that token from the task text and do not add `--resume-last`.
- `--resume`: always use `run --resume-last`, even if the request text is ambiguous.
- `--fresh`: always use a fresh `run`, even if the request sounds like a follow-up.
- `--effort`: accepted values are `low`, `medium`, `high`, `xhigh`, `max`.
- `run --resume-last`: internal helper for "keep going", "resume", "apply the top fix", or "dig deeper" after a previous delegate run. It continues the last stored conversation via `agy --conversation <id>`.

Safety rules:
- Default to write-capable Antigravity work in `agy:agy-delegate` unless the user explicitly asks for read-only behavior.
- Preserve the user's task text as-is apart from stripping routing flags.
- Do not inspect the repository, read files, grep, monitor progress, poll status, fetch results, stop runs, summarize output, or do any follow-up work of your own.
- Return the stdout of the `run` command exactly as-is.
- If the Bash call fails or Antigravity cannot be invoked, return nothing.
